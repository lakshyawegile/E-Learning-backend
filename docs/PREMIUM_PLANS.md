# Premium Plans — App Integration Guide

Replaces the single ₹5,000 price with plans the customer chooses from:
1 Month, 3 Months, 6 Months and 1 Year. Prices are set in the admin dashboard.

All calls use `Authorization: Bearer <jwt>`.

---

## 1. Which screen to show

Check in this order, every time the Premium screen opens:

| Check | If true, show |
| --- | --- |
| `GET /api/coupons/available` returns an offer | The free activation card ([COUPON_ACTIVATION.md](COUPON_ACTIVATION.md)) |
| `GET /api/payments/entitlements` has `isPremium: true` | "Premium active till `premiumUntil`", plus an **Extend** button that opens the plans |
| Otherwise | The plan cards, plus **Have a promo code?** |

The offer comes first so that a hand-holding customer is never asked to pay.
A customer who is already premium and has an offer gets the days added on top.

**Have a promo code?** uses the preview/redeem flow in COUPON_ACTIVATION.md. If it
answers `useAtCheckout: true`, it is a discount code: keep it and send it as
`couponCode` with the order.

---

## 2. Getting the plans

`GET /api/premium-features/config` now includes `data.plans`:

```json
"plans": [
  { "id": "30d",  "durationDays": 30,  "label": "1 Month",  "price": 399,  "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "90d",  "durationDays": 90,  "label": "3 Months", "price": 999,  "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "180d", "durationDays": 180, "label": "6 Months", "price": 2599, "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "365d", "durationDays": 365, "label": "1 Year",   "price": 4999, "originalPrice": 0, "badge": "", "isActive": true }
]
```

Prices are in **rupees**. The numbers above are an example; always use the response.

Rules:

- **Draw one card per item in the list, in the order given.** Do not hardcode four
  cards. The **1 Year** plan must appear when it is in the list, and a plan added
  later must appear without an app update.
- Show `label` and `price`. Show `originalPrice` struck through only if it is
  greater than 0, and `badge` only if it is not empty.
- Preselect the plan that has a `badge`, otherwise the first one.
- **Do not show "Lifetime Access"** anywhere. Every plan expires. Remove any
  hardcoded "Lifetime" or "One-Time Payment • Lifetime" text.
- If `plans` is empty, keep the current screen (`data.pricing`).

---

## 3. Paying for a plan

`POST /api/payments/order`

```json
{ "productType": "premium", "planId": "90d", "couponCode": "" }
```

Send only the plan's `id`, never a price or duration. The server reads both from
the dashboard. The response `amount` is in **paise**; pass it to Razorpay as is.

From here the flow is unchanged: open Razorpay, `POST /api/payments/verify`, then
re-read `/api/payments/entitlements`. See [RAZORPAY_INTEGRATION.md](RAZORPAY_INTEGRATION.md).

| Error `code` | What to do |
| --- | --- |
| `PLAN_NOT_FOUND` | The plan was removed or switched off. Reload the plans. |

**Always send `planId`.** An order without it is treated as an old app version and
charged the old fixed server price.

If `GET /api/payments/config` returns `enabled: false`, still show the plans, and
have the button open WhatsApp with the chosen plan in the message
("I want the 3 Months plan").

Extending adds to the time left: 2 months left plus a 6 month plan gives 8 months.
Show `premiumUntil` from the server; do not calculate it on the phone.

---

## 4. Checklist

- [ ] Plan cards are drawn from `data.plans`, including 1 Year
- [ ] No "Lifetime" text left
- [ ] `planId` sent with every premium order
- [ ] Free offer checked before plans are shown
- [ ] Premium users see their expiry date and **Extend**
- [ ] "Have a promo code?" is on the screen
- [ ] WhatsApp button still works when payments are disabled
