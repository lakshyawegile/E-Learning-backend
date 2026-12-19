# App open: popup banner + banners

One small endpoint for app launch, in place of reading banners out of
`GET /api/dashboard` (which also builds courses, progress, enrollments and
shorts — everything the launch screen does not need yet).

## GET /api/app-open

Auth optional. Call it once on launch.

```json
{
  "success": true,
  "data": {
    "popup": {
      "id": "6b2c…",
      "title": "Get 3 months free",
      "description": "Hand-holding customers get premium on the house.",
      "imageUrl": "https://…/app-popup/uuid.jpg",
      "button": { "label": "Claim offer", "link": "premium://home" },
      "frequency": "once_per_day",
      "updatedAt": "2026-12-18T09:00:00.000Z"
    },
    "banners": {
      "carousel": [ /* same objects as before */ ],
      "inline":   [ /* same objects as before */ ]
    }
  }
}
```

- **`popup` is `null` when there is nothing to show.** That is the normal case.
  Show nothing; never block the launch on it.
- **`banners` is the identical shape** `GET /api/dashboard/banners` returns, so
  switching the banner source over is a change of URL, not of parsing.
- **This endpoint never returns an error status.** On any server-side failure it
  answers `200` with `popup: null` and empty banner lists, because a broken
  popup must not stop the app from opening.
- `button` is `null` when the popup has no button — then the only way out is the
  close control, so always render one.

### The button's link

Exactly the format the banners already use (`docs/BANNER_INTERNAL_LINKS.md`):
an in-app target such as `premium://home` or `tools://gst`, or a plain
`https://…` for an outside site. Route it the same way you route a banner tap —
no new handling needed.

### Frequency is the server's job, not yours

Do **not** cache the popup or implement "show once" on the device. The server
already applies `every_open` / `once_per_day` / `once_per_user` per user and
simply stops returning the popup when it should not be seen. If it is in the
response, show it.

`frequency` is included for display/debugging only; the app should not branch
on it.

> The server records the popup as *shown* at the moment it hands it out. If the
> app fetches and then never renders it, a `once_per_user` popup is spent. Fetch
> at the point you are ready to show it, not speculatively on a splash screen
> you might skip past.

## POST /api/app-open/popup/:popupId/dismiss

Auth required. Call when the user closes the popup.

```json
{ "success": true }
```

Optional but recommended: without it a `once_per_day` popup returns tomorrow,
which is usually right. With it, "closed" means gone for good — closer to what
a person means when they tap ✕. Fire it and forget; ignore failures.

### The one id that is not an id

While an organization has not created any popup of its own, the server falls
back to the popup it had before this feature existed, so the app shows what it
shows today rather than nothing. That one comes back as:

```json
{ "id": "legacy", "frequency": "every_open", "isLegacy": true, … }
```

There is no document behind it, so dismissing it returns `400 INVALID_ID`.
Nothing to handle — you already ignore dismiss failures — but do not log it as
an error. It is always `every_open`, because there is nowhere to record that it
was seen. It disappears the moment an admin creates a real banner.

## Checklist

- [ ] `GET /api/app-open` once at launch, at the point you can show a popup
- [ ] `popup: null` → render nothing, carry on
- [ ] Always render a close control, with or without a button
- [ ] Tap the button → route `button.link` exactly like a banner link
- [ ] Close → `POST /api/app-open/popup/:id/dismiss`, failures ignored
- [ ] Do **not** cache or re-implement frequency on the device
- [ ] Move banner reads here; stop reading them from `/api/dashboard`
