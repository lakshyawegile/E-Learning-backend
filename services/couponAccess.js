/**
 * Redeeming a coupon that makes something free.
 *
 * This path deliberately never touches Razorpay. A hand-holding customer has
 * already paid us offline, so there is nothing to charge — the gateway would
 * reject a zero-rupee order anyway. What we still do is write a Payment row,
 * so a free activation shows up in the same audit trail as a paid one.
 */
const { Types } = require('mongoose');
const { Coupon, Payment, User, PlatformPremiumAccess, CourseSubscription } = require('../models');
const { normalizeMobile, maskMobile } = require('../utils/phone');
const { grantAccess } = require('./paymentAccess');
const logger = require('../utils/logger');

const deny = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });

const memberIndex = (coupon, mobile) =>
  (coupon.allowedMembers || []).findIndex((m) => normalizeMobile(m.mobile) === mobile);

/**
 * The end date of this user's current access for whatever the coupon unlocks.
 */
async function currentAccessEnd(userId, appliesTo, courseId) {
  const now = new Date();
  if (appliesTo === 'course') {
    const sub = await CourseSubscription.findOne({
      userId, courseId, status: 'ACTIVE', endDate: { $gte: now },
    }).sort({ endDate: -1 }).select('endDate').lean();
    return sub?.endDate || null;
  }
  const grant = await PlatformPremiumAccess.findOne({
    userId, status: 'ACTIVE', endDate: { $gte: now },
  }).sort({ endDate: -1 }).select('endDate').lean();
  return grant?.endDate || null;
}

/**
 * May this user redeem this code right now?
 *
 * Read-only — nothing is consumed here, so previewing a code in the modal and
 * then cancelling costs nothing. The order of the checks is deliberate:
 * "already redeemed" is tested BEFORE eligibility, so a customer who was later
 * removed from the member list still sees the access they legitimately hold
 * instead of a confusing refusal.
 */
async function evaluateCoupon({ code, userId }) {
  const trimmed = String(code || '').trim().toUpperCase();
  if (!trimmed) return deny('INVALID_CODE', 'Enter a code');

  const user = await User.findById(userId).select('mobile name organizationId').lean();
  if (!user) return deny('INVALID_CODE', 'Account not found');

  const mobile = normalizeMobile(user.mobile);
  const coupon = await Coupon.findOne({ code: trimmed, isActive: true });

  if (!coupon) return deny('INVALID_CODE', 'Invalid code — please check the spelling');

  if (coupon.organizationId && user.organizationId &&
      String(coupon.organizationId) !== String(user.organizationId)) {
    logger.warn(`[coupon] org mismatch code=${trimmed} user=${userId}`);
    return deny('INVALID_CODE', 'Invalid code — please check the spelling');
  }

  if (coupon.expiryAt && coupon.expiryAt < new Date()) {
    return deny('CODE_EXPIRED', 'This code has expired');
  }

  // Only an ACTIVATION coupon belongs on this route. A discount coupon for
  // Razorpay checkout carries no term of its own (accessDurationDays is 0), and
  // without this guard it would sail through every check below, create a
  // zero-rupee payment and fall back to the default 365-day grant — turning
  // "10% off" into a free year. Those codes belong in the payment flow, which
  // applies them as a discount, so say exactly that.
  if (!(Number(coupon.accessDurationDays) > 0)) {
    // Reported as INVALID_CODE rather than a code of its own, because the app
    // already routes INVALID_CODE to the payment screen, which is exactly where
    // a discount code needs to go. A new code would read as a hard failure to
    // the shipped app and stop the user from paying at all.
    //
    // useAtCheckout rides along for a future app version that wants to tell a
    // real discount code apart from a typo. Nothing depends on it today.
    return deny(
      'INVALID_CODE',
      'This is a discount code — apply it on the payment screen instead',
      { useAtCheckout: true }
    );
  }

  const idx = memberIndex(coupon, mobile);
  const member = idx >= 0 ? coupon.allowedMembers[idx] : null;

  // Already used it — a success, not a failure. Re-tapping Apply, or
  // reinstalling and entering the code again, must not look like an error.
  const alreadyUsed =
    (member && member.redeemedAt) ||
    (await Payment.exists({ userId, couponId: coupon._id, status: 'PAID' }));

  if (alreadyUsed) {
    const endsAt = await currentAccessEnd(userId, coupon.appliesTo, coupon.courseId);
    return deny('ALREADY_REDEEMED', 'You have already used this code', {
      alreadyRedeemed: true,
      validUntil: endsAt,
    });
  }

  if (coupon.membersOnly && !member) {
    return deny('NOT_ELIGIBLE', `This code isn't available for your number (${maskMobile(mobile)})`, {
      needsSupport: true,
      mobileMasked: maskMobile(mobile),
    });
  }

  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return deny('LIMIT_REACHED', 'This code has reached its limit', { needsSupport: true });
  }

  return { ok: true, coupon, member, memberIndex: idx, user, mobile };
}

/**
 * Logs a refusal on the coupon itself. A batch where several numbers were
 * mistyped shows up as a denied count in the admin panel — those are paying
 * customers sitting locked out who may never bother to call.
 */
async function recordDenial(code, reason, userId) {
  const trimmed = String(code || '').trim().toUpperCase();
  console.log(`[coupon] DENIED code=${trimmed} user=${userId} reason=${reason}`);
  if (reason !== 'NOT_ELIGIBLE' && reason !== 'LIMIT_REACHED') return;
  await Coupon.updateOne(
    { code: trimmed },
    { $inc: { deniedCount: 1 }, $set: { lastDeniedAt: new Date() } }
  ).catch((err) => logger.error(`[coupon] denial count failed: ${err.message || err}`));
}

/**
 * Turns a validated coupon into real access.
 *
 * `razorpayOrderId` gets a synthetic `coupon_<id>` value on purpose: that field
 * carries a unique index, and a free activation never receives a real order id,
 * so leaving every such row at the schema default of '' would make the second
 * redemption collide with the first.
 */
async function redeemCoupon({ code, userId, organizationId }) {
  const check = await evaluateCoupon({ code, userId });
  if (!check.ok) {
    await recordDenial(code, check.code, userId);
    return check;
  }

  const { coupon, memberIndex: idx, mobile } = check;

  const payment = await Payment.create({
    userId,
    organizationId: organizationId || coupon.organizationId,
    productType: coupon.appliesTo,
    productId: coupon.appliesTo === 'course' ? coupon.courseId : null,
    productTitle: coupon.title || `${coupon.code} (coupon)`,
    razorpayOrderId: `coupon_${new Types.ObjectId()}`,
    baseAmount: 0,
    discountAmount: 0,
    amount: 0,
    // Always 'live': a coupon activation is a real customer getting real access,
    // regardless of which Razorpay mode the gateway happens to be in. Tagging it
    // 'test' would hide genuine activations from the live view of Transactions.
    mode: 'live',
    couponCode: coupon.code,
    couponId: coupon._id,
    status: 'PAID',
    confirmedVia: 'coupon',
    paidAt: new Date(),
    accessDurationDays: coupon.accessDurationDays || 0,
  });

  let granted;
  try {
    granted = await grantAccess(payment);
  } catch (err) {
    // The row stays PAID with accessGranted:false, which paymentReconcileCron
    // already sweeps and retries — so the customer is not left stranded.
    logger.error(`[coupon] grant failed code=${coupon.code} user=${userId}: ${err.message || err}`);
    return deny('GRANT_FAILED', 'Something went wrong activating your access. Please contact support.', {
      needsSupport: true,
    });
  }

  if (idx >= 0) {
    coupon.allowedMembers[idx].redeemedAt = new Date();
    coupon.allowedMembers[idx].userId = userId;
    await coupon.save().catch((err) =>
      logger.error(`[coupon] member mark failed: ${err.message || err}`)
    );
  }

  console.log(
    `[coupon] REDEEMED code=${coupon.code} user=${userId} mobile=${maskMobile(mobile)} ` +
    `unlocks=${coupon.appliesTo} until=${granted.endsAt && granted.endsAt.toISOString()}`
  );

  return {
    ok: true,
    unlocked: coupon.appliesTo,
    title: coupon.title || 'Premium Access',
    validUntil: granted.endsAt,
    paymentId: payment._id,
  };
}

module.exports = { evaluateCoupon, redeemCoupon, recordDenial, currentAccessEnd, memberIndex };
