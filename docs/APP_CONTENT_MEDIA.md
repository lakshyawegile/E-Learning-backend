# App Content & Media Caching — Flutter Guide

How the home screen's hero video, testimonial videos and success-story images
reach the app, and how to cache them so they are downloaded once rather than on
every launch.

Base URL: `http://52.35.230.229:3006/api`

---

## 1. The idea in one paragraph

The app keeps media files in local storage. On every open it asks the backend
for a **manifest** — a small JSON listing every item with a `checksum`. If
nothing has changed the backend replies **304 Not Modified** with no body, and
the app plays everything from disk. If something did change, the app compares
checksums and downloads **only the items that actually differ**.

---

## 2. `GET /app-content/manifest`

Public — no token needed.

**Send the stored ETag on every call:**

```
GET /api/app-content/manifest
If-None-Match: "a1b2c3d4e5f6g7h8"
```

### Nothing changed → `304`, empty body

Play everything from cache. This is the normal case, and it costs one small
round trip with no payload.

### Something changed → `200`

```json
{
  "success": true,
  "data": {
    "version": "a1b2c3d4e5f6g7h8",
    "updatedAt": "2026-11-13T09:12:44.000Z",
    "sections": {
      "hero": {
        "id": "6734aa…",
        "type": "video",
        "url": "https://…/app-hero/uuid.mp4",
        "thumbnailUrl": "",
        "aspectRatio": "16:9",
        "title": "Welcome",
        "caption": "",
        "durationSeconds": null,
        "fileSizeBytes": 4812334,
        "checksum": "9f2c…",
        "status": "ready",
        "updatedAt": "2026-11-13T09:12:44.000Z"
      },
      "testimonials": [ { "…": "same shape", "aspectRatio": "9:16" } ],
      "success_stories": [ { "…": "same shape", "type": "image" } ]
    }
  }
}
```

**Store the `ETag` response header** (not `data.version` — send back the header
value verbatim, quotes included).

### Section shapes

| Section | Shape | Ratio | When empty |
| --- | --- | --- | --- |
| `hero` | single object or `null` | 16:9 | Hide the header video |
| `testimonials` | array | 9:16 | **Hide the whole section** |
| `success_stories` | array | images | Hide the whole section |

`hero` is an **object or null**, the other two are **always arrays** (possibly
empty). Never an error, never missing.

---

## 3. The caching algorithm

```
on app open:
  GET manifest with If-None-Match: <stored etag>

  304  -> render every section from local files. Done.

  200  -> store new etag
          for each item in the manifest:
             local = cache.lookup(item.id)
             if local exists AND local.checksum == item.checksum:
                 use local file
             else:
                 download item.url -> save as <id>
                 save item.checksum alongside
          delete any cached file whose id is no longer in the manifest
```

Key points:

- **Key the cache by `id`, compare by `checksum`.** The URL changes on every
  re-upload, so a URL comparison would work by accident today and break later.
- **`checksum` is the only staleness signal.** Do not compare `updatedAt`, file
  size or URL.
- **A download failure is not fatal.** Keep the old local file and retry next
  launch. Never show an empty home screen because one download failed.
- **Delete files not in the manifest**, otherwise storage grows forever.

---

## 4. First launch

No cache, no ETag → a plain `200` and everything downloads.

Recommended order so the screen fills fast:

1. Hero video — needed immediately, download first
2. Success-story images — small, download next
3. Testimonial videos — **lazily, as the user scrolls to them**

Do not block the home screen on testimonial downloads. Show a thumbnail or
placeholder and fetch on demand.

---

## 5. Things to get right

**Videos are not streamed, they are downloaded and cached.** Play from the
local file, not the URL. Playing from the URL re-downloads on every view.

**`status`** can be `ready` or `processing`. `processing` means the backend is
still compressing it — the file at `url` is valid and playable, it is just
larger than it will eventually be. **Treat `processing` exactly like `ready`.**
When compression finishes the checksum changes and your normal diff picks up the
smaller file. No special handling.

**Respect `aspectRatio`** for layout. Do not hardcode 16:9 — success stories
and testimonials differ, and more sections are coming.

**More sections will be added.** Ignore unknown keys under `sections` rather
than crashing, so a new section does not require an app release to stay stable.

---

## 6. Storage budget

A hero video is currently up to 20 MB (compression lands later and will cut this
roughly 4×). With testimonials and images, budget **~60–80 MB** of cache.

Store files in the app's cache/documents directory — not somewhere the OS can
clear mid-session without the app noticing. If a file is missing when you go to
play it, fall back to the URL and re-download in the background.

---

## 7. Checklist

- [ ] ETag stored and sent as `If-None-Match` on every call
- [ ] `304` handled — renders entirely from cache, no download
- [ ] Cache keyed by `id`, staleness decided by `checksum`
- [ ] Files removed from the manifest are deleted locally
- [ ] Empty `testimonials` hides the section completely
- [ ] `hero: null` hides the header video
- [ ] Videos played from the local file, not the URL
- [ ] Download failure keeps the old file and does not blank the screen
- [ ] Unknown `sections` keys ignored, not crashed on
- [ ] Testimonials downloaded lazily, not on first paint
