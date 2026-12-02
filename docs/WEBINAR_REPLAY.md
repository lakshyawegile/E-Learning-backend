# Webinar Replay — Frontend Guide

A floating badge in the app that opens a recorded webinar playing on loop, with
the chat from the original session replayed at the moments it happened, plus
comments from viewers watching the replay.

- **Part A** is for the Flutter app.
- **Part B** is for the admin dashboard (React).

Base URL: `http://52.35.230.229:3006/api`

---

## UI rules: read these first

The badge and player show a red **LIVE** label. Do not show a viewer count, and
do not generate or invent comments: every comment the backend returns was
written by a real person, either in the original session or by a viewer.

| Element | Wording / behaviour |
|---|---|
| Badge | Red pill with a pulsing dot and **"LIVE"**, followed by `webinar.badgeText` (e.g. "We are live") |
| Player | Red **"● LIVE"** pill in the top-left corner of the video |
| Player header | Title + "Recorded on {recordedAt}" when `recordedAt` is set |
| Session chat | Appears in sync with the video, tagged "From the live session" |
| Viewer comments | Tagged "Viewer" |
| CTA button | Slides in once playback passes `cta.atSecond` |

---

# Part A — Flutter app

## A1. Fetch the current replay

```
GET /webinar-replay/current
Authorization: Bearer <token>      (optional)
```

Call it on app open and when the home screen comes back to the foreground.
It is never cached (`Cache-Control: no-store`).

### Nothing to show

```json
{ "success": true, "data": { "webinar": null, "comments": [], "serverTime": "2026-11-28T10:00:00.000Z" } }
```

**Hide the badge.** This happens when no replay is enabled, the schedule window
is closed, or the server had an error (it fails soft so the home screen never breaks).

### A replay is available

```json
{
  "success": true,
  "data": {
    "webinar": {
      "id": "6b0a…",
      "title": "How to plan your first investment",
      "description": "",
      "badgeText": "We are live",
      "recordedAt": "2026-11-12T13:30:00.000Z",
      "video": {
        "source": "upload",
        "url": "https://s3.us-west-2.amazonaws.com/siiea-s3-bucket/app-webinar/uuid.mp4",
        "youtubeId": null,
        "embedUrl": null,
        "thumbnailUrl": "",
        "checksum": "ea88…",
        "fileSizeBytes": 18234411,
        "durationSeconds": 2710
      },
      "playback": { "mode": "loop", "anchorAt": null },
      "cta": { "label": "Book a free 1-on-1", "url": "https://…", "atSecond": 1800 },
      "allowViewerComments": true,
      "startsAt": null,
      "endsAt": null,
      "updatedAt": "2026-11-28T09:00:00.000Z"
    },
    "comments": [
      { "id": "…", "atSecond": 42,  "authorName": "Priya", "text": "Hello from Pune!", "source": "original_session" },
      { "id": "…", "atSecond": 318, "authorName": "Rahul", "text": "Is SIP better than lump sum?", "source": "viewer" }
    ],
    "startAtSecond": 0,
    "serverTime": "2026-11-28T10:00:00.000Z"
  }
}
```

- `comments` holds **approved comments only**, sorted by `atSecond`.
- `cta` is `null` when no call-to-action is configured.
- `video.checksum` works the same way as the App Content manifest: cache the
  file locally and re-download only when the checksum changes
  (see `APP_CONTENT_MEDIA.md`). It is empty for YouTube.

### video.source — branch on this before building the player

A replay is either a file we host or a YouTube video. **`video.source` is
always present**, including on replays created before YouTube was supported,
where it reads `upload`.

| | `"upload"` | `"youtube"` |
|---|---|---|
| `url` | direct `.mp4` on S3 | canonical `https://www.youtube.com/watch?v=ID` |
| `youtubeId` | `null` | the 11-char id, e.g. `dQw4w9WgXcQ` |
| `embedUrl` | `null` | ready-made `/embed/` URL |
| `checksum`, `fileSizeBytes` | set | `""` / `null` |
| Player | `video_player` / ExoPlayer | `youtube_player_flutter`, or a WebView on `embedUrl` |
| Caching | cache by checksum | **do not cache** — streaming is YouTube's job |

```dart
if (replay.video.source == 'youtube') {
  // youtubeId is already parsed; never parse the URL yourself
  controller = YoutubePlayerController(initialVideoId: replay.video.youtubeId!);
} else {
  controller = VideoPlayerController.networkUrl(Uri.parse(replay.video.url));
}
```

Two things that bite on the YouTube path:

- **`durationSeconds` is typed in by an admin**, not measured. It can be wrong
  or null. Treat it as a hint: use the player's own reported duration for
  anything that must be exact, and keep `startAtSecond` clamped to what the
  player actually reports.
- **`synced` mode drifts.** The server computes `startAtSecond` assuming
  playback begins immediately, but a YouTube embed buffers for a second or two
  first. Seek once on ready rather than trusting the initial position.

- `video.thumbnailUrl` is never empty for YouTube: if the admin did not upload
  one, the server fills in `https://i.ytimg.com/vi/<id>/hqdefault.jpg`.

## A2. The badge

- Show it only when `data.webinar != null`.
- Floating (bottom-right above the nav bar) or in the top app bar. Your choice;
  keep it on the home screen.
- Look: a red pill with a pulsing white dot and the word **LIVE**, then
  `webinar.badgeText` next to it (e.g. `● LIVE  We are live`). If
  `badgeText` is empty, show just `● LIVE`.
- Tap → open the player (A3).
- If `endsAt` is set, you may hide the badge locally once the device clock
  passes it, without re-fetching.

## A3. The player

Full-screen 16:9 video with a chat panel below (portrait) or overlaid on the
right (landscape).

**Starting position**

| `playback.mode` | Behaviour |
|---|---|
| `loop` | Start at `0`, loop forever. `startAtSecond` is always `0`. |
| `synced` | Seek to `data.startAtSecond`, then loop. Everyone opening it at the same moment sees the same point. |

`startAtSecond` is calculated on the server at request time. If the player opens
noticeably later than the fetch, add the elapsed time:
`start = (startAtSecond + secondsSinceFetch) % durationSeconds`.

**Header:** title, and "Recorded on 12 Nov 2026" when `recordedAt` is set.

## A4. Replaying the chat

Comments are shown when the video position reaches their `atSecond`.

```dart
// comments: sorted by atSecond (server already sorts)
int nextIndex = 0;
final visible = <Comment>[];

void onPositionChanged(Duration position) {
  final t = position.inMilliseconds / 1000.0;

  // Video looped or user scrubbed backwards → rebuild from scratch
  if (visible.isNotEmpty && t < visible.last.atSecond) {
    visible.clear();
    nextIndex = 0;
  }

  while (nextIndex < comments.length && comments[nextIndex].atSecond <= t) {
    visible.add(comments[nextIndex]);
    nextIndex++;
  }
  // Keep the panel light
  if (visible.length > 100) visible.removeRange(0, visible.length - 100);
}
```

Notes:
- On open in `synced` mode, the first tick will add every comment up to the
  start position at once. That is fine, it reads as "chat so far". Show only
  the last ~30 with no entry animation.
- When the video loops, the chat clears and replays from the top.

**Tag every comment by `source`:**

| `source` | Tag |
|---|---|
| `original_session` | "From the live session" (small grey label) |
| `viewer` | "Viewer" |

## A5. Posting a comment

Only when `webinar.allowViewerComments` is `true` **and** the user is logged in.
Otherwise show "Log in to comment" or hide the input.

```
POST /webinar-replay/{webinarId}/comments
Authorization: Bearer <token>
Content-Type: application/json

{ "text": "Great explanation!", "atSecond": 1243 }
```

`atSecond` = the current video position in whole seconds.

**201**

```json
{ "success": true, "data": { "id": "…", "atSecond": 1243, "authorName": "Rahul", "text": "Great explanation!", "source": "viewer", "status": "pending" } }
```

The comment is **pending moderation**. Other viewers see it only after an admin
approves it. Add it to the poster's own chat panel straight away, so their
comment appears for them, with a subtle "Pending review" hint.
Author name comes from the user's profile (falls back to "Viewer").

**Errors** (`{ success: false, code, message }`):

| Status | `code` | What to do |
|---|---|---|
| 400 | `TEXT_REQUIRED`, `TEXT_TOO_LONG`, `INVALID_AT_SECOND` | Show `message`. Max length is 500 characters; enforce it in the input too. |
| 401 | (auth codes) | Usual token refresh / login flow |
| 403 | `COMMENTS_DISABLED` | Hide the input |
| 404 | `NOT_FOUND` | Replay was turned off. Close the player and hide the badge. |
| 429 | `TOO_FAST` | One comment per 10 seconds per user. Show `message`. |

## A6. CTA button

When `cta != null` and the playback position is `>= cta.atSecond`, show a button
with `cta.label` that opens `cta.url`. Keep it visible for the rest of that loop
and hide it again when the video loops back before `atSecond`.

## A7. Analytics (suggested)

Log through the existing analytics events: `webinar_badge_tap`,
`webinar_play_seconds` (on close), `webinar_comment_post`, `webinar_cta_tap`.

---

# Part B — Admin dashboard

All admin routes need an `ORG_ADMIN` or `SUPER_ADMIN` token. Responses use
`{ success, data }` / `{ success: false, code, message }`.

## B1. Upload the video

Reuse the existing App Content upload with folder **`app-webinar`**:

```
POST /media/upload-video          multipart: folder=app-webinar, video=<file>
→ { url, checksum, fileSizeBytes, contentType }
```

Limits are the same as App Content: mp4/mov, max 20 MB. A full-length webinar
will usually need compressing (720p H.264 is plenty).

Read the duration in the browser before saving. `durationSeconds` is required
for `synced` mode and is used to validate comment timestamps:

```js
const v = document.createElement('video');
v.preload = 'metadata';
v.onloadedmetadata = () => resolve(Math.round(v.duration));
v.src = URL.createObjectURL(file);
```

> **Prerequisite:** the S3 bucket policy must allow public `s3:GetObject` on
> `app-*` keys. Without that, the uploaded video returns 403 and will not play
> in the dashboard or the app.

## B2. Replays

```
GET    /webinar-replay/admin             list (newest first)
POST   /webinar-replay/admin             create
PUT    /webinar-replay/admin/:id         update (send only the fields that change)
DELETE /webinar-replay/admin/:id         delete, including all its comments
```

**Fields** (create/update body):

| Field | Type | Notes |
|---|---|---|
| `title` | string | **required** |
| `videoSource` | `upload` \| `youtube` | defaults to `upload` when omitted |
| `videoUrl` | string | **required**. From B1 for `upload`; any YouTube address for `youtube` — watch, `youtu.be`, Shorts, `/embed/`, `/live/`, or a bare id. Stored canonicalised, so what you read back will not match what you sent. |
| `checksum`, `fileSizeBytes` | | from B1. Ignored and cleared for `youtube`. |
| `durationSeconds` | number | from the browser (B1) for `upload`; **typed in by hand** for `youtube`, and required there if `playbackMode` is `synced` |
| `thumbnailUrl` | string | optional, upload via `/media/upload` |
| `description` | string | |
| `badgeText` | string | text after the LIVE pill, e.g. "We are live" |
| `recordedAt` | ISO date | date of the original session |
| `playbackMode` | `loop` \| `synced` | `synced` requires `durationSeconds` |
| `anchorAt` | ISO date | synced mode reference point; defaults to creation time |
| `startsAt`, `endsAt` | ISO date \| null | badge visibility window |
| `ctaLabel`, `ctaUrl` | string | set both or neither |
| `ctaAtSecond` | number | when the CTA appears |
| `allowViewerComments` | boolean | default true |
| `isEnabled` | boolean | default false. **Enabling one disables all others.** |

List items also include `isEnabled`, `isVisibleNow` (enabled and inside the
window) and `commentCounts: { approved, pending, rejected }`. Use `pending` for a
badge on the moderation tab.

Validation failures return `400 VALIDATION_ERROR` with a readable `message`.

```bash
curl -X POST "$BASE/webinar-replay/admin" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"How to plan your first investment","videoUrl":"https://…/app-webinar/uuid.mp4",
       "durationSeconds":2710,"recordedAt":"2026-11-12T13:30:00Z",
       "ctaLabel":"Book a free 1-on-1","ctaUrl":"https://…","ctaAtSecond":1800,"isEnabled":true}'
```

## B3. Import the original session's chat

```
POST /webinar-replay/admin/:id/comments
```

One comment:

```json
{ "atSecond": 42, "authorName": "Priya", "text": "Hello from Pune!" }
```

Or a batch (up to 1000 per request):

```json
{ "comments": [ { "atSecond": 42, "authorName": "Priya", "text": "Hello from Pune!" }, … ] }
```

Imported comments are saved as `source: "original_session"` and are approved
immediately. The batch is **all-or-nothing**: if any row is invalid, nothing is
saved and the response lists each problem:

```json
{ "success": false, "code": "VALIDATION_ERROR", "message": "Some comments are invalid",
  "errors": [ { "index": 3, "error": "atSecond is past the end of the video (2710s)" } ] }
```

**Suggested UI:** paste or upload a CSV (`time,name,message`) exported from
Zoom / YouTube / Google Meet chat. Convert `time` (wall-clock or `hh:mm:ss`) to
seconds from the start of the recording, show a preview table, then send one
batch. Rows must come from the real session chat. This screen is not for writing
new comments.

## B4. Moderation

```
GET    /webinar-replay/admin/:id/comments?status=pending|approved|rejected   (omit for all)
PUT    /webinar-replay/admin/comments/:commentId    { "status": "approved" }  or edit atSecond/authorName/text
DELETE /webinar-replay/admin/comments/:commentId
```

Admin comment shape:

```json
{ "id": "…", "atSecond": 1243, "authorName": "Rahul", "text": "Great explanation!",
  "source": "viewer", "status": "pending", "userId": "…", "createdAt": "…" }
```

Suggested layout: tabs **Pending / Approved / Rejected**, each row with the
timestamp as `mm:ss` (click to preview the video at that point), Approve /
Reject buttons, and a delete icon. Edits are for fixing typos or timing only,
not for changing what someone said.

## B5. Suggested dashboard panel

One "Webinar Replay" page, alongside App Content in Settings:

1. **List** of replays with an Enabled toggle and `isVisibleNow` chip.
2. **Editor**: video upload (B1), fields from B2, video preview.
3. **Session chat**: CSV import (B3) and a timeline list.
4. **Moderation**: B4, with the pending count on the tab.
