const crypto = require('crypto');
const OtpLog = require('../models/OtpLog');
const logger = require('../utils/logger');

/**
 * Rate limiting and audit logging for the OTP endpoints.
 *
 * The counters are queries against OtpLog rather than an in-memory Map. That
 * costs one indexed query per send, and buys three things the in-process
 * limiter cannot give: the limits survive a restart, they hold across pm2
 * instances, and the same rows are the audit trail.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Every limit in one place, each overridable from .env without a deploy.
const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const LIMITS = {
  // A real user requesting a resend twice is normal. Six is not.
  PHONE_PER_10_MIN: num('OTP_LIMIT_PHONE_10MIN', 3),
  PHONE_PER_DAY: num('OTP_LIMIT_PHONE_DAY', 10),
  // The one that catches the attack actually being seen: the caller rotates
  // phone numbers, so per-phone limits never trip, but the source does not move.
  IP_PER_HOUR: num('OTP_LIMIT_IP_HOUR', 10),
  // Wrong guesses against one code before it is thrown away.
  VERIFY_ATTEMPTS: num('OTP_MAX_VERIFY_ATTEMPTS', 5),
  // Bill protection. If the whole system crosses this in an hour, something is
  // wrong and it is cheaper to stop sending than to keep paying MSG91.
  GLOBAL_PER_HOUR: num('OTP_LIMIT_GLOBAL_HOUR', 300),
};

const OTP_TTL_MS = num('OTP_TTL_MINUTES', 10) * MINUTE;

/** Never store or log a live OTP in plain text. */
const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

/**
 * The caller's address. `req.ip` is the socket address unless `trust proxy` is
 * set, which it deliberately is not: with no reverse proxy in front of this
 * API, trusting X-Forwarded-For would let anyone spoof their way past the
 * per-IP limit by sending a header. The header is still logged, unparsed, as
 * evidence.
 */
const requestOrigin = (req) => ({
  ip: req.ip || req.socket?.remoteAddress || '',
  forwardedFor: String(req.headers['x-forwarded-for'] || '').slice(0, 200),
  userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  appVersion: String(req.headers['x-app-version'] || '').slice(0, 40),
  deviceId: String(req.body?.device_id || '').slice(0, 120),
});

/**
 * Writes one audit row. Never throws and never awaited on the request path:
 * logging must not be able to break login.
 */
const record = (fields) => {
  OtpLog.create({ ...fields, createdAt: new Date() }).catch((err) =>
    logger.error('OtpLog write failed', { event: fields.event, message: err.message })
  );
};

const countSince = (filter, sinceMs) =>
  OtpLog.countDocuments({ ...filter, event: 'sent', createdAt: { $gte: new Date(Date.now() - sinceMs) } });

/**
 * Decides whether an OTP may be sent. Returns null to allow, or
 * { limit, message, retryAfterSeconds } to refuse.
 *
 * Checked cheapest and most specific first. A refusal is logged by the caller
 * so that being blocked is itself visible in the audit trail.
 */
const checkSendAllowed = async (phone, ip) => {
  const [phone10, phoneDay, ipHour, globalHour] = await Promise.all([
    countSince({ phone }, 10 * MINUTE),
    countSince({ phone }, DAY),
    ip ? countSince({ ip }, HOUR) : Promise.resolve(0),
    countSince({}, HOUR),
  ]);

  if (phone10 >= LIMITS.PHONE_PER_10_MIN) {
    return {
      limit: 'phone_10min',
      message: 'Too many OTP requests. Please wait a few minutes and try again.',
      retryAfterSeconds: 600,
    };
  }
  if (phoneDay >= LIMITS.PHONE_PER_DAY) {
    return {
      limit: 'phone_day',
      message: 'Daily OTP limit reached for this number. Please try again tomorrow.',
      retryAfterSeconds: 3600,
    };
  }
  if (ipHour >= LIMITS.IP_PER_HOUR) {
    return {
      limit: 'ip_hour',
      message: 'Too many OTP requests from this network. Please try again later.',
      retryAfterSeconds: 3600,
    };
  }
  if (globalHour >= LIMITS.GLOBAL_PER_HOUR) {
    // Deliberately loud: this one means the system as a whole is being abused.
    logger.error('OTP global hourly ceiling hit — sending suspended', {
      sentThisHour: globalHour,
      ceiling: LIMITS.GLOBAL_PER_HOUR,
    });
    return {
      limit: 'global_hour',
      message: 'OTP service is temporarily busy. Please try again shortly.',
      retryAfterSeconds: 900,
    };
  }
  return null;
};

module.exports = { LIMITS, OTP_TTL_MS, hashOtp, requestOrigin, record, checkSendAllowed };
