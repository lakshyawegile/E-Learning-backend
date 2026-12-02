const { isValidObjectId } = require('mongoose');
const { WebinarReplay, WebinarReplayComment, User } = require('../models');
const { resolveOrganizationId } = require('../utils/contactNumber');
const { parseYouTubeId, canonicalWatchUrl, embedUrl, thumbnailUrl: ytThumbnail } = require('../utils/youtube');
const logger = require('../utils/logger');

const fail = (res, status, code, message, extra = {}) =>
  res.status(status).json({ success: false, code, message, ...extra });

const MAX_COMMENT_LENGTH = 500;
const MAX_AUTHOR_LENGTH = 60;
const MAX_IMPORT_BATCH = 1000;
// Cap on comments sent to the app in one response; a replay with more than
// this is unusual, and the payload stays small enough to load in one go.
const MAX_COMMENTS_RETURNED = 2000;
const VIEWER_COMMENT_COOLDOWN_MS = 10 * 1000;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** '' / null → null; a parseable value → Date; anything else → undefined (invalid). */
const parseDate = (value) => {
  if (value === null || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

const parseSeconds = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const isVisibleNow = (replay, now = new Date()) =>
  replay.isEnabled &&
  (!replay.startsAt || replay.startsAt <= now) &&
  (!replay.endsAt || replay.endsAt > now);

/**
 * Where playback should begin for a viewer opening the player right now.
 * `loop` always starts at 0; `synced` puts everyone on the same moment.
 */
const startPositionSeconds = (replay, now = new Date()) => {
  if (replay.playbackMode !== 'synced' || !replay.durationSeconds) return 0;
  const anchor = new Date(replay.anchorAt || replay.createdAt).getTime();
  const elapsed = Math.max(0, (now.getTime() - anchor) / 1000);
  return Math.floor(elapsed % replay.durationSeconds);
};

const serializeReplay = (r) => ({
  id: String(r._id),
  title: r.title,
  description: r.description || '',
  badgeText: r.badgeText || 'We are live',
  recordedAt: r.recordedAt || null,
  video: {
    // 'upload' | 'youtube'. The app picks its player off this, so it is sent
    // even for old replays, where the model default fills it in.
    source: r.videoSource || 'upload',
    url: r.videoUrl,
    // Non-null only for YouTube. An app with a native YouTube player wants the
    // id; one that falls back to a WebView wants embedUrl.
    youtubeId: r.youtubeVideoId || null,
    embedUrl: r.youtubeVideoId ? embedUrl(r.youtubeVideoId) : null,
    // YouTube always has a usable still, so an admin who skips the thumbnail
    // field still gets a badge image instead of a blank rectangle.
    thumbnailUrl: r.thumbnailUrl || (r.youtubeVideoId ? ytThumbnail(r.youtubeVideoId) : ''),
    // Meaningless for a video we do not host; sent as empty/null, not omitted,
    // so the response shape never changes between the two sources.
    checksum: r.checksum || '',
    fileSizeBytes: r.fileSizeBytes ?? null,
    durationSeconds: r.durationSeconds ?? null,
  },
  playback: {
    mode: r.playbackMode,
    anchorAt: r.playbackMode === 'synced' ? r.anchorAt || r.createdAt : null,
  },
  cta: r.ctaLabel && r.ctaUrl ? { label: r.ctaLabel, url: r.ctaUrl, atSecond: r.ctaAtSecond || 0 } : null,
  allowViewerComments: Boolean(r.allowViewerComments),
  startsAt: r.startsAt || null,
  endsAt: r.endsAt || null,
  updatedAt: r.updatedAt,
});

const serializeAdminReplay = (r) => ({
  ...serializeReplay(r),
  isEnabled: Boolean(r.isEnabled),
  isVisibleNow: isVisibleNow(r),
  createdAt: r.createdAt,
});

const serializeComment = (c) => ({
  id: String(c._id),
  atSecond: c.atSecond,
  authorName: c.authorName,
  text: c.text,
  source: c.source,
});

const serializeAdminComment = (c) => ({
  ...serializeComment(c),
  status: c.status,
  userId: c.userId ? String(c.userId) : null,
  createdAt: c.createdAt,
});

/**
 * Copies admin-editable fields from `body` onto `target`, validating as it
 * goes. Only fields present in the body are touched, so the same function
 * serves create and partial update. Returns an error message, or null.
 */
const applyReplayFields = (target, body) => {
  const strings = ['title', 'description', 'badgeText', 'videoUrl', 'thumbnailUrl', 'checksum', 'ctaLabel', 'ctaUrl'];
  for (const field of strings) {
    if (body[field] !== undefined) target[field] = String(body[field] ?? '').trim();
  }

  for (const field of ['recordedAt', 'anchorAt', 'startsAt', 'endsAt']) {
    if (body[field] === undefined) continue;
    const d = parseDate(body[field]);
    if (d === undefined) return `${field} is not a valid date`;
    target[field] = d;
  }

  for (const field of ['durationSeconds', 'fileSizeBytes']) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === '') {
      target[field] = null;
      continue;
    }
    const n = parseSeconds(body[field]);
    if (n === undefined) return `${field} must be a non-negative number`;
    target[field] = n;
  }

  if (body.ctaAtSecond !== undefined) {
    const n = parseSeconds(body.ctaAtSecond);
    if (n === undefined) return 'ctaAtSecond must be a non-negative number';
    target.ctaAtSecond = n;
  }

  if (body.videoSource !== undefined) {
    if (!['upload', 'youtube'].includes(body.videoSource)) return "videoSource must be 'upload' or 'youtube'";
    target.videoSource = body.videoSource;
  }

  if (body.playbackMode !== undefined) {
    if (!['loop', 'synced'].includes(body.playbackMode)) return "playbackMode must be 'loop' or 'synced'";
    target.playbackMode = body.playbackMode;
  }

  if (body.allowViewerComments !== undefined) target.allowViewerComments = Boolean(body.allowViewerComments);
  if (body.isEnabled !== undefined) target.isEnabled = Boolean(body.isEnabled);

  // Cross-field checks run on the merged result
  if (!target.title) return 'title is required';

  // Old documents predate videoSource, so never trust it to be populated.
  const source = target.videoSource || 'upload';
  if (!target.videoUrl) {
    return source === 'youtube' ? 'a YouTube link is required' : 'videoUrl is required';
  }
  if (source === 'youtube') {
    const youtubeId = parseYouTubeId(target.videoUrl);
    if (!youtubeId) return 'videoUrl is not a YouTube link we recognise';
    target.youtubeVideoId = youtubeId;
    // Rewritten to one shape so the same video pasted as youtu.be and as a
    // watch URL does not look like two different videos.
    target.videoUrl = canonicalWatchUrl(youtubeId);
    // These describe a file we host. Cleared rather than left stale, which
    // matters when an admin switches an existing replay over to YouTube.
    target.checksum = '';
    target.fileSizeBytes = null;
  } else {
    target.youtubeVideoId = '';
  }
  if (target.playbackMode === 'synced' && !target.durationSeconds) {
    return 'durationSeconds is required for synced playback';
  }
  if (Boolean(target.ctaLabel) !== Boolean(target.ctaUrl)) {
    return 'ctaLabel and ctaUrl must be set together';
  }
  if (target.startsAt && target.endsAt && target.startsAt >= target.endsAt) {
    return 'startsAt must be before endsAt';
  }
  return null;
};

/** Only one replay per org is enabled; turning one on turns the others off. */
const disableOthers = (organizationId, keepId) =>
  WebinarReplay.updateMany(
    { organizationId, isEnabled: true, _id: { $ne: keepId } },
    { $set: { isEnabled: false } }
  );

/** Validates one admin-supplied comment. Returns { value } or { error }. */
const parseCommentInput = (input, durationSeconds) => {
  const text = String(input?.text ?? '').trim();
  const authorName = String(input?.authorName ?? '').trim();
  const atSecond = parseSeconds(input?.atSecond);

  if (!text) return { error: 'text is required' };
  if (text.length > MAX_COMMENT_LENGTH) return { error: `text is longer than ${MAX_COMMENT_LENGTH} characters` };
  if (!authorName) return { error: 'authorName is required' };
  if (authorName.length > MAX_AUTHOR_LENGTH) return { error: `authorName is longer than ${MAX_AUTHOR_LENGTH} characters` };
  if (atSecond === undefined) return { error: 'atSecond must be a non-negative number' };
  if (durationSeconds && atSecond > durationSeconds) return { error: `atSecond is past the end of the video (${durationSeconds}s)` };

  return { value: { text, authorName, atSecond } };
};

/* -------------------------------------------------------------------------- */
/* App                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * GET /api/webinar-replay/current   (public, token optional)
 *
 * The replay the app should show a badge for right now, plus its approved
 * comments in playback order. `webinar` is null when nothing is enabled or the
 * schedule window is closed — the app hides the badge in that case.
 */
const getCurrentReplay = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const now = new Date();
  try {
    const organizationId = await resolveOrganizationId(req);
    const replay = organizationId
      ? await WebinarReplay.findOne({ organizationId, isEnabled: true }).lean()
      : null;

    if (!replay || !isVisibleNow(replay, now)) {
      return res.json({ success: true, data: { webinar: null, comments: [], serverTime: now } });
    }

    const comments = await WebinarReplayComment.find({ webinarId: replay._id, status: 'approved' })
      .sort({ atSecond: 1, createdAt: 1 })
      .limit(MAX_COMMENTS_RETURNED)
      .lean();

    return res.json({
      success: true,
      data: {
        webinar: serializeReplay(replay),
        comments: comments.map(serializeComment),
        startAtSecond: startPositionSeconds(replay, now),
        serverTime: now,
      },
    });
  } catch (err) {
    logger.error('getCurrentReplay error:', err);
    // Fail soft: no badge is better than a broken home screen
    return res.json({ success: true, data: { webinar: null, comments: [], serverTime: now } });
  }
};

/**
 * POST /api/webinar-replay/:id/comments   (logged-in user)
 * Body: { text, atSecond }
 *
 * Saved as `pending`. Other viewers see it only after an admin approves it;
 * the app shows it to the poster immediately from the response.
 */
const postViewerComment = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');

    const organizationId = await resolveOrganizationId(req);
    const replay = await WebinarReplay.findOne({ _id: id, organizationId }).lean();
    if (!replay || !isVisibleNow(replay)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');
    if (!replay.allowViewerComments) return fail(res, 403, 'COMMENTS_DISABLED', 'Comments are turned off for this webinar');

    const text = String(req.body.text ?? '').trim();
    if (!text) return fail(res, 400, 'TEXT_REQUIRED', 'text is required');
    if (text.length > MAX_COMMENT_LENGTH) {
      return fail(res, 400, 'TEXT_TOO_LONG', `Comments can be at most ${MAX_COMMENT_LENGTH} characters`);
    }

    let atSecond = parseSeconds(req.body.atSecond);
    if (atSecond === undefined) return fail(res, 400, 'INVALID_AT_SECOND', 'atSecond must be a non-negative number');
    if (replay.durationSeconds) atSecond = Math.min(atSecond, replay.durationSeconds);

    const recent = await WebinarReplayComment.findOne({
      userId: req.user.userId,
      createdAt: { $gt: new Date(Date.now() - VIEWER_COMMENT_COOLDOWN_MS) },
    })
      .select('_id')
      .lean();
    if (recent) return fail(res, 429, 'TOO_FAST', 'Please wait a few seconds before commenting again');

    const user = await User.findById(req.user.userId).select('name').lean();
    const authorName = String(user?.name || '').trim().slice(0, MAX_AUTHOR_LENGTH) || 'Viewer';

    const comment = await WebinarReplayComment.create({
      organizationId,
      webinarId: replay._id,
      atSecond,
      authorName,
      text,
      source: 'viewer',
      status: 'pending',
      userId: req.user.userId,
    });

    return res.status(201).json({ success: true, data: { ...serializeComment(comment), status: comment.status } });
  } catch (err) {
    logger.error('postViewerComment error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/* -------------------------------------------------------------------------- */
/* Admin                                                                      */
/* -------------------------------------------------------------------------- */

// GET /api/webinar-replay/admin
const listReplays = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const replays = await WebinarReplay.find({ organizationId }).sort({ createdAt: -1 }).lean();

    const counts = await WebinarReplayComment.aggregate([
      { $match: { webinarId: { $in: replays.map((r) => r._id) } } },
      { $group: { _id: { webinarId: '$webinarId', status: '$status' }, n: { $sum: 1 } } },
    ]);
    const countsFor = (id) => {
      const out = { approved: 0, pending: 0, rejected: 0 };
      for (const c of counts) if (String(c._id.webinarId) === String(id)) out[c._id.status] = c.n;
      return out;
    };

    return res.json({
      success: true,
      data: replays.map((r) => ({ ...serializeAdminReplay(r), commentCounts: countsFor(r._id) })),
    });
  } catch (err) {
    logger.error('listReplays error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// POST /api/webinar-replay/admin
const createReplay = async (req, res) => {
  try {
    const organizationId = await resolveOrganizationId(req);
    const replay = new WebinarReplay({ organizationId, createdBy: req.user?.userId || null });

    const error = applyReplayFields(replay, req.body || {});
    if (error) return fail(res, 400, 'VALIDATION_ERROR', error);
    if (!replay.anchorAt) replay.anchorAt = new Date();

    await replay.save();
    if (replay.isEnabled) await disableOthers(organizationId, replay._id);

    return res.status(201).json({ success: true, data: serializeAdminReplay(replay) });
  } catch (err) {
    logger.error('createReplay error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// PUT /api/webinar-replay/admin/:id
const updateReplay = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');
    const organizationId = await resolveOrganizationId(req);
    const replay = await WebinarReplay.findOne({ _id: req.params.id, organizationId });
    if (!replay) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');

    const error = applyReplayFields(replay, req.body || {});
    if (error) return fail(res, 400, 'VALIDATION_ERROR', error);

    await replay.save();
    if (replay.isEnabled) await disableOthers(organizationId, replay._id);

    return res.json({ success: true, data: serializeAdminReplay(replay) });
  } catch (err) {
    logger.error('updateReplay error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// DELETE /api/webinar-replay/admin/:id   (also deletes its comments)
const deleteReplay = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');
    const organizationId = await resolveOrganizationId(req);
    const deleted = await WebinarReplay.findOneAndDelete({ _id: req.params.id, organizationId });
    if (!deleted) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');

    await WebinarReplayComment.deleteMany({ webinarId: deleted._id });
    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteReplay error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// GET /api/webinar-replay/admin/:id/comments?status=pending
const listComments = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');
    const organizationId = await resolveOrganizationId(req);
    const replay = await WebinarReplay.findOne({ _id: req.params.id, organizationId }).select('_id').lean();
    if (!replay) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');

    const filter = { webinarId: replay._id };
    const status = String(req.query.status || '').trim();
    if (status) {
      if (!['pending', 'approved', 'rejected'].includes(status)) {
        return fail(res, 400, 'INVALID_STATUS', "status must be 'pending', 'approved' or 'rejected'");
      }
      filter.status = status;
    }

    const comments = await WebinarReplayComment.find(filter).sort({ atSecond: 1, createdAt: 1 }).lean();
    return res.json({ success: true, data: comments.map(serializeAdminComment) });
  } catch (err) {
    logger.error('listComments error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

/**
 * POST /api/webinar-replay/admin/:id/comments
 * Body: { atSecond, authorName, text }  or  { comments: [ {…}, … ] }
 *
 * Imports chat from the original recorded session. These are stored as
 * `original_session` and approved. All-or-nothing: if any row is invalid,
 * nothing is saved and every bad row is reported by index.
 */
const importSessionComments = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');
    const organizationId = await resolveOrganizationId(req);
    const replay = await WebinarReplay.findOne({ _id: req.params.id, organizationId }).lean();
    if (!replay) return fail(res, 404, 'NOT_FOUND', 'Webinar not found');

    const rows = Array.isArray(req.body?.comments) ? req.body.comments : [req.body];
    if (!rows.length) return fail(res, 400, 'NO_COMMENTS', 'No comments to import');
    if (rows.length > MAX_IMPORT_BATCH) {
      return fail(res, 400, 'TOO_MANY', `At most ${MAX_IMPORT_BATCH} comments per request`);
    }

    const errors = [];
    const docs = [];
    rows.forEach((row, index) => {
      const { value, error } = parseCommentInput(row, replay.durationSeconds);
      if (error) errors.push({ index, error });
      else {
        docs.push({
          ...value,
          organizationId,
          webinarId: replay._id,
          source: 'original_session',
          status: 'approved',
        });
      }
    });
    if (errors.length) return fail(res, 400, 'VALIDATION_ERROR', 'Some comments are invalid', { errors });

    const created = await WebinarReplayComment.insertMany(docs);
    return res.status(201).json({ success: true, data: created.map(serializeAdminComment) });
  } catch (err) {
    logger.error('importSessionComments error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// PUT /api/webinar-replay/admin/comments/:commentId   Body: any of { status, atSecond, authorName, text }
const updateComment = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.commentId)) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    const organizationId = await resolveOrganizationId(req);
    const comment = await WebinarReplayComment.findOne({ _id: req.params.commentId, organizationId });
    if (!comment) return fail(res, 404, 'NOT_FOUND', 'Comment not found');

    const body = req.body || {};
    if (body.status !== undefined) {
      if (!['pending', 'approved', 'rejected'].includes(body.status)) {
        return fail(res, 400, 'INVALID_STATUS', "status must be 'pending', 'approved' or 'rejected'");
      }
      comment.status = body.status;
    }

    if (body.text !== undefined || body.authorName !== undefined || body.atSecond !== undefined) {
      const replay = await WebinarReplay.findById(comment.webinarId).select('durationSeconds').lean();
      const { value, error } = parseCommentInput(
        {
          text: body.text ?? comment.text,
          authorName: body.authorName ?? comment.authorName,
          atSecond: body.atSecond ?? comment.atSecond,
        },
        replay?.durationSeconds
      );
      if (error) return fail(res, 400, 'VALIDATION_ERROR', error);
      Object.assign(comment, value);
    }

    await comment.save();
    return res.json({ success: true, data: serializeAdminComment(comment) });
  } catch (err) {
    logger.error('updateComment error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

// DELETE /api/webinar-replay/admin/comments/:commentId
const deleteComment = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.commentId)) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    const organizationId = await resolveOrganizationId(req);
    const deleted = await WebinarReplayComment.findOneAndDelete({ _id: req.params.commentId, organizationId });
    if (!deleted) return fail(res, 404, 'NOT_FOUND', 'Comment not found');
    return res.json({ success: true });
  } catch (err) {
    logger.error('deleteComment error:', err);
    return fail(res, 500, 'SERVER_ERROR', 'Internal server error');
  }
};

module.exports = {
  getCurrentReplay,
  postViewerComment,
  listReplays,
  createReplay,
  updateReplay,
  deleteReplay,
  listComments,
  importSessionComments,
  updateComment,
  deleteComment,
  // exported for tests
  startPositionSeconds,
  isVisibleNow,
};
