const { Schema, model, Types } = require('mongoose');

/**
 * Every piece of admin-managed media the app caches locally: the hero video,
 * testimonial videos, success-story images, and whatever sections come later.
 *
 * `section` is a plain string on purpose. Adding a new section to the app is a
 * new string value here plus a panel in the dashboard — no schema change, no
 * migration. Same reason `type` is per-item: success stories are images today
 * and can hold video tomorrow without touching this file.
 */
const appMediaItemSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, ref: 'Organization', required: true, index: true },

    //   hero            single 16:9 video at the top of the home screen
    //   testimonials    9:16 client videos, hidden entirely when empty
    //   success_stories gallery, images for now
    section: { type: String, required: true, trim: true, lowercase: true, index: true },
    type: { type: String, enum: ['video', 'image'], required: true },

    url: { type: String, required: true, trim: true },
    thumbnailUrl: { type: String, default: '', trim: true },
    // Informational for the app's layout; the admin picks it per section
    aspectRatio: { type: String, default: '16:9', trim: true },

    title: { type: String, default: '', trim: true },
    caption: { type: String, default: '', trim: true },

    durationSeconds: { type: Number, default: null },
    fileSizeBytes: { type: Number, default: null },
    // sha256 of the uploaded bytes. The app compares this to decide whether its
    // cached copy is stale, so it must change whenever the file changes.
    checksum: { type: String, default: '', trim: true },

    //   ready       usable by the app
    //   processing  uploaded, compression pending (Phase 2)
    // Items are served either way; processing only tells the admin UI to show
    // a badge, so a slow compress never hides content from users.
    status: { type: String, enum: ['ready', 'processing'], default: 'ready' },

    order: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// Drives both the manifest read and the admin list
appMediaItemSchema.index({ organizationId: 1, section: 1, isActive: 1, order: 1 });
// The manifest's ETag is derived from the newest updatedAt across active items
appMediaItemSchema.index({ organizationId: 1, isActive: 1, updatedAt: -1 });

module.exports = model('AppMediaItem', appMediaItemSchema);
