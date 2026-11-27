const { Schema, model, Types } = require('mongoose');

/**
 * One chat message replayed over a WebinarReplay at `atSecond` into the video.
 *
 * Every comment is real:
 *   original_session  imported from the chat/Q&A of the session that was recorded
 *   viewer            posted by an app user while watching the replay; starts
 *                     `pending` and appears for others only once an admin approves it
 *
 * The app labels each message by its source, so viewers can tell replayed
 * session chat from comments left by other viewers.
 */
const webinarReplayCommentSchema = new Schema(
  {
    organizationId: { type: Types.ObjectId, ref: 'Organization', required: true, index: true },
    webinarId: { type: Types.ObjectId, ref: 'WebinarReplay', required: true },

    atSecond: { type: Number, required: true, min: 0 },
    authorName: { type: String, required: true, trim: true, maxlength: 60 },
    text: { type: String, required: true, trim: true, maxlength: 500 },

    source: { type: String, enum: ['original_session', 'viewer'], required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },

    userId: { type: Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// The app read: approved comments for one replay, in playback order
webinarReplayCommentSchema.index({ webinarId: 1, status: 1, atSecond: 1 });
// Per-user rate limit on viewer comments
webinarReplayCommentSchema.index({ userId: 1, createdAt: -1 });

module.exports = model('WebinarReplayComment', webinarReplayCommentSchema);
