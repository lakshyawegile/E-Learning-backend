const { Schema, model, Types } = require('mongoose');

/**
 * A recorded webinar the app replays on loop behind a floating badge, with the
 * chat from the original session (and approved viewer comments) replayed at
 * the moments they happened. See docs/WEBINAR_REPLAY.md.
 *
 * At most one replay per organization is enabled at a time; enabling one
 * disables the rest, so the app only ever has a single badge to show.
 */
const webinarReplaySchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, ref: 'Organization', required: true, index: true },

    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    // Shown on the badge, after the app's LIVE pill
    badgeText: { type: String, default: 'We are live', trim: true },
    // When the original session took place, so the app can label replayed chat
    // honestly ("From the live session on 12 Nov").
    recordedAt: { type: Date, default: null },

    //   upload   videoUrl is a file we host (S3); checksum/fileSizeBytes apply
    //   youtube  videoUrl is a canonical watch URL and youtubeVideoId is set
    // Defaults to 'upload' so replays created before YouTube support keep
    // behaving exactly as they did.
    videoSource: { type: String, enum: ['upload', 'youtube'], default: 'upload' },
    videoUrl: { type: String, required: true, trim: true },
    // The 11-character id, parsed from whatever link the admin pasted. Empty
    // for uploads. Stored so the app never has to parse a URL itself.
    youtubeVideoId: { type: String, default: '', trim: true },
    thumbnailUrl: { type: String, default: '', trim: true },
    checksum: { type: String, default: '', trim: true },
    fileSizeBytes: { type: Number, default: null },
    // Needed for `synced` playback and to validate comment timestamps
    durationSeconds: { type: Number, default: null },

    //   loop    every viewer starts at 0 and the video loops
    //   synced  everyone sees the same moment: position = (now - anchorAt) mod duration
    playbackMode: { type: String, enum: ['loop', 'synced'], default: 'loop' },
    // Reference point for `synced` mode. Defaults to when the replay was created.
    anchorAt: { type: Date, default: null },

    // Optional visibility window for the badge. Null means unbounded on that side.
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },

    // Call-to-action button shown in the player once playback passes ctaAtSecond
    ctaLabel: { type: String, default: '', trim: true },
    ctaUrl: { type: String, default: '', trim: true },
    ctaAtSecond: { type: Number, default: 0, min: 0 },

    allowViewerComments: { type: Boolean, default: true },
    isEnabled: { type: Boolean, default: false },
    createdBy: { type: Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

webinarReplaySchema.index({ organizationId: 1, isEnabled: 1 });

module.exports = model('WebinarReplay', webinarReplaySchema);
