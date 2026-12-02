/**
 * Coupons for customers who paid offline.
 *
 * Staff create one coupon per package they sell (3 / 6 / 12 months) and add
 * customers to it by phone number — including customers who have not installed
 * the app yet, which is why the member list is keyed by phone and not userId.
 *
 * The customer-facing half is deliberately forgiving: a wrong code says so, a
 * repeat tap shows their existing access, and only a genuine eligibility miss
 * routes them to support.
 */
const { Coupon, User } = require('../models');
const { evaluateCoupon, redeemCoupon, recordDenial } = require('../services/couponAccess');
const { resolveWhatsappNumber, resolveOrganizationId } = require('../utils/contactNumber');
const { normalizeMobile, isValidMobile } = require('../utils/phone');
const { resolveProduct } = require('../services/paymentAccess');
const paginate = require('../utils/pagination');
const { allow, recordFailure, reset } = require('../utils/attemptLimiter');
const logger = require('../utils/logger');

const fail = (res, status, code, message, extra = {}) =>
  res.status(status).json({ success: false, code, message, ...extra });

const ok = (res, data) => res.json({ success: true, data });

/** 90 -> "3 Months". Keeps the modal reading like the package the customer bought. */
const durationLabel = (days) => {
  const d = Number(days) || 0;
  if (d <= 0) return '';
  if (d % 365 === 0) return `${d / 365} Year${d / 365 > 1 ? 's' : ''}`;
  if (d % 30 === 0) return `${d / 30} Month${d / 30 > 1 ? 's' : ''}`;
  return `${d} Days`;
};

/** The number shown on the "contact us" button — admin-controlled, never hardcoded. */
const supportNumber = async (req) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const { number } = await resolveWhatsappNumber('', organizationId);
    return number;
  } catch (err) {
    logger.error(`[coupon] support number lookup failed: ${err.message || err}`);
    return '';
  }
};

/** Display-only list price, so the modal can strike it through. Never blocks redemption. */
const listPrice = async (appliesTo, courseId, organizationId) => {
  try {
    const p = await resolveProduct({ productType: appliesTo, productId: courseId, organizationId });
    return p.ok ? Math.round(p.baseAmount / 100) : 0;
  } catch {
    return 0;
  }
};

const offerPayload = async (coupon, organizationId) => ({
  code: coupon.code,
  title: coupon.title || 'Premium Access',
  unlocks: coupon.appliesTo,
  durationDays: coupon.accessDurationDays || 0,
  durationLabel: durationLabel(coupon.accessDurationDays),
  originalPrice: await listPrice(coupon.appliesTo, coupon.courseId, organizationId),
  payableAmount: 0,
});

// ---------------------------------------------------------------- app side

/**
 * GET /api/coupons/available
 *
 * The piece that makes this effortless: if staff added the customer's number
 * before they signed up, the app shows the activation modal by itself and the
 * customer never types a code at all.
 */
const getAvailableOffers = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'UNAUTHORIZED', 'Login required');

    const user = await User.findById(userId).select('mobile organizationId').lean();
    const mobile = normalizeMobile(user?.mobile);
    if (!mobile) return ok(res, { offers: [] });

    const coupons = await Coupon.find({
      isActive: true,
      'allowedMembers.mobile': mobile,
      $or: [{ expiryAt: null }, { expiryAt: { $gte: new Date() } }],
    }).limit(10);

    const offers = [];
    for (const coupon of coupons) {
      const member = (coupon.allowedMembers || []).find((m) => normalizeMobile(m.mobile) === mobile);
      if (member?.redeemedAt) continue;
      if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) continue;
      offers.push(await offerPayload(coupon, user?.organizationId));
    }

    return ok(res, { offers });
  } catch (err) {
    logger.error('getAvailableOffers error:', err);
    // An offer we failed to look up must never block the home screen
    return ok(res, { offers: [] });
  }
};

/**
 * POST /api/coupons/preview  { code }
 *
 * Validates and describes, but grants nothing — so closing the modal or losing
 * the network costs the customer nothing.
 */
const previewCoupon = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'UNAUTHORIZED', 'Login required');

    const limitKey = `coupon:${userId}`;
    if (!allow(limitKey)) {
      return fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Please try again later.', {
        supportNumber: await supportNumber(req),
      });
    }

    const result = await evaluateCoupon({ code: req.body?.code, userId });

    if (!result.ok) {
      // Only a wrong code counts as a guess. A real customer who simply is not
      // on the list yet must not be locked out of retrying after support adds them.
      if (result.code === 'INVALID_CODE') recordFailure(limitKey);
      await recordDenial(req.body?.code, result.code, userId);
      const status = result.code === 'ALREADY_REDEEMED' ? 200 : 400;
      return res.status(status).json({
        success: false,
        code: result.code,
        message: result.message,
        validUntil: result.validUntil || null,
        // Lets a later app version tell a real discount code apart from a typo;
        // both report INVALID_CODE so today's app keeps sending each to checkout.
        ...(result.useAtCheckout ? { useAtCheckout: true } : {}),
        ...(result.needsSupport ? { supportNumber: await supportNumber(req) } : {}),
      });
    }

    reset(limitKey);
    return ok(res, await offerPayload(result.coupon, result.user?.organizationId));
  } catch (err) {
    logger.error('previewCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

/**
 * POST /api/coupons/redeem  { code }
 *
 * The "Activate Now" button. Grants access and writes an audit row.
 */
const applyCoupon = async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'UNAUTHORIZED', 'Login required');

    const limitKey = `coupon:${userId}`;
    if (!allow(limitKey)) {
      return fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Too many attempts. Please try again later.', {
        supportNumber: await supportNumber(req),
      });
    }

    const result = await redeemCoupon({
      code: req.body?.code,
      userId,
      organizationId: req.user?.organizationId,
    });

    if (!result.ok) {
      if (result.code === 'INVALID_CODE') recordFailure(limitKey);
      const status = result.code === 'ALREADY_REDEEMED' ? 200 : 400;
      return res.status(status).json({
        success: false,
        code: result.code,
        message: result.message,
        validUntil: result.validUntil || null,
        // Lets a later app version tell a real discount code apart from a typo;
        // both report INVALID_CODE so today's app keeps sending each to checkout.
        ...(result.useAtCheckout ? { useAtCheckout: true } : {}),
        ...(result.needsSupport ? { supportNumber: await supportNumber(req) } : {}),
      });
    }

    reset(limitKey);
    return ok(res, {
      unlocked: result.unlocked,
      title: result.title,
      validUntil: result.validUntil,
    });
  } catch (err) {
    logger.error('applyCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

// -------------------------------------------------------------- admin side

const listCoupons = async (req, res) => {
  try {
    const { page, limit, search = '', isActive } = req.query;
    const filter = {};
    if (req.user?.organizationId) filter.organizationId = req.user.organizationId;
    if (search) filter.code = { $regex: String(search).trim(), $options: 'i' };
    if (isActive === 'true' || isActive === 'false') filter.isActive = isActive === 'true';

    const result = await paginate(Coupon, { filter, page, limit, sort: { createdAt: -1 } });

    const items = (result.data || []).map((c) => {
      const doc = c.toObject ? c.toObject() : c;
      const members = doc.allowedMembers || [];
      return {
        ...doc,
        allowedMembers: undefined,       // the list can be long; fetched per coupon
        memberCount: members.length,
        redeemedCount: members.filter((m) => m.redeemedAt).length,
        durationLabel: durationLabel(doc.accessDurationDays),
      };
    });

    return res.json({ success: true, data: items, meta: result.meta });
  } catch (err) {
    logger.error('listCoupons error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not load coupons');
  }
};

const getCoupon = async (req, res) => {
  try {
    const coupon = await Coupon.findById(req.params.couponId)
      .populate('allowedMembers.addedBy', 'name')
      .lean();
    if (!coupon) return fail(res, 404, 'NOT_FOUND', 'Coupon not found');

    coupon.durationLabel = durationLabel(coupon.accessDurationDays);
    coupon.allowedMembers = (coupon.allowedMembers || []).sort(
      (a, b) => new Date(b.addedAt) - new Date(a.addedAt)
    );
    return ok(res, coupon);
  } catch (err) {
    logger.error('getCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not load coupon');
  }
};

const createCoupon = async (req, res) => {
  try {
    const {
      code, title = '', appliesTo = 'premium', accessDurationDays = 0,
      courseId = null, membersOnly = true, usageLimit = 0, expiryAt = null,
      type = 'PERCENTAGE', value = 100, isActive = true,
    } = req.body || {};

    const normalized = String(code || '').trim().toUpperCase();
    if (!normalized) return fail(res, 400, 'CODE_REQUIRED', 'Code is required');
    if (!/^[A-Z0-9_-]{3,32}$/.test(normalized)) {
      return fail(res, 400, 'CODE_INVALID', 'Use 3-32 letters, numbers, - or _');
    }
    if (Number(accessDurationDays) <= 0) {
      return fail(res, 400, 'DURATION_REQUIRED', 'Choose how long access should last');
    }
    if (appliesTo === 'course' && !courseId) {
      return fail(res, 400, 'COURSE_REQUIRED', 'Pick a course for a course coupon');
    }

    const exists = await Coupon.findOne({ code: normalized }).select('_id').lean();
    if (exists) return fail(res, 409, 'CODE_TAKEN', 'That code already exists');

    const coupon = await Coupon.create({
      organizationId: req.user?.organizationId,
      code: normalized,
      title: String(title).trim(),
      type, value,
      appliesTo,
      accessDurationDays: Number(accessDurationDays),
      courseId: appliesTo === 'course' ? courseId : null,
      membersOnly: Boolean(membersOnly),
      usageLimit: Number(usageLimit) || 0,
      expiryAt: expiryAt ? new Date(expiryAt) : null,
      isActive: Boolean(isActive),
    });

    console.log(`[coupon] CREATED ${coupon.code} by=${req.user?.userId} unlocks=${appliesTo} days=${accessDurationDays}`);
    return res.status(201).json({ success: true, data: coupon });
  } catch (err) {
    logger.error('createCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not create coupon');
  }
};

const updateCoupon = async (req, res) => {
  try {
    const allowed = ['title', 'accessDurationDays', 'usageLimit', 'expiryAt', 'isActive', 'membersOnly'];
    const patch = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    if (patch.expiryAt) patch.expiryAt = new Date(patch.expiryAt);

    const coupon = await Coupon.findByIdAndUpdate(req.params.couponId, patch, { new: true });
    if (!coupon) return fail(res, 404, 'NOT_FOUND', 'Coupon not found');
    return ok(res, coupon);
  } catch (err) {
    logger.error('updateCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not update coupon');
  }
};

const deleteCoupon = async (req, res) => {
  try {
    const coupon = await Coupon.findById(req.params.couponId).select('code usedCount');
    if (!coupon) return fail(res, 404, 'NOT_FOUND', 'Coupon not found');

    // Deleting a coupon people have already redeemed would destroy the audit
    // trail behind their access. Deactivate instead — it stops new redemptions
    // and keeps the history intact.
    if (coupon.usedCount > 0) {
      await Coupon.updateOne({ _id: coupon._id }, { isActive: false });
      return ok(res, { deactivated: true, message: 'Coupon was already used, so it was deactivated instead of deleted' });
    }

    await Coupon.deleteOne({ _id: coupon._id });
    return ok(res, { deleted: true });
  } catch (err) {
    logger.error('deleteCoupon error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not delete coupon');
  }
};

/**
 * POST /api/coupons/:couponId/members   { mobile, name, note }
 *
 * The one box staff use. It takes a raw number whether or not that person has
 * ever opened the app; if an account already exists we attach it so the panel
 * can show a real name.
 */
const addMember = async (req, res) => {
  try {
    const { mobile, name = '', note = '' } = req.body || {};
    const normalized = normalizeMobile(mobile);

    if (!isValidMobile(normalized)) {
      return fail(res, 400, 'MOBILE_INVALID', 'Enter a valid 10-digit mobile number');
    }

    const coupon = await Coupon.findById(req.params.couponId);
    if (!coupon) return fail(res, 404, 'NOT_FOUND', 'Coupon not found');

    if ((coupon.allowedMembers || []).some((m) => normalizeMobile(m.mobile) === normalized)) {
      return fail(res, 409, 'ALREADY_MEMBER', 'This number is already on the list');
    }

    // The same person on two active coupons would get whichever they apply
    // first — worth warning about rather than silently allowing.
    const clash = await Coupon.findOne({
      _id: { $ne: coupon._id },
      isActive: true,
      'allowedMembers.mobile': normalized,
    }).select('code').lean();

    const existing = await User.findOne({ mobile: { $regex: `${normalized}$` }, role: 'USER' })
      .select('_id name').lean();

    coupon.allowedMembers.push({
      mobile: normalized,
      name: String(name).trim() || existing?.name || '',
      note: String(note).trim(),
      userId: existing?._id || null,
      addedBy: req.user?.userId || null,
      addedAt: new Date(),
    });
    await coupon.save();

    console.log(`[coupon] MEMBER ADDED ${coupon.code} mobile=${normalized} by=${req.user?.userId}`);

    return ok(res, {
      added: true,
      hasAccount: Boolean(existing),
      memberCount: coupon.allowedMembers.length,
      warning: clash ? `This number is also on coupon ${clash.code}` : '',
    });
  } catch (err) {
    logger.error('addMember error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not add member');
  }
};

const removeMember = async (req, res) => {
  try {
    const normalized = normalizeMobile(req.params.mobile);
    const coupon = await Coupon.findById(req.params.couponId);
    if (!coupon) return fail(res, 404, 'NOT_FOUND', 'Coupon not found');

    const member = (coupon.allowedMembers || []).find((m) => normalizeMobile(m.mobile) === normalized);
    if (!member) return fail(res, 404, 'NOT_FOUND', 'Number is not on this list');

    coupon.allowedMembers = coupon.allowedMembers.filter(
      (m) => normalizeMobile(m.mobile) !== normalized
    );
    await coupon.save();

    console.log(`[coupon] MEMBER REMOVED ${coupon.code} mobile=${normalized} by=${req.user?.userId}`);

    // Removing someone who already activated does NOT revoke what they hold —
    // a tidy-up click must never silently cut off a real customer. Revoking is
    // a separate, deliberate action on their subscription.
    return ok(res, {
      removed: true,
      hadRedeemed: Boolean(member.redeemedAt),
      message: member.redeemedAt
        ? 'Removed from the list. Their existing access was NOT revoked.'
        : 'Removed from the list.',
    });
  } catch (err) {
    logger.error('removeMember error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Could not remove member');
  }
};

/**
 * GET /api/coupons/admin/user-search?q=
 *
 * Powers the single add-box: type a name to find an existing user, or a number
 * that belongs to nobody yet and add it anyway.
 */
const searchUsers = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 3) return ok(res, { users: [] });

    const digits = q.replace(/\D/g, '');
    const filter = digits.length >= 4
      ? { mobile: { $regex: digits } }
      : { name: { $regex: q, $options: 'i' } };

    const users = await User.find({ ...filter, role: 'USER' })
      .select('name mobile')
      .limit(10)
      .lean();

    return ok(res, {
      users: users.map((u) => ({ _id: u._id, name: u.name || '', mobile: normalizeMobile(u.mobile) })),
    });
  } catch (err) {
    logger.error('searchUsers error:', err);
    return ok(res, { users: [] });
  }
};

module.exports = {
  getAvailableOffers, previewCoupon, applyCoupon,
  listCoupons, getCoupon, createCoupon, updateCoupon, deleteCoupon,
  addMember, removeMember, searchUsers,
};
