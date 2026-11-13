# Razorpay Integration — Flutter App Guide

**Status: backend implemented, ready for test-mode integration.**

Base URL: `http://52.35.230.229:3006/api`
Auth: `Authorization: Bearer <JWT>` on everything except `GET /payments/config`.

Switching from test to live is a server-side env change only. **No app release
is required** — provided you follow §3.

---

## 1. What this replaces

Today Premium and One-on-One both end in a WhatsApp CTA. This adds real in-app
checkout alongside it.

**Keep the WhatsApp CTA.** It stays as the fallback for anyone who will not pay
in-app, and it is the only path when `enabled` is `false`.

---

## 2. The golden rule

**The app never decides that a payment succeeded.**

Razorpay's SDK fires a success callback on the device. That is *not* proof of
payment — it can be faked on a rooted phone. Only our backend's signature check
counts.

```
POST /payments/order            -> backend creates the order, returns orderId
   open Razorpay checkout       -> user pays
POST /payments/verify           -> BACKEND verifies, grants access
GET  /payments/entitlements     -> app re-reads what the user now owns
```

Unlock content on the result of `/verify` (or `/entitlements`), never on the SDK
callback alone.

---

## 3. Keys

| Key | Lives in | Safe in the app? |
| --- | --- | --- |
| Key ID (`rzp_test_…` / `rzp_live_…`) | app + backend | **Yes** — designed to be public |
| Key Secret | backend `.env` | **Never** |
| Webhook Secret | backend `.env` | **Never** |

**Do not hardcode the Key ID.** Read it from `GET /payments/config` on every app
start and pass that value to the SDK. This is the one thing that makes the
test→live switch possible without shipping a new build. If you hardcode a test
key, every live payment fails.

---

## 4. Endpoints

### 4.1 `GET /payments/config` — public, no token

Call on app start, before showing any payment UI.

```json
{ "success": true, "data": {
    "enabled": true,
    "keyId": "rzp_test_xxxxxxxxxxxx",
    "currency": "INR",
    "mode": "test"
}}
```

- `enabled: false` → **hide in-app payment entirely**, show only the WhatsApp
  CTA. This is our kill switch; honour it.
- `mode` tells you which environment you are in. Worth showing in a debug screen.

This endpoint is public *and* never errors — on an internal failure it returns
`enabled: false` rather than a 500, so the app degrades to WhatsApp instead of
showing a broken sheet.

### 4.2 `POST /payments/order`

```json
{ "productType": "course", "productId": "<courseId>", "couponCode": "OPTIONAL" }
```

`productType`: `course` | `premium` | `one_on_one`
`productId` is required for `course`, omit for the others.

**Never send a price.** The backend reads it from the database and ignores
anything the client claims.

```json
{ "success": true, "data": {
    "orderId": "order_xxxxxxxxxxxx",
    "paymentRef": "6734a1...",
    "amount": 6100000,
    "currency": "INR",
    "keyId": "rzp_test_xxxxxxxxxxxx",
    "receipt": "rcpt_6734a1...",
    "productTitle": "Import Export Mastery",
    "baseAmount": 6100000,
    "discountAmount": 0,
    "couponCode": "",
    "prefill": { "name": "lakshya", "contact": "8447824279", "email": "" }
}}
```

> **`amount` is in PAISE.** ₹61,000 → `6100000`. Pass it to the SDK unchanged.
> Divide by 100 only for display. Getting this wrong by 100× is the single most
> common Razorpay bug.

Pass `orderId`, `amount`, `currency`, `keyId` and `prefill` straight into the
checkout options.

### 4.3 `POST /payments/verify`

Send the SDK's success payload **unchanged**:

```json
{ "razorpay_order_id": "order_xxx",
  "razorpay_payment_id": "pay_xxx",
  "razorpay_signature": "abc123…" }
```

Success:
```json
{ "success": true, "data": {
    "status": "PAID",
    "orderId": "order_xxx", "paymentId": "pay_xxx",
    "productType": "course", "productId": "<id>", "productTitle": "…",
    "amount": 6100000, "currency": "INR", "mode": "test",
    "accessGranted": true,
    "accessEndsAt": "2027-11-13T09:12:44.000Z",
    "via": "verified"
}}
```

Failure — **treat as NOT paid regardless of what the SDK said**:
```json
{ "success": false, "code": "SIGNATURE_MISMATCH", "message": "Payment could not be verified" }
```

If `via` is `already_confirmed`, the payment was already settled by the server
(see §5). That is a success, not an error.

### 4.4 `GET /payments/status/:orderId`

Ask what happened to an order. If it is still open, the backend asks Razorpay
directly before answering, so this is authoritative.

Same response shape as `/verify`. Use it on resume (§5).

### 4.5 `POST /payments/failed`

Fire-and-forget on cancel or error, so sales can follow up on the lead.

```json
{ "orderId": "order_xxx", "code": "PAYMENT_CANCELLED", "description": "…" }
```

Always returns `{"success": true}`. Ignore the response.

### 4.6 `GET /payments/entitlements`

What the user owns right now. **This is the source of truth for unlocking
content** — not a local flag.

```json
{ "success": true, "data": {
    "isPremium": true,
    "premiumUntil": "2027-11-13T09:12:44.000Z",
    "courses": [
      { "courseId": "…", "startsAt": "2026-11-13T…", "endsAt": "2027-11-13T…" }
    ]
}}
```

Call it on app start, on resume, and right after a successful `/verify`.

---

## 5. The case that matters most

**User pays, then the app crashes or loses network before calling `/verify`.**

Money is taken but the app never confirmed it. The backend handles this: a job
runs every 2 minutes, asks Razorpay what actually happened to open orders, and
grants access automatically. Recovery takes **up to ~2 minutes**.

What the app must do:

1. **On resume and on app start, call `/payments/entitlements`.** If the user
   paid, access will be there even though `/verify` never ran.
2. If you have a pending `orderId`, call `/payments/status/:orderId`.
3. **Never show "payment failed" just because `/verify` did not complete.**
   Check status or entitlements first.

Treat `/verify` as the fast path, not the only path.

---

## 6. Error codes

| Code | HTTP | Meaning | Suggested app behaviour |
| --- | --- | --- | --- |
| `PAYMENTS_DISABLED` | 503 | Kill switch is off | Show WhatsApp CTA |
| `NO_TOKEN` | 401 | Not logged in | Send to login |
| `PRODUCT_NOT_FOUND` | 400 | Bad `productId` | Generic error |
| `PRODUCT_UNAVAILABLE` | 400 | Course unpublished | "No longer available" |
| `PRICE_NOT_SET` | 400 | No price configured | Hide the buy button |
| `COUPON_INVALID` | 400 | Unknown/inactive code | Inline coupon error |
| `COUPON_EXPIRED` | 400 | Past expiry | Inline coupon error |
| `COUPON_EXHAUSTED` | 400 | Usage limit reached | Inline coupon error |
| `COUPON_NOT_YOURS` | 400 | Assigned to another user | Inline coupon error |
| `COUPON_WRONG_PRODUCT` | 400 | Wrong course | Inline coupon error |
| `ZERO_AMOUNT` | 400 | 100% discount | Grant without payment — ask backend |
| `ORDER_CREATE_FAILED` | 502 | Razorpay unreachable | "Try again" |
| `SIGNATURE_MISMATCH` | 400 | Not a genuine payment | **Do not unlock** |
| `AMOUNT_MISMATCH` | 400 | Paid amount ≠ expected | **Do not unlock** |
| `NOT_YOUR_ORDER` | 403 | Order belongs to another user | **Do not unlock** |
| `ORDER_NOT_FOUND` | 404 | Unknown order id | Generic error |

Coupon errors are safe to show inline. The three "do not unlock" codes should
never reveal detail to the user — just a generic failure.

---

## 7. Test mode

With `mode: "test"`, use Razorpay's test cards:

- Card `4111 1111 1111 1111`, any future expiry, any CVV
- UPI success: `success@razorpay`

No real money moves. Test and live payments are stored separately on our side,
so test data will not pollute live reporting.

**Before going live, confirm:** the app reads `keyId` from `/payments/config`
and does not hold a hardcoded key anywhere.

---

## 8. Checklist

- [ ] Key ID read from `/payments/config`, never hardcoded
- [ ] `enabled: false` hides in-app payment; WhatsApp CTA still present
- [ ] App never sends a price — only `productType` / `productId` / `couponCode`
- [ ] Amounts handled in paise throughout
- [ ] Content unlocked only after `/verify` succeeds or `/entitlements` says so
- [ ] `/entitlements` re-read on app start **and** on resume
- [ ] Pending `orderId` persisted locally and checked via `/status/:orderId`
- [ ] Cancel / failure reported to `/payments/failed`
- [ ] Tested: app killed immediately after payment → access appears within ~2 min
- [ ] Tested: airplane mode right after payment → recovers on next launch
- [ ] Tested: coupon applied, and coupon rejected

---

## 9. Still open

- **Premium / One-on-One prices.** Courses use `basePrice` from the database.
  Premium and 1-on-1 currently have display strings only ("Free", "₹11"), so
  their price comes from server env and must be set before those two can be
  sold. Until then they return `PRICE_NOT_SET`.
- **Access duration** defaults to 365 days for everything. Tell us if any
  product should differ.
- **Refunds** are manual from the Razorpay dashboard for now.
