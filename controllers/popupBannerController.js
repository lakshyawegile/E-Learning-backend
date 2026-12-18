const { isValidObjectId } = require('mongoose');
const { PopupBanner, PopupBannerView, CtoBanner } = require('../models');
const { resolveOrganizationId } = require('../utils/contactNumber');
const { pickPopupForUser } = require('../services/popupBanner');
const logger = require('../utils/logger');

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/* ------------------------------- app ------------------------------- */

/**
 * GET /api/app-open
 *
 * The small endpoint the app calls on launch, in place of reading banners out
 * of the 400-line GET /api/dashboard. Two indexed queries, no courses, no
 * progress, no enrollment joins.
 *
 * Deliberately never errors: a failure here must not block the app from
 * opening, so a broken popup degrades to `popup: null`.
 */
const getAppOpen = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    if (!organizationId) return res.json({ success: true, data: { popup: null, banners: { carousel: [], inline: [] } } });

    const userId = req.user?.userId || null;

    const [popup, banners] = await Promise.all([
      pickPopupForUser(organizationId, userId),
      CtoBanner.find({ organizationId, isActive: true, type: { $in: ['CAROUSEL', 'INLINE'] } })
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    return res.json({
      success: true,
      data: {
        popup,
        // Same shape GET /api/dashboard/banners returns, so the app can switch
        // across without changing how it reads banners.
        banners: {
          carousel: banners.filter((b) => b.type === 'CAROUSEL'),
          inline: banners.filter((b) => b.type === 'INLINE'),
        },
      },
    });
  } catch (err) {
    logger.error('getAppOpen error:', err);
    return res.json({ success: true, data: { popup: null, banners: { carousel: [], inline: [] } } });
  }
};

/**
 * POST /api/app-open/popup/:popupId/dismiss
 * The user pressed close. For once_per_day this ends it for good, which is
 * what "don't show me this again" means to a person.
 */
const dismissPopup = async (req, res) => {
  try {
    const { popupId } = req.params;
    const userId = req.user?.userId;
    if (!userId) return fail(res, 401, 'NO_TOKEN', 'Login required');
    if (!isValidObjectId(popupId)) return fail(res, 400, 'INVALID_ID', 'Invalid popup id');

    await PopupBannerView.updateOne(
      { userId, popupId },
      { $set: { dismissedAt: new Date() }, $setOnInsert: { seenCount: 1, lastSeenAt: new Date() } },
      { upsert: true }
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('dismissPopup error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/* ------------------------------ admin ------------------------------ */

const ALLOWED = ['title', 'description', 'imageUrl', 'buttonLabel', 'buttonLink'];

const applyFields = (target, body) => {
  for (const f of ALLOWED) if (body[f] !== undefined) target[f] = String(body[f] ?? '').trim();

  for (const f of ['startsAt', 'endsAt']) {
    if (body[f] === undefined) continue;
    if (body[f] === null || body[f] === '') { target[f] = null; continue; }
    const d = new Date(body[f]);
    if (Number.isNaN(d.getTime())) return `${f} is not a valid date`;
    target[f] = d;
  }

  if (body.frequency !== undefined) {
    if (!['every_open', 'once_per_day', 'once_per_user'].includes(body.frequency))
      return 'frequency must be every_open, once_per_day or once_per_user';
    target.frequency = body.frequency;
  }
  if (body.audience !== undefined) {
    if (!['all', 'free', 'premium'].includes(body.audience)) return 'audience must be all, free or premium';
    target.audience = body.audience;
  }
  if (body.priority !== undefined) {
    const n = Number(body.priority);
    if (!Number.isFinite(n)) return 'priority must be a number';
    target.priority = n;
  }
  if (body.isActive !== undefined) target.isActive = Boolean(body.isActive);

  if (!target.title) return 'title is required';
  // A popup with neither an image nor words is an empty box on the user's screen.
  if (!target.imageUrl && !target.description) return 'add an image or a description';
  if (Boolean(target.buttonLabel) !== Boolean(target.buttonLink))
    return 'set both the button label and its link, or neither';
  if (target.startsAt && target.endsAt && target.startsAt >= target.endsAt)
    return 'startsAt must be before endsAt';
  return null;
};

const serializeAdmin = (p, views = null) => ({
  id: String(p._id),
  title: p.title,
  description: p.description || '',
  imageUrl: p.imageUrl || '',
  buttonLabel: p.buttonLabel || '',
  buttonLink: p.buttonLink || '',
  frequency: p.frequency,
  audience: p.audience,
  priority: p.priority || 0,
  startsAt: p.startsAt || null,
  endsAt: p.endsAt || null,
  isActive: Boolean(p.isActive),
  ...(views !== null ? { views } : {}),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const listPopups = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const popups = await PopupBanner.find({ organizationId }).sort({ priority: -1, createdAt: -1 }).lean();

    // How many people each popup actually reached — the first thing an admin
    // asks after switching one on.
    const counts = await PopupBannerView.aggregate([
      { $match: { popupId: { $in: popups.map((p) => p._id) } } },
      { $group: { _id: '$popupId', users: { $sum: 1 }, impressions: { $sum: '$seenCount' } } },
    ]);
    const byId = new Map(counts.map((c) => [String(c._id), c]));

    return res.json({
      success: true,
      data: popups.map((p) => {
        const c = byId.get(String(p._id));
        return serializeAdmin(p, { users: c?.users || 0, impressions: c?.impressions || 0 });
      }),
    });
  } catch (err) {
    logger.error('listPopups error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

const createPopup = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    if (!organizationId) return fail(res, 400, 'NO_ORG', 'No organization resolved');

    const doc = { organizationId, createdBy: req.user?.userId || null };
    const error = applyFields(doc, req.body || {});
    if (error) return fail(res, 400, 'VALIDATION', error);

    const created = await PopupBanner.create(doc);
    return res.status(201).json({ success: true, data: serializeAdmin(created) });
  } catch (err) {
    logger.error('createPopup error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

const updatePopup = async (req, res) => {
  try {
    const { popupId } = req.params;
    if (!isValidObjectId(popupId)) return fail(res, 400, 'INVALID_ID', 'Invalid popup id');
    const organizationId = await resolveOrganizationId(req);

    const popup = await PopupBanner.findOne({ _id: popupId, organizationId });
    if (!popup) return fail(res, 404, 'NOT_FOUND', 'Popup not found');

    const error = applyFields(popup, req.body || {});
    if (error) return fail(res, 400, 'VALIDATION', error);

    await popup.save();
    return res.json({ success: true, data: serializeAdmin(popup) });
  } catch (err) {
    logger.error('updatePopup error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

const deletePopup = async (req, res) => {
  try {
    const { popupId } = req.params;
    if (!isValidObjectId(popupId)) return fail(res, 400, 'INVALID_ID', 'Invalid popup id');
    const organizationId = await resolveOrganizationId(req);

    const popup = await PopupBanner.findOneAndDelete({ _id: popupId, organizationId });
    if (!popup) return fail(res, 404, 'NOT_FOUND', 'Popup not found');

    // The view rows are meaningless once the popup is gone, and leaving them
    // would silently suppress a future popup that reuses the id.
    await PopupBannerView.deleteMany({ popupId });
    return res.json({ success: true });
  } catch (err) {
    logger.error('deletePopup error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

module.exports = { getAppOpen, dismissPopup, listPopups, createPopup, updatePopup, deletePopup };
