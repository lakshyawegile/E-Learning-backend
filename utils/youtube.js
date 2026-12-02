/**
 * YouTube link handling for the webinar replay.
 *
 * An admin pastes whatever the browser or the share sheet gave them, so every
 * shape YouTube hands out has to be accepted: a desktop watch URL, a youtu.be
 * share link, an embed/iframe src, a Short, or the /live/ URL a finished
 * stream keeps. Only the 11-character id matters; everything else in the URL
 * (playlist, timestamp, si= tracking) is dropped on purpose.
 */

// YouTube ids are exactly 11 chars of [A-Za-z0-9_-].
const ID = /^[A-Za-z0-9_-]{11}$/;

const parseYouTubeId = (raw) => {
  const value = String(raw || '').trim();
  if (!value) return null;

  // A bare id pasted on its own
  if (ID.test(value)) return value;

  let url;
  try {
    url = new URL(value.includes('://') ? value : `https://${value}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\.|^m\./, '').toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);

  if (host === 'youtu.be') {
    return ID.test(parts[0] || '') ? parts[0] : null;
  }

  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;

  // /watch?v=ID
  const v = url.searchParams.get('v');
  if (v && ID.test(v)) return v;

  // /embed/ID, /shorts/ID, /live/ID, /v/ID
  if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && ID.test(parts[1] || '')) {
    return parts[1];
  }

  return null;
};

const isYouTubeUrl = (raw) => parseYouTubeId(raw) !== null;

/** The one URL shape stored, so two links to the same video compare equal. */
const canonicalWatchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

/** Used by the app when it embeds rather than using a native player. */
const embedUrl = (id) => `https://www.youtube.com/embed/${id}?playsinline=1&rel=0`;

/**
 * Always available without an API key. hqdefault exists for every video,
 * unlike maxresdefault which 404s on older or low-resolution uploads.
 */
const thumbnailUrl = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

module.exports = { parseYouTubeId, isYouTubeUrl, canonicalWatchUrl, embedUrl, thumbnailUrl };
