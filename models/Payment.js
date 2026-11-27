const { Schema, model, Types } = require('mongoose');

/**
 * One row per checkout attempt, created before the user ever sees the Razorpay
 * sheet. It is the record the reconciliation cron works from, so a payment is
 * never lost just because the app died before it could call /verify.
 *
 * `mode` is stored per row on purpose: test and live payments share this
 * collection, and reporting that mixes them is worse than useless.
 */
const paymentSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', required: true, index: true },
    organizationId: { type: Types.ObjectId, ref: 'Organization', default: null },

    productType: { type: String, enum: ['course', 'premium', 'one_on_one'], required: true },
    // null for products that are not a specific document (platform-wide premium)
    productId: { type: Types.ObjectId, default: null },
    productTitle: { type: String, default: '' },

    // Razorpay identifiers. orderId is unique so a retry cannot create a twin.
    razorpayOrderId: { type: String, default: '', trim: true, index: true },
    razorpayPaymentId: { type: String, default: '', trim: true },
    razorpaySignature: { type: String, default: '', trim: true },

    // Every amount here is in PAISE (integer). Rupees never touch this model.
    baseAmount: { type: Number, required: true, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    mode: { type: String, enum: ['test', 'live'], required: true },

    couponCode: { type: String, default: '', trim: true, uppercase: true },
    couponId: { type: Types.ObjectId, ref: 'Coupon', default: null },

    //   CREATED   order made, user has not finished paying
    //   PAID      signature verified (or Razorpay confirmed on reconcile)
    //   FAILED    Razorpay reported a failed attempt
    //   CANCELLED user closed the sheet
    //   REFUNDED  refunded later from the dashboard
    status: {
      type: String,
      enum: ['CREATED', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED'],
      default: 'CREATED',
      index: true,
    },
    // How we learned it was paid — useful when debugging a disputed payment
    confirmedVia: { type: String, enum: ['', 'verify', 'reconcile', 'webhook', 'coupon'], default: '' },

    paidAt: { type: Date, default: null },
    failureCode: { type: String, default: '' },
    failureDescription: { type: String, default: '' },

    // Set when a coupon dictates the term (e.g. a 3-month hand-holding code);
    // 0 falls back to the PAYMENT_*_ACCESS_DAYS env default.
    accessDurationDays: { type: Number, default: 0, min: 0 },

    // Access actually handed out, so a double-confirm cannot double-grant
    accessGranted: { type: Boolean, default: false },
    accessStartsAt: { type: Date, default: null },
    accessEndsAt: { type: Date, default: null },
    grantRef: { type: Types.ObjectId, default: null },

    // Reconciliation bookkeeping
    lastCheckedAt: { type: Date, default: null },
    checkAttempts: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Unique, but only once an order id exists — sparse keeps pre-order rows legal.
paymentSchema.index({ razorpayOrderId: 1 }, { unique: true, sparse: true });
// Drives the reconciliation sweep
paymentSchema.index({ status: 1, createdAt: 1 });

module.exports = model('Payment', paymentSchema);
