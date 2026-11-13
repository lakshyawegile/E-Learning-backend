const crypto = require('crypto');
const { AppMediaItem } = require('../models');
const { resolveOrganizationId } = require('../utils/contactNumber');
const logger = require('../utils/logger');

// Sections the app knows about today. Adding one is a string here plus a panel
// in the dashboard — the model itself does not care.
const SECTIONS = {
  hero: { type: 'video', aspectRatio: '16:9', single: true },
  testimonials: { type: 'video', aspectRatio: '9:16', single: false },
  success_stories: { type: 'image', aspectRatio: '1:1', single: false },
};
const SECTION_KEYS = Object.keys(SECTIONS);

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/**
 * Stable per-item fingerprint. Prefers the real file checksum (video uploads
 * compute one); otherwise derives from url + updatedAt, which both change
 * whenever the file behind an item is replaced.
 */
const itemChecksum = (item) =>
  item.checksum ||
  crypto.createHash('sha1').update(`${item.url}|${new Date(item.updatedAt).getTime()}`).digest('hex').slice(0, 16);

const serializeItem = (item) => ({
  id: String(item._id),
  type: item.type,
  url: item.url,
  thumbnailUrl: item.thumbnailUrl || '',
  aspectRatio: item.aspectRatio || '',
  title: item.title || '',
  caption: item.caption || '',
  durationSeconds: item.durationSeconds ?? null,
  fileSizeBytes: item.fileSizeBytes ?? null,
  checksum: itemChecksum(item),
  status: item.status,
  updatedAt: item.updatedAt,
});

/**
 * GET /api/app-content/manifest   (public)
 *
 * The app calls this on every open. It is deliberately tiny, and when nothing
 * has changed it answers 304 with no body at all — one round trip, no payload,
 * and the app plays everything from its local cache.
 *
 * On 200 the app compares each item's `checksum` with its cached copy and
 * downloads only what actually changed.
 */
const getContentManifest = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    if (!organizationId) return res.json({ success: true, data: emptyManifest() });

    const items = await AppMediaItem.find({ organizationId, isActive: true })
      .sort({ section: 1, order: 1, createdAt: 1 })
      .lean();

    // Derived from the content itself rather than a counter someone has to
    // remember to bump: newest updatedAt plus the count, so an edit, an add and
    // a delete all move it.
    const newest = items.reduce((max, i) => Math.max(max, new Date(i.updatedAt).getTime()), 0);
    const version = crypto
      .createHash('sha1')
      .update(`${newest}|${items.length}`)
      .digest('hex')
      .slice(0, 16);
    const etag = `"${version}"`;

    res.setHeader('ETag', etag);
    // Always revalidate: the whole point is catching changes on app open
    res.setHeader('Cache-Control', 'no-cache');

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    const sections = emptyManifest().sections;
    for (const item of items) {
      if (!SECTION_KEYS.includes(item.section)) continue;
      if (SECTIONS[item.section].single) {
        // First active item wins; the admin UI only allows one anyway
        if (!sections[item.section]) sections[item.section] = serializeItem(item);
      } else {
        sections[item.section].push(serializeItem(item));
      }
    }

    return res.json({ success: true, data: { version, updatedAt: newest ? new Date(newest) : null, sections } });
  } catch (err) {
    logger.error('getContentManifest error:', err);
    // Fail soft: an empty manifest makes the app keep its cached copies rather
    // than wipe them, which is the safer failure for a home screen.
    return res.json({ success: true, data: emptyManifest() });
  }
};

function emptyManifest() {
  return {
    version: '',
    updatedAt: null,
    sections: { hero: null, testimonials: [], success_stories: [] },
  };
}

/* -------------------------------------------------------------------------- */
/* Admin                                                                      */
/* -------------------------------------------------------------------------- */

// GET /api/app-content/items?section=hero
const listMediaItems = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const filter = { organizationId };
    const section = String(req.query.section || '').trim().toLowerCase();
    if (section) filter.section = section;

    const items = await AppMediaItem.find(filter).sort({ section: 1, order: 1, createdAt: 1 }).lean();

    return res.json({
      success: true,
      data: items.map((i) => ({ ...serializeItem(i), section: i.section, isActive: i.isActive, order: i.order })),
    });
  } catch (err) {
    logger.error('listMediaItems error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// POST /api/app-content/items
const createMediaItem = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const section = String(req.body.section || '').trim().toLowerCase();
    if (!SECTION_KEYS.includes(section)) {
      return fail(res, 400, 'UNKNOWN_SECTION', `section must be one of: ${SECTION_KEYS.join(', ')}`);
    }

    const url = String(req.body.url || '').trim();
    if (!url) return fail(res, 400, 'URL_REQUIRED', 'url is required');

    const spec = SECTIONS[section];
    const type = String(req.body.type || spec.type);

    // A "single" section holds one item; replacing is the expected action, so
    // retire the previous one rather than making the admin delete it first.
    if (spec.single) {
      await AppMediaItem.updateMany({ organizationId, section, isActive: true }, { $set: { isActive: false } });
    }

    const last = await AppMediaItem.findOne({ organizationId, section }).sort({ order: -1 }).select('order').lean();

    const item = await AppMediaItem.create({
      organizationId,
      section,
      type,
      url,
      thumbnailUrl: String(req.body.thumbnailUrl || '').trim(),
      aspectRatio: String(req.body.aspectRatio || spec.aspectRatio),
      title: String(req.body.title || '').trim(),
      caption: String(req.body.caption || '').trim(),
      durationSeconds: req.body.durationSeconds ?? null,
      fileSizeBytes: req.body.fileSizeBytes ?? null,
      checksum: String(req.body.checksum || '').trim(),
      status: 'ready',
      order: Number.isFinite(Number(req.body.order)) ? Number(req.body.order) : (last?.order ?? 0) + 1,
      isActive: req.body.isActive === undefined ? true : Boolean(req.body.isActive),
      createdBy: req.user?.userId || null,
    });

    return res.status(201).json({ success: true, data: { ...serializeItem(item), section: item.section } });
  } catch (err) {
    logger.error('createMediaItem error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// PUT /api/app-content/items/:id
const updateMediaItem = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const item = await AppMediaItem.findOne({ _id: req.params.id, organizationId });
    if (!item) return fail(res, 404, 'NOT_FOUND', 'Item not found');

    const assign = (field, transform = (v) => v) => {
      if (req.body[field] !== undefined) item[field] = transform(req.body[field]);
    };
    assign('url', (v) => String(v).trim());
    assign('thumbnailUrl', (v) => String(v).trim());
    assign('aspectRatio', (v) => String(v).trim());
    assign('title', (v) => String(v).trim());
    assign('caption', (v) => String(v).trim());
    assign('checksum', (v) => String(v).trim());
    assign('durationSeconds');
    assign('fileSizeBytes');
    assign('order', (v) => Number(v) || 0);
    assign('isActive', (v) => Boolean(v));

    // Re-activating the single hero must retire whatever else is active
    if (SECTIONS[item.section]?.single && item.isActive) {
      await AppMediaItem.updateMany(
        { organizationId, section: item.section, isActive: true, _id: { $ne: item._id } },
        { $set: { isActive: false } }
      );
    }

    await item.save();
    return res.json({ success: true, data: { ...serializeItem(item), section: item.section } });
  } catch (err) {
    logger.error('updateMediaItem error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// DELETE /api/app-content/items/:id
const deleteMediaItem = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const deleted = await AppMediaItem.findOneAndDelete({ _id: req.params.id, organizationId });
    if (!deleted) return fail(res, 404, 'NOT_FOUND', 'Item not found');
    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteMediaItem error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// PUT /api/app-content/items/reorder   Body: { section, ids: [...] }
const reorderMediaItems = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const section = String(req.body.section || '').trim().toLowerCase();
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!section || !ids.length) return fail(res, 400, 'MISSING_FIELDS', 'section and ids are required');

    await Promise.all(
      ids.map((id, index) =>
        AppMediaItem.updateOne({ _id: id, organizationId, section }, { $set: { order: index + 1 } })
      )
    );
    return res.json({ success: true });
  } catch (err) {
    logger.error('reorderMediaItems error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

module.exports = {
  getContentManifest,
  listMediaItems,
  createMediaItem,
  updateMediaItem,
  deleteMediaItem,
  reorderMediaItems,
  SECTIONS,
};
