const { Payment, CourseSubscription, PlatformPremiumAccess, User } = require('../models');
const rzp = require('../config/razorpay');
const razorpay = require('../services/razorpayClient');
const { resolveProduct, resolveCoupon, grantAccess } = require('../services/paymentAccess');
const { resolveOrganizationId } = require('../utils/contactNumber');
const logger = require('../utils/logger');

// Payment logs bypass LOG_LEVEL on purpose: when money is involved you want the
// trail regardless of how quiet the rest of the app is. PAYMENT_LOG=false mutes.
const PAY_LOG = String(process.env.PAYMENT_LOG || 'true').toLowerCase() !== 'false';
const payLog = (...args) => { if (PAY_LOG) console.log('[payments]', ...args); };

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/**
 * GET /api/payments/config
 * Called on app start. Tells the app whether to offer in-app payment, and with
 * which key. The app must never hardcode the key id — this is what lets us flip
 * test -> live without an app release.
 */
const getPaymentConfig = async (req, res) => {
  try {
    return res.json({
      success: true,
      data: {
        enabled: rzp.isConfigured(),
        keyId: rzp.isConfigured() ? rzp.keyId : '',
        currency: rzp.currency,
        mode: rzp.mode,
      },
    });
  } catch (err) {
    logger.error('getPaymentConfig error:', err);
    // Fail closed: the app falls back to the WhatsApp CTA rather than a broken sheet
    return res.json({ success: true, data: { enabled: false, keyId: '', currency: 'INR', mode: rzp.mode } });
  }
};

/**
 * POST /api/payments/order
 * Body: { productType, productId?, planId?, couponCode? }
 *
 * planId picks a premium plan ("90d"); its price and duration come from the
 * dashboard.
 *
 * The amount is resolved here from the database. Anything the client sends as a
 * price is ignored.
 */
const createPaymentOrder = async (req, res) => {
  try {
    if (!rzp.isConfigured()) return fail(res, 503, 'PAYMENTS_DISABLED', 'Payments are not available right now');

    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'NO_TOKEN', 'Login required');

    const organizationId = await resolveOrganizationId(req);
    const { productType, productId = null, planId = '', couponCode = '' } = req.body || {};

    const product = await resolveProduct({ productType, productId, planId, organizationId });
    if (!product.ok) return fail(res, 400, product.code, product.message);

    const coupon = await resolveCoupon({
      code: couponCode,
      baseAmount: product.baseAmount,
      productType,
      productId,
      userId,
      organizationId,
    });
    if (!coupon.ok) return fail(res, 400, coupon.code, coupon.message);

    const amount = product.baseAmount - coupon.discountAmount;
    if (amount <= 0) {
      // A 100% discount is a real case, but Razorpay cannot charge zero.
      return fail(res, 400, 'ZERO_AMOUNT', 'This item costs nothing to you — no payment is needed');
    }

    // Stored before contacting Razorpay so a timeout still leaves a trail
    const payment = await Payment.create({
      userId,
      organizationId,
      productType,
      productId: product.productId,
      productTitle: product.title,
      baseAmount: product.baseAmount,
      discountAmount: coupon.discountAmount,
      amount,
      currency: rzp.currency,
      mode: rzp.mode,
      couponCode: coupon.couponCode,
      couponId: coupon.couponId,
      // Fixed now, so a later dashboard edit cannot change what was bought
      accessDurationDays: product.accessDurationDays || 0,
      status: 'CREATED',
    });

    const buyer = await User.findById(userId).select('name mobile').lean();

    const receipt = `rcpt_${payment._id}`;
    const order = await razorpay.createOrder({
      amount,
      currency: rzp.currency,
      receipt,
      notes: { paymentId: String(payment._id), userId: String(userId), productType },
    });

    if (!order.ok || !order.body?.id) {
      payment.status = 'FAILED';
      payment.failureCode = 'ORDER_CREATE_FAILED';
      payment.failureDescription = order.error || `HTTP ${order.status}`;
      await payment.save();
      logger.error(`[payments] order create failed: ${payment.failureDescription}`);
      return fail(res, 502, 'ORDER_CREATE_FAILED', 'Could not start the payment. Please try again.');
    }

    payment.razorpayOrderId = order.body.id;
    await payment.save();

    payLog(`order ${order.body.id} user=${userId} ${productType} amount=${amount} mode=${rzp.mode}`);

    return res.json({
      success: true,
      data: {
        orderId: order.body.id,
        paymentRef: String(payment._id),
        amount,
        currency: rzp.currency,
        keyId: rzp.keyId,
        receipt,
        productTitle: product.title,
        accessDurationDays: product.accessDurationDays || 0,
        baseAmount: product.baseAmount,
        discountAmount: coupon.discountAmount,
        couponCode: coupon.couponCode,
        // The JWT only carries ids, so name/mobile come from the user record.
        prefill: {
          name: buyer?.name || '',
          contact: buyer?.mobile || '',
          email: '',
        },
      },
    });
  } catch (err) {
    logger.error('createPaymentOrder error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * POST /api/payments/verify
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 *
 * The SDK's success callback is not proof of payment — this is. The signature
 * is an HMAC only our secret can produce.
 */
const verifyPayment = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'NO_TOKEN', 'Login required');

    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
    } = req.body || {};

    if (!orderId || !paymentId || !signature) {
      return fail(res, 400, 'MISSING_FIELDS', 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
    }

    const payment = await Payment.findOne({ razorpayOrderId: orderId });
    if (!payment) return fail(res, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    if (String(payment.userId) !== String(userId)) {
      // Someone replaying another user's order id
      logger.error(`[payments] user ${userId} tried to verify order ${orderId} owned by ${payment.userId}`);
      return fail(res, 403, 'NOT_YOUR_ORDER', 'This payment does not belong to you');
    }

    // Already settled by the cron — return the same answer rather than re-granting
    if (payment.status === 'PAID') {
      return res.json({ success: true, data: serializePayment(payment, 'already_confirmed') });
    }

    if (!razorpay.verifyPaymentSignature({ orderId, paymentId, signature })) {
      payment.failureCode = 'SIGNATURE_MISMATCH';
      payment.failureDescription = 'Signature did not match';
      await payment.save();
      logger.error(`[payments] SIGNATURE MISMATCH order=${orderId} payment=${paymentId} user=${userId}`);
      return fail(res, 400, 'SIGNATURE_MISMATCH', 'Payment could not be verified');
    }

    // Signature proves the payment is real; confirm the amount matches too, so a
    // genuine signature on a cheaper payment cannot unlock a dearer product.
    const live = await razorpay.fetchPayment(paymentId);
    if (live.ok && live.body) {
      const paidAmount = Number(live.body.amount || 0);
      if (paidAmount !== payment.amount) {
        payment.failureCode = 'AMOUNT_MISMATCH';
        payment.failureDescription = `Expected ${payment.amount}, Razorpay reports ${paidAmount}`;
        await payment.save();
        logger.error(`[payments] AMOUNT MISMATCH order=${orderId} ${payment.failureDescription}`);
        return fail(res, 400, 'AMOUNT_MISMATCH', 'Payment amount did not match');
      }
      if (live.body.status && !['captured', 'authorized'].includes(live.body.status)) {
        return fail(res, 400, 'NOT_CAPTURED', `Payment status is ${live.body.status}`);
      }
    }

    payment.razorpayPaymentId = paymentId;
    payment.razorpaySignature = signature;
    payment.status = 'PAID';
    payment.confirmedVia = 'verify';
    payment.paidAt = new Date();
    await payment.save();

    // The payment is already recorded as PAID above. If granting fails here the
    // money is still ours, so this must not turn into a 500 that tells the user
    // their payment failed — the reconcile cron retries PAID-but-ungranted rows.
    try {
      await grantAccess(payment);
    } catch (grantErr) {
      logger.error(
        `[payments] PAID BUT GRANT FAILED order=${orderId} payment=${paymentId} ` +
        `user=${userId}: ${grantErr.message || grantErr} — reconcile cron will retry`
      );
    }
    payLog(`VERIFIED order=${orderId} payment=${paymentId} user=${userId} mode=${payment.mode}`);

    return res.json({ success: true, data: serializePayment(payment, 'verified') });
  } catch (err) {
    logger.error('verifyPayment error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * GET /api/payments/status/:orderId
 * The app calls this on resume. If the app died before /verify, the reconcile
 * cron will have settled it and this returns PAID.
 */
const getPaymentStatus = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'NO_TOKEN', 'Login required');

    const payment = await Payment.findOne({ razorpayOrderId: req.params.orderId });
    if (!payment) return fail(res, 404, 'ORDER_NOT_FOUND', 'Unknown order');
    if (String(payment.userId) !== String(userId)) return fail(res, 403, 'NOT_YOUR_ORDER', 'This payment does not belong to you');

    // Still open? Ask Razorpay directly rather than make the user wait for the cron.
    if (payment.status === 'CREATED') {
      await settleFromRazorpay(payment, 'status-check');
    }

    return res.json({ success: true, data: serializePayment(payment, 'status') });
  } catch (err) {
    logger.error('getPaymentStatus error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * POST /api/payments/failed
 * Fire-and-forget from the app when checkout is cancelled or errors.
 */
const reportPaymentFailure = async (req, res) => {
  try {
    const { orderId, code = '', description = '' } = req.body || {};
    if (!orderId) return fail(res, 400, 'MISSING_FIELDS', 'orderId is required');

    const payment = await Payment.findOne({ razorpayOrderId: orderId });
    if (!payment) return res.json({ success: true });
    if (String(payment.userId) !== String(req.user?.userId)) return res.json({ success: true });

    // Never overwrite a settled payment — the app can report a "failure" for a
    // payment the cron has already confirmed.
    if (payment.status === 'CREATED') {
      payment.status = code === 'PAYMENT_CANCELLED' ? 'CANCELLED' : 'FAILED';
      payment.failureCode = String(code).slice(0, 100);
      payment.failureDescription = String(description).slice(0, 300);
      await payment.save();
      payLog(`reported ${payment.status} order=${orderId} code=${code}`);
    }
    return res.json({ success: true });
  } catch (err) {
    logger.error('reportPaymentFailure error:', err);
    return res.json({ success: true });
  }
};

/**
 * GET /api/payments/entitlements
 * What the user currently has access to. The app should read this on start and
 * on resume rather than trusting any local flag.
 */
const getEntitlements = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'NO_TOKEN', 'Login required');

    const now = new Date();
    const [courses, premium] = await Promise.all([
      CourseSubscription.find({ userId, status: 'ACTIVE', endDate: { $gt: now } })
        .select('courseId startDate endDate').lean(),
      PlatformPremiumAccess.find({ userId, status: 'ACTIVE', endDate: { $gt: now } })
        .select('startDate endDate').sort({ endDate: -1 }).lean(),
    ]);

    // Same rule as `active` on GET /api/subscriptions/me/status: any course
    // subscription or platform premium that has already started. isPremium
    // below stays platform-only, because installed apps read it that way.
    const hasStarted = (grant) => grant.startDate <= now;

    return res.json({
      success: true,
      data: {
        active: courses.some(hasStarted) || premium.some(hasStarted),
        isPremium: premium.length > 0,
        premiumUntil: premium[0]?.endDate || null,
        courses: courses.map((c) => ({
          courseId: String(c.courseId),
          startsAt: c.startDate,
          endsAt: c.endDate,
        })),
      },
    });
  } catch (err) {
    logger.error('getEntitlements error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * Asks Razorpay what actually happened to an order and settles our row to
 * match. Shared by the status endpoint and the reconcile cron, so both apply
 * identical rules. Mutates and saves `payment`.
 */
async function settleFromRazorpay(payment, source) {
  payment.lastCheckedAt = new Date();
  payment.checkAttempts += 1;

  const result = await razorpay.fetchOrderPayments(payment.razorpayOrderId);
  if (!result.ok) {
    await payment.save();
    return { ok: false, error: result.error || `HTTP ${result.status}` };
  }

  const attempts = Array.isArray(result.body?.items) ? result.body.items : [];
  // Only `captured` is money we actually hold. `authorized` is a hold that
  // expires back to the customer, so it must not unlock anything.
  const captured = attempts.find((p) => p.status === 'captured');

  if (captured) {
    if (Number(captured.amount) !== payment.amount) {
      payment.status = 'FAILED';
      payment.failureCode = 'AMOUNT_MISMATCH';
      payment.failureDescription = `Expected ${payment.amount}, Razorpay reports ${captured.amount}`;
      await payment.save();
      logger.error(`[payments] ${source}: amount mismatch on ${payment.razorpayOrderId}`);
      return { ok: false, error: 'AMOUNT_MISMATCH' };
    }

    payment.razorpayPaymentId = captured.id;
    payment.status = 'PAID';
    payment.confirmedVia = payment.confirmedVia || 'reconcile';
    payment.paidAt = new Date(((captured.created_at || 0) * 1000) || Date.now());
    await payment.save();
    try {
      await grantAccess(payment);
    } catch (grantErr) {
      logger.error(`[payments] ${source}: grant failed for ${payment.razorpayOrderId}: ${grantErr.message || grantErr}`);
    }
    payLog(`${source}: RECOVERED payment order=${payment.razorpayOrderId} payment=${captured.id}`);
    return { ok: true, status: 'PAID' };
  }

  const failed = attempts.find((p) => p.status === 'failed');
  if (failed && attempts.every((p) => p.status === 'failed')) {
    payment.status = 'FAILED';
    payment.failureCode = failed.error_code || 'FAILED';
    payment.failureDescription = String(failed.error_description || '').slice(0, 300);
    await payment.save();
    return { ok: true, status: 'FAILED' };
  }

  await payment.save();
  return { ok: true, status: payment.status };
}

function serializePayment(payment, via) {
  return {
    status: payment.status,
    orderId: payment.razorpayOrderId,
    paymentId: payment.razorpayPaymentId,
    productType: payment.productType,
    productId: payment.productId ? String(payment.productId) : null,
    productTitle: payment.productTitle,
    amount: payment.amount,
    currency: payment.currency,
    mode: payment.mode,
    accessGranted: payment.accessGranted,
    accessEndsAt: payment.accessEndsAt,
    failureCode: payment.failureCode || '',
    failureDescription: payment.failureDescription || '',
    via,
  };
}


/* -------------------------------------------------------------------------- */
/* Admin                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * GET /api/payments/admin/transactions
 * Query: page, limit, status, mode, productType, search (name/phone/order/payment id), from, to
 *
 * `mode` defaults to the mode the server is running in. Without that default a
 * live revenue total would silently include test payments.
 */
const listTransactions = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

    const filter = { organizationId };

    // 'all' is an explicit opt-in to mixing test and live rows
    const mode = String(req.query.mode || rzp.mode).toLowerCase();
    if (mode !== 'all') filter.mode = mode;

    if (req.query.status) filter.status = String(req.query.status).toUpperCase();
    if (req.query.productType) filter.productType = String(req.query.productType);

    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
      if (req.query.to) filter.createdAt.$lte = new Date(req.query.to);
    }

    const search = String(req.query.search || '').trim();
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      // Match the ids we store directly, plus any user whose name/mobile matches
      const users = await User.find({ $or: [{ name: rx }, { mobile: rx }] }).select('_id').limit(200).lean();
      filter.$or = [
        { razorpayOrderId: rx },
        { razorpayPaymentId: rx },
        { productTitle: rx },
        { userId: { $in: users.map((u) => u._id) } },
      ];
    }

    const [rows, total] = await Promise.all([
      Payment.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('userId', 'name mobile')
        .lean(),
      Payment.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        items: rows.map((r) => ({
          id: String(r._id),
          user: {
            id: r.userId?._id ? String(r.userId._id) : '',
            name: r.userId?.name || '',
            mobile: r.userId?.mobile || '',
          },
          productType: r.productType,
          productTitle: r.productTitle,
          baseAmount: r.baseAmount,
          discountAmount: r.discountAmount,
          amount: r.amount,
          currency: r.currency,
          mode: r.mode,
          status: r.status,
          confirmedVia: r.confirmedVia,
          couponCode: r.couponCode,
          razorpayOrderId: r.razorpayOrderId,
          razorpayPaymentId: r.razorpayPaymentId,
          accessGranted: r.accessGranted,
          accessEndsAt: r.accessEndsAt,
          failureCode: r.failureCode,
          failureDescription: r.failureDescription,
          paidAt: r.paidAt,
          createdAt: r.createdAt,
        })),
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        mode,
      },
    });
  } catch (err) {
    logger.error('listTransactions error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * GET /api/payments/admin/summary
 * Headline numbers for the transactions page. Revenue counts PAID rows only.
 */
const getTransactionSummary = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const mode = String(req.query.mode || rzp.mode).toLowerCase();

    const match = { organizationId };
    if (mode !== 'all') match.mode = mode;
    if (req.query.from || req.query.to) {
      match.createdAt = {};
      if (req.query.from) match.createdAt.$gte = new Date(req.query.from);
      if (req.query.to) match.createdAt.$lte = new Date(req.query.to);
    }

    const byStatus = await Payment.aggregate([
      { $match: match },
      { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]);

    const tally = byStatus.reduce((acc, r) => ({ ...acc, [r._id]: { count: r.count, amount: r.amount } }), {});
    const paid = tally.PAID || { count: 0, amount: 0 };
    const attempted = byStatus.reduce((sum, r) => sum + r.count, 0);

    return res.json({
      success: true,
      data: {
        mode,
        revenue: paid.amount,          // paise
        paidCount: paid.count,
        attemptedCount: attempted,
        // Of everyone who started checkout, how many finished
        successRate: attempted ? Math.round((paid.count / attempted) * 100) : 0,
        byStatus: tally,
      },
    });
  } catch (err) {
    logger.error('getTransactionSummary error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

module.exports = {
  listTransactions,
  getTransactionSummary,
  getPaymentConfig,
  createPaymentOrder,
  verifyPayment,
  getPaymentStatus,
  reportPaymentFailure,
  getEntitlements,
  settleFromRazorpay,
};
