const { Schema, model, Types } = require('mongoose');

/**
 * A full-screen / modal popup shown when the app opens.
 *
 * Distinct from CtoBanner, which renders inside the dashboard feed as a
 * carousel or an inline card. A popup interrupts, so at most one is ever
 * returned per app open: the highest `priority` among those the user is
 * eligible for.
 *
 * The button's target is a single string, the same format the banners already
 * use (see docs/BANNER_INTERNAL_LINKS.md): an in-app route such as
 * `premium://home` or `tools://gst`, or a plain https:// link for a
 * third-party site. The app already knows how to route both, so nothing new
 * is needed on its side to support the two cases.
 */
const popupBannerSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, ref: 'Organization', required: true, index: true },

    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    imageUrl: { type: String, default: '', trim: true },

    // Both or neither: a button with no target, or a target with no label, is
    // enforced in the controller rather than left to render as a dead control.
    buttonLabel: { type: String, default: '', trim: true },
    buttonLink: { type: String, default: '', trim: true },

    //   every_open     shown every single time the app opens
    //   once_per_day   at most once per calendar day, per user
    //   once_per_user  shown once and never again
    frequency: {
      type: String,
      enum: ['every_open', 'once_per_day', 'once_per_user'],
      default: 'once_per_day',
    },

    //   all      everyone
    //   free     only users without active premium
    //   premium  only users with active premium
    audience: { type: String, enum: ['all', 'free', 'premium'], default: 'all' },

    // Highest wins when several are eligible at once.
    priority: { type: Number, default: 0 },

    // Optional schedule. Null means unbounded on that side.
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },

    isActive: { type: Boolean, default: false },
    createdBy: { type: Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// The app-open query: active popups for one org, best first.
popupBannerSchema.index({ organizationId: 1, isActive: 1, priority: -1 });

module.exports = model('PopupBanner', popupBannerSchema);
