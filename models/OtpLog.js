const { Schema, model, Types } = require('mongoose');

/**
 * Append-only record of every OTP event: sends, verify attempts, and refusals.
 *
 * AppOtp holds the one live OTP per phone and is overwritten on each send.
 * This collection is the history behind it, and answers "who is hammering the
 * OTP endpoint, from where, and how often". It is also what the rate limiter
 * counts, so the limits survive a restart and hold across pm2 instances
 * instead of being per-process.
 *
 * Nothing in here is ever updated. One row per event, forever (well, 90 days).
 */
const otpLogSchema = new Schema(
  {
    phone: { type: String, required: true, index: true },
    role: { type: String, default: 'USER' },

    //   sent                an SMS actually went to MSG91
    //   send_failed         MSG91 refused or errored
    //   verify_ok           correct OTP
    //   verify_failed       wrong, expired, or none pending
    //   blocked_rate_limit  refused before any SMS was sent
    event: {
      type: String,
      required: true,
      enum: ['sent', 'send_failed', 'verify_ok', 'verify_failed', 'blocked_rate_limit'],
      index: true,
    },

    // Where it came from. `ip` is the socket address, which cannot be forged by
    // the caller; `forwardedFor` is the X-Forwarded-For header kept verbatim
    // for forensics only, since anyone can send any value in it.
    ip: { type: String, default: '', index: true },
    forwardedFor: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    deviceId: { type: String, default: '' },
    appVersion: { type: String, default: '' },

    // SHA-256, never the code itself: a log that stores live OTPs in plain text
    // is a worse hole than the one it was added to close.
    otpHash: { type: String, default: '' },
    // Which guess this was against the current OTP (verify events only)
    attemptNumber: { type: Number, default: null },
    failureReason: { type: String, default: '' },
    // Which limit refused it, for blocked_rate_limit
    limitHit: { type: String, default: '' },

    // Tells a real login apart from someone probing which numbers are registered
    userExisted: { type: Boolean, default: null },
    userId: { type: Types.ObjectId, ref: 'User', default: null },

    msg91Status: { type: String, default: '' },
    msg91RequestId: { type: String, default: '' },

    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

// The rate limiter's query: recent events for one phone, or one IP.
otpLogSchema.index({ phone: 1, event: 1, createdAt: -1 });
otpLogSchema.index({ ip: 1, event: 1, createdAt: -1 });

// Mongo deletes these itself after 90 days. Without it the collection grows
// without bound, and it is written on every single auth request.
otpLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

module.exports = model('OtpLog', otpLogSchema);
