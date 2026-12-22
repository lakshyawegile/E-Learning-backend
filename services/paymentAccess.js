/**
 * Pricing and entitlement for paid products.
 *
 * Two rules drive everything here:
 *   1. The price is resolved server-side from the database. The app never
 *      sends an amount — otherwise anyone could pay Rs.1 for a Rs.61,000 course.
 *   2. Granting access is idempotent. /verify, the reconcile cron and a webhook
 *      can all confirm the same payment; only the first one may grant.
 */
const { Course, Coupon, CourseSubscription, PlatformPremiumAccess, PremiumFeaturesConfig, User } = require('../models');
const { planId: idOfPlan, durationLabel } = require('./premiumPlans');
const { normalizeMobile } = require('../utils/phone');
const logger = require('../utils/logger');

const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);
const envRupees = (name) => Number(process.env[name] || 0);
const envDays = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const ACCESS_DAYS = {
  course: () => envDays('PAYMENT_COURSE_ACCESS_DAYS', 365),
  premium: () => envDays('PAYMENT_PREMIUM_ACCESS_DAYS', 365),
  one_on_one: () => envDays('PAYMENT_ONE_ON_ONE_ACCESS_DAYS', 365),
};

/**
 * Resolves what is being bought and what it costs, in paise.
 *
 * Courses carry a real numeric `basePrice`, and premium plans a price and a
 * duration set in the dashboard. A premium order without a planId (app versions
 * from before plans) and one-on-one still take their amount from env. Anything
 * without a usable price is refused rather than guessed.
 */
async function resolveProduct({ productType, productId, planId, organizationId }) {
  if (productType === 'premium' && planId) {
    const config = organizationId
      ? await PremiumFeaturesConfig.findOne({ organizationId, isActive: true }).select('plans').lean()
      : null;
    const plan = (config?.plans || []).find((p) => p.isActive !== false && idOfPlan(p.durationDays) === planId);
    if (!plan) return { ok: false, code: 'PLAN_NOT_FOUND', message: 'This plan is no longer available' };

    return {
      ok: true,
      baseAmount: toPaise(plan.price),
      title: `Premium Access - ${durationLabel(plan.durationDays)}`,
      productId: null,
      accessDurationDays: plan.durationDays,
    };
  }

  if (productType === 'course') {
    if (!productId) return { ok: false, code: 'PRODUCT_ID_REQUIRED', message: 'productId is required for a course' };

    const course = await Course.findById(productId).select('title basePrice isPublished organizationId').lean();
    if (!course) return { ok: false, code: 'PRODUCT_NOT_FOUND', message: 'Course not found' };
    if (!course.isPublished) return { ok: false, code: 'PRODUCT_UNAVAILABLE', message: 'Course is not published' };
    if (organizationId && String(course.organizationId) !== String(organizationId)) {
      return { ok: false, code: 'PRODUCT_NOT_FOUND', message: 'Course not found' };
    }

    const baseAmount = toPaise(course.basePrice);
    if (baseAmount <= 0) {
      return { ok: false, code: 'PRICE_NOT_SET', message: 'This course has no price set' };
    }
    return { ok: true, baseAmount, title: course.title, productId: course._id };
  }

  if (productType === 'premium' || productType === 'one_on_one') {
    const key = productType === 'premium' ? 'PAYMENT_PREMIUM_AMOUNT' : 'PAYMENT_ONE_ON_ONE_AMOUNT';
    const baseAmount = toPaise(envRupees(key));
    if (baseAmount <= 0) {
      return {
        ok: false,
        code: 'PRICE_NOT_SET',
        message: `No price configured for ${productType} — set ${key} in .env (in rupees)`,
      };
    }
    const title = productType === 'premium' ? 'Premium Access' : 'One-on-One Session';
    return { ok: true, baseAmount, title, productId: null };
  }

  return { ok: false, code: 'UNKNOWN_PRODUCT_TYPE', message: `Unsupported productType: ${productType}` };
}

/**
 * Validates a coupon and returns the discount in paise. Nothing is consumed
 * here — usedCount only moves when the payment actually succeeds, so an
 * abandoned checkout does not burn a limited coupon.
 */
async function resolveCoupon({ code, baseAmount, productType, productId, userId, organizationId }) {
  const trimmed = String(code || '').trim().toUpperCase();
  if (!trimmed) return { ok: true, discountAmount: 0, couponId: null, couponCode: '' };

  const coupon = await Coupon.findOne({ code: trimmed, organizationId, isActive: true });
  if (!coupon) return { ok: false, code: 'COUPON_INVALID', message: 'Coupon not found or inactive' };

  if (coupon.expiryAt && coupon.expiryAt < new Date()) {
    return { ok: false, code: 'COUPON_EXPIRED', message: 'This coupon has expired' };
  }
  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return { ok: false, code: 'COUPON_EXHAUSTED', message: 'This coupon has already been fully used' };
  }
  if (coupon.assignedTo && String(coupon.assignedTo) !== String(userId)) {
    return { ok: false, code: 'COUPON_NOT_YOURS', message: 'This coupon is not valid for your account' };
  }
  if (coupon.courseId && (productType !== 'course' || String(coupon.courseId) !== String(productId))) {
    return { ok: false, code: 'COUPON_WRONG_PRODUCT', message: 'This coupon does not apply to this item' };
  }

  // A members-only coupon must not be usable as a discount on an ordinary
  // Razorpay checkout, or the member list is bypassed by the paid path.
  if (coupon.membersOnly) {
    const me = await User.findById(userId).select('mobile').lean();
    const mine = normalizeMobile(me?.mobile);
    const listed = (coupon.allowedMembers || []).some((m) => normalizeMobile(m.mobile) === mine);
    if (!mine || !listed) {
      return { ok: false, code: 'COUPON_NOT_YOURS', message: 'This coupon is not valid for your account' };
    }
  }
  if (coupon.appliesTo && coupon.appliesTo !== productType) {
    return { ok: false, code: 'COUPON_WRONG_PRODUCT', message: 'This coupon does not apply to this item' };
  }

  const raw = coupon.type === 'PERCENTAGE'
    ? Math.round((baseAmount * Number(coupon.value || 0)) / 100)
    : toPaise(coupon.value);

  // Never let a coupon push the payable amount below zero
  const discountAmount = Math.max(0, Math.min(raw, baseAmount));

  return { ok: true, discountAmount, couponId: coupon._id, couponCode: coupon.code };
}

/**
 * Hands out the entitlement for a paid payment. Safe to call repeatedly: the
 * `accessGranted` flag on the payment row is the guard, so whichever of
 * verify / reconcile / webhook arrives first wins and the rest are no-ops.
 *
 * Mutates and saves `payment`.
 */
async function grantAccess(payment) {
  if (payment.accessGranted) {
    return { ok: true, alreadyGranted: true, endsAt: payment.accessEndsAt };
  }
  if (payment.status !== 'PAID') {
    return { ok: false, code: 'NOT_PAID', message: 'Cannot grant access for an unpaid payment' };
  }

  // A coupon can dictate the term (3 / 6 / 12 months); otherwise the env default.
  const days = Number(payment.accessDurationDays) > 0
    ? Number(payment.accessDurationDays)
    : (ACCESS_DAYS[payment.productType] || ACCESS_DAYS.course)();

  const startsAt = new Date();

  // Extend, never replace. Someone with 2 months left who redeems a 6-month
  // code must end up with 8 — overwriting would silently destroy access they
  // already paid for.
  const existingEnd = await findActiveAccessEnd(payment);
  const base = existingEnd && existingEnd > startsAt ? existingEnd : startsAt;
  const endsAt = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);

  const origin = payment.confirmedVia === 'coupon'
    ? `Coupon ${payment.couponCode}`
    : `Razorpay ${payment.mode} payment ${payment.razorpayPaymentId}`;

  let grantRef = null;

  if (payment.productType === 'course') {
    // subscribedBy is required and normally holds the salesman; for a
    // self-serve purchase the buyer is also the grantor.
    const sub = await CourseSubscription.create({
      userId: payment.userId,
      courseId: payment.productId,
      organizationId: payment.organizationId,
      subscribedBy: payment.userId,
      startDate: startsAt,
      endDate: endsAt,
      status: 'ACTIVE',
      notes: origin,
    });
    grantRef = sub._id;
  } else {
    const grant = await PlatformPremiumAccess.create({
      userId: payment.userId,
      organizationId: payment.organizationId,
      startDate: startsAt,
      endDate: endsAt,
      status: 'ACTIVE',
      grantedBy: payment.userId,
      notes: `${origin} (${payment.productType})`,
    });
    grantRef = grant._id;
  }

  payment.accessGranted = true;
  payment.accessStartsAt = startsAt;
  payment.accessEndsAt = endsAt;
  payment.grantRef = grantRef;
  await payment.save();

  // Only consume the coupon once money has actually arrived
  if (payment.couponId) {
    await Coupon.updateOne({ _id: payment.couponId }, { $inc: { usedCount: 1 } }).catch((err) =>
      logger.error('[payments] coupon usedCount increment failed:', err.message || err)
    );
  }

  console.log(
    `[payments] access granted user=${payment.userId} ${payment.productType} ` +
    `days=${days} until=${endsAt.toISOString()} via=${payment.confirmedVia || 'verify'} ` +
    `${existingEnd ? 'EXTENDED ' : ''}origin=${origin}`
  );

  return { ok: true, alreadyGranted: false, endsAt, grantRef };
}

/**
 * The end date of the access this user already holds for the same product, or
 * null. Used so a new grant stacks on top instead of truncating it.
 */
async function findActiveAccessEnd(payment) {
  const now = new Date();

  if (payment.productType === 'course') {
    const sub = await CourseSubscription.findOne({
      userId: payment.userId,
      courseId: payment.productId,
      status: 'ACTIVE',
      endDate: { $gte: now },
    }).sort({ endDate: -1 }).select('endDate').lean();
    return sub?.endDate || null;
  }

  const grant = await PlatformPremiumAccess.findOne({
    userId: payment.userId,
    status: 'ACTIVE',
    endDate: { $gte: now },
  }).sort({ endDate: -1 }).select('endDate').lean();
  return grant?.endDate || null;
}

module.exports = { resolveProduct, resolveCoupon, grantAccess, findActiveAccessEnd, toPaise, ACCESS_DAYS };
