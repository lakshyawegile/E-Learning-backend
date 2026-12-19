const { PopupBanner, PopupBannerView, PlatformPremiumAccess, CourseSubscription, DashboardConfig } = require('../models');
const logger = require('../utils/logger');

/**
 * Picks the one popup to show on app open, and records that it was shown.
 *
 * Eligibility is: active, inside its schedule, audience matches, and the
 * frequency rule allows it for this user. Highest priority wins.
 */

/** Same rule as GET /api/subscriptions/me/status, so the two never disagree. */
const hasActivePremium = async (userId) => {
  if (!userId) return false;
  const now = new Date();
  const windowFilter = { userId, status: 'ACTIVE', startDate: { $lte: now }, endDate: { $gte: now } };
  const [platform, course] = await Promise.all([
    PlatformPremiumAccess.exists(windowFilter),
    CourseSubscription.exists(windowFilter),
  ]);
  return Boolean(platform || course);
};

const isSameLocalDay = (a, b) => {
  if (!a || !b) return false;
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
};

/**
 * @returns {boolean} true when this popup may be shown to this user now
 */
const frequencyAllows = (popup, view) => {
  if (popup.frequency === 'every_open') return true;
  // An anonymous caller has no view history, so anything but every_open would
  // show forever. Treated as "show once per app open" rather than never.
  if (!view) return true;
  if (view.dismissedAt) return false;
  if (popup.frequency === 'once_per_user') return !view.seenCount;
  if (popup.frequency === 'once_per_day') return !isSameLocalDay(view.lastSeenAt, new Date());
  return true;
};

const serializePopup = (p) => ({
  id: String(p._id),
  title: p.title,
  description: p.description || '',
  imageUrl: p.imageUrl || '',
  // Null rather than empty strings, so the app can branch on presence alone.
  button: p.buttonLabel && p.buttonLink ? { label: p.buttonLabel, link: p.buttonLink } : null,
  frequency: p.frequency,
  updatedAt: p.updatedAt,
});


/**
 * The popup this org had before Popup Banners existed, read out of
 * DashboardConfig.addons.popup and shaped like a real one.
 *
 * Used only while the org has no PopupBanner of its own, so /api/app-open
 * returns what the app shows today instead of nothing. The first banner an
 * admin creates takes over permanently.
 *
 * id is the string 'legacy', not an ObjectId: there is no document to point
 * at. The dismiss route rejects it with INVALID_ID, which is why this is
 * always every_open - there is nothing to record a view or a dismissal
 * against, so it must not pretend to be once-per-day.
 */
const legacyPopup = async (organizationId) => {
  const config = await DashboardConfig.findOne({ organizationId }).select('addons').lean();
  const p = config?.addons?.popup;
  if (!p || typeof p !== 'object') return null;
  // An all-empty object is not a popup worth showing.
  if (!p.title && !p.description && !p.imageUrl) return null;
  return {
    id: 'legacy',
    title: p.title || '',
    description: p.description || '',
    imageUrl: p.imageUrl || '',
    button: p.link ? { label: p.buttonLabel || 'Learn more', link: p.link } : null,
    frequency: 'every_open',
    // Lets the app and the admin UI tell this apart from a managed banner.
    isLegacy: true,
    updatedAt: null,
  };
};

/**
 * @param {string} organizationId
 * @param {string|null} userId
 * @returns {Promise<object|null>} the popup to show, already serialized
 */
const pickPopupForUser = async (organizationId, userId) => {
  const now = new Date();
  const candidates = await PopupBanner.find({
    organizationId,
    isActive: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
    ],
  })
    .sort({ priority: -1, createdAt: -1 })
    .lean();

  // Nothing scheduled. If this org has never created a banner at all, fall
  // back to its pre-existing addons.popup rather than handing back nothing.
  // Checked only on the empty path, so the normal case stays at one query.
  if (!candidates.length) {
    if (await PopupBanner.exists({ organizationId })) return null;
    return legacyPopup(organizationId);
  }

  // Only pay for the premium lookup when a popup actually targets by it.
  let premium = null;
  const needsPremium = candidates.some((p) => p.audience === 'free' || p.audience === 'premium');
  if (needsPremium) premium = await hasActivePremium(userId);

  const eligibleByAudience = candidates.filter((p) => {
    if (p.audience === 'all') return true;
    if (p.audience === 'premium') return premium === true;
    if (p.audience === 'free') return premium === false;
    return true;
  });
  if (!eligibleByAudience.length) return null;

  // One query for every candidate's view row, rather than one per popup.
  let viewsByPopup = new Map();
  if (userId) {
    const views = await PopupBannerView.find({
      userId,
      popupId: { $in: eligibleByAudience.map((p) => p._id) },
    }).lean();
    viewsByPopup = new Map(views.map((v) => [String(v.popupId), v]));
  }

  const chosen = eligibleByAudience.find((p) => frequencyAllows(p, viewsByPopup.get(String(p._id))));
  if (!chosen) return null;

  // Recorded here rather than via a second call from the app: a popup the
  // server has handed out is treated as shown. That keeps the app's job to a
  // single GET, at the cost of burning a once_per_user popup if the app is
  // killed before it renders.
  if (userId && chosen.frequency !== 'every_open') {
    PopupBannerView.updateOne(
      { userId, popupId: chosen._id },
      { $inc: { seenCount: 1 }, $set: { lastSeenAt: new Date() } },
      { upsert: true }
    ).catch((err) => logger.error('PopupBannerView write failed', { message: err.message }));
  }

  return serializePopup(chosen);
};

module.exports = { pickPopupForUser, serializePopup, frequencyAllows, hasActivePremium, legacyPopup };
