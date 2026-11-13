/**
 * Resolves the active Razorpay credentials from RAZORPAY_MODE.
 *
 * Both key pairs live in .env at once; MODE picks one. Flipping test <-> live
 * is a one-word change plus a restart — no code edit, and no app release, since
 * the app reads keyId from GET /api/payments/config.
 *
 * Safety rules baked in here, because the failure mode is charging real cards:
 *   - an unrecognised MODE falls back to TEST, never live
 *   - the key prefix must match the mode (rzp_live_ keys cannot load in test)
 *   - the secret is never returned by anything the client can reach
 */
const logger = require('../utils/logger');

const RAW_MODE = String(process.env.RAZORPAY_MODE || 'test').trim().toLowerCase();
const MODE = RAW_MODE === 'live' ? 'live' : 'test';

if (RAW_MODE !== MODE) {
  // e.g. "Live", "prod", "" — anything we don't recognise lands on test on purpose
  logger.error(
    `[razorpay] RAZORPAY_MODE="${process.env.RAZORPAY_MODE}" is not valid (expected "test" or "live"). ` +
    'Falling back to TEST mode so nothing charges a real card.'
  );
}

const PREFIX = MODE === 'live' ? 'rzp_live_' : 'rzp_test_';

const CREDS = {
  mode: MODE,
  keyId: String(process.env[`RAZORPAY_${MODE.toUpperCase()}_KEY_ID`] || '').trim(),
  keySecret: String(process.env[`RAZORPAY_${MODE.toUpperCase()}_KEY_SECRET`] || '').trim(),
  webhookSecret: String(process.env[`RAZORPAY_${MODE.toUpperCase()}_WEBHOOK_SECRET`] || '').trim(),
  currency: String(process.env.RAZORPAY_CURRENCY || 'INR').trim().toUpperCase(),
};

const ENABLED = String(process.env.RAZORPAY_ENABLED || 'false').toLowerCase() === 'true';

// Catches the pair of mistakes that actually happen: pasting a live key into the
// test slot (charges real money during testing) and the reverse (every live
// payment fails). Cheap to check once at boot, expensive to discover later.
const prefixMismatch = Boolean(CREDS.keyId) && !CREDS.keyId.startsWith(PREFIX);

const isConfigured = () => ENABLED && Boolean(CREDS.keyId && CREDS.keySecret) && !prefixMismatch;

/** Masked for logs — never print keySecret anywhere. */
const safeKeyId = () => (CREDS.keyId ? `${CREDS.keyId.slice(0, 12)}…` : '(empty)');

function describeStatus() {
  if (!ENABLED) return 'disabled (RAZORPAY_ENABLED=false)';
  if (prefixMismatch) return `MISCONFIGURED — mode=${MODE} expects a ${PREFIX}… key but got ${safeKeyId()}`;
  if (!CREDS.keyId || !CREDS.keySecret) return `MISCONFIGURED — RAZORPAY_${MODE.toUpperCase()}_KEY_ID/SECRET is empty`;
  return `ready  mode=${MODE}  keyId=${safeKeyId()}  currency=${CREDS.currency}`;
}

/** Call once on boot so the active mode is unmistakable in the logs. */
function logStartupStatus() {
  const line = `[razorpay] ${describeStatus()}`;
  if (!isConfigured() && ENABLED) logger.error(line);
  else console.log(line);
}

module.exports = { ...CREDS, enabled: ENABLED, isConfigured, safeKeyId, describeStatus, logStartupStatus };
