const { Schema, model, Types } = require('mongoose');

/**
 * Someone allowed to redeem this coupon.
 *
 * Keyed by PHONE, not userId, and that is the whole point: our staff add
 * customers who paid for hand-holding offline and have not downloaded the app
 * yet, so no User document exists to point at. The phone is also what OTP
 * login verifies, which is what makes a leaked code useless to anyone else.
 *
 * `userId` is backfilled on redemption, once we know who the number belongs to.
 */
const couponMemberSchema = new Schema(
  {
    // Always normalised to the last 10 digits — see utils/phone.js
    mobile: { type: String, required: true, trim: true },
    name: { type: String, default: '', trim: true },
    // Free text for staff: "Paid Rs.15,000 cash, 24 Nov, Delhi batch"
    note: { type: String, default: '', trim: true },

    userId: { type: Types.ObjectId, ref: 'User', default: null },

    // This grants premium worth real money. Without an audit trail an employee
    // could quietly add friends and nobody would ever know.
    addedBy: { type: Types.ObjectId, ref: 'User', default: null },
    addedAt: { type: Date, default: Date.now },

    // null = added but has not activated yet. Doubles as the follow-up list
    // for sales: "paid offline, never switched it on".
    redeemedAt: { type: Date, default: null },
  },
  { _id: false }
);

const couponSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, ref: 'Organization', required: true },
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },

    // Shown to the customer in the activation modal
    title: { type: String, default: '', trim: true },

    type: { type: String, enum: ['PERCENTAGE', 'FLAT'], required: true },
    value: { type: Number, required: true, min: 0 },

    // What this unlocks. 'course' keeps using courseId below.
    appliesTo: { type: String, enum: ['premium', 'one_on_one', 'course'], default: 'premium' },

    // How long access lasts AFTER redeeming. 0 falls back to the PAYMENT_*_ACCESS_DAYS
    // env default. Not to be confused with expiryAt, which is the deadline to redeem.
    accessDurationDays: { type: Number, default: 0, min: 0 },

    courseId: { type: Types.ObjectId, ref: 'Course', default: null },
    assignedTo: { type: Types.ObjectId, ref: 'User', default: null },
    isStackable: { type: Boolean, default: false }, // whether this coupon can combine with others

    /**
     * true  -> only numbers in allowedMembers may redeem (the hand-holding case)
     * false -> anyone with the code may redeem, capped by usageLimit
     *
     * Defaults to false so every coupon that existed before this field was
     * added keeps behaving exactly as it did.
     */
    membersOnly: { type: Boolean, default: false },
    allowedMembers: { type: [couponMemberSchema], default: [] },

    usageLimit: { type: Number, required: true, min: 0 }, // 0 = unlimited
    usedCount: { type: Number, default: 0, min: 0 },

    // Deadline to REDEEM the code (not when access ends)
    expiryAt: { type: Date, default: null },
    isActive: { type: Boolean, default: true },

    // Every refusal, for spotting a batch where half the numbers are wrong
    deniedCount: { type: Number, default: 0, min: 0 },
    lastDeniedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Drives GET /coupons/available — "is this caller's number on any active list?"
couponSchema.index({ 'allowedMembers.mobile': 1, isActive: 1 });

module.exports = model('Coupon', couponSchema);
