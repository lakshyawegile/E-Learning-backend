# API additions for faster app loading

Existing endpoints keep their shapes. Everything below is new or an added field.
Not live until the backend is deployed.

## `GET /api/home` (auth)

Replaces `/api/dashboard/sections`, `/api/dashboard/banners`, `/api/dashboard/courses/popular`,
`/api/dashboard/courses/recommended`, `/api/dashboard/continue`, `/api/dashboard/free-videos`
and `/api/founder` on Home.

```json
{
  "success": true,
  "data": {
    "addons": {},
    "sections": [{ "key": "course", "sectionType": "popular", "title": "...", "data": [] }],
    "banners": { "carousel": [], "inline": [] },
    "founder": { "name": "", "designation": "", "imageUrl": "", "message": "", "videoUrl": "" }
  }
}
```

- `addons` and `sections` are what `/api/dashboard/sections` returns, with `data` added to each section.
- Items have the same fields as before. Limits: popular 10, recommended 10, continue 20, free videos 10.
- Every `course` section has a `sectionType`.
- `data` is empty for `banner` sections (use `data.banners`) and `shorts` sections
  (use `/api/short-videos`). **Please confirm Home does not use `/api/dashboard/shorts`.**
- A part that fails to load comes back empty; the rest of the response is still returned.
- The popup is not included. Keep calling `GET /api/app-open` for it.

## `GET /api/payments/entitlements`: new field `data.active`

`true` when the user has a course subscription or platform premium running now. It follows the
same rule as `active` on `/api/subscriptions/me/status`, so that call can be dropped.
`isPremium` is unchanged and still means platform premium only.

## `GET /api/app-modules`: new field `data.popupDelaySeconds`

Seconds to wait on Home before calling `/api/app-open`. Defaults to 15.
There is no admin screen for it; it is set on the `appmoduleconfigs` document in MongoDB.
