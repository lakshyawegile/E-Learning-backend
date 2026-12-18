const { Schema, model, Types } = require('mongoose');

/**
 * Which popups a user has already been shown.
 *
 * Only written for popups whose frequency needs it; an `every_open` popup
 * records nothing, so the common case costs no extra write.
 */
const popupBannerViewSchema = new Schema(
  {
    userId: { type: Types.ObjectId, ref: 'User', required: true },
    popupId: { type: Types.ObjectId, ref: 'PopupBanner', required: true },

    seenCount: { type: Number, default: 0 },
    lastSeenAt: { type: Date, default: null },
    // Set when the user explicitly closes it, as opposed to merely seeing it.
    dismissedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One row per user per popup; the upsert on view keys on exactly this.
popupBannerViewSchema.index({ userId: 1, popupId: 1 }, { unique: true });

module.exports = model('PopupBannerView', popupBannerViewSchema);
