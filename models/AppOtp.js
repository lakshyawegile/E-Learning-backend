const { Schema, model } = require('mongoose');

/**
 * The one OTP currently outstanding for a phone+role. Overwritten on each
 * send; deleted on success, on expiry, and after too many wrong guesses.
 * The history of sends and attempts lives in OtpLog.
 */
const appOtpSchema = new Schema({
  phone: { type: String, required: true },
  otp: { type: String, required: true },
  role: { type: String, required: true },

  // Wrong guesses against THIS code. Reset to 0 on every new send.
  attempts: { type: Number, default: 0 },

  // Previously there was no expiry at all: an OTP stayed valid until someone
  // used it, so a code sent months ago still logged you in today.
  expiresAt: { type: Date, required: true },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

// Verify looks up by both, and the upsert on send now keys on both, so one
// phone can hold a USER and an ORG_ADMIN code at the same time without them
// overwriting each other.
// Deliberately NOT unique: the old code keyed its upsert on phone alone, so
// the live collection may already hold rows that would fail a unique build,
// and a failed index build on startup is a worse outcome than a stray row.
appOtpSchema.index({ phone: 1, role: 1 });

// Expired codes are rejected in the controller; this is the cleanup, run by
// Mongo a minute or so after expiry.
appOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = model('AppOtp', appOtpSchema);
