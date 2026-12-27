# Premium Plans — App Integration Guide

Replaces the single ₹5,000 price with plans the customer chooses from:
1 Month, 3 Months, 6 Months and 1 Year. Prices are set in the admin dashboard.

All calls use `Authorization: Bearer <jwt>`.

---

## 1. The flow

The Premium page (photos, videos, testimonials) stays as it is. Plans are chosen
in the **pop-up** that opens from **Upgrade Now & Start Your Journey**.

### On opening the Premium page

| Check, in this order | If true |
| --- | --- |
| `GET /api/coupons/available` returns an offer | Show the free activation sheet at once ([COUPON_ACTIVATION.md](COUPON_ACTIVATION.md)). No typing, no payment |
| `GET /api/payments/entitlements` has `isPremium: true` | The card says "Premium active till `premiumUntil`" and the button says **Extend** |
| Otherwise | The normal card (below) |

### The card at the bottom of the page

| Part | What to show |
| --- | --- |
| Heading, description, badge, benefits | As today, from `data.pricing` |
| Big price | **Starting at ₹499**: the lowest `price` in `data.plans` |
| Struck-through price, "You Save", "One-Time Payment" | Remove when there are plans |
| "Lifetime Access" | Remove, if it is written in the app |
| Upgrade button, Chat on WhatsApp | Unchanged |

### The pop-up

```
GO PREMIUM

( ) 1 Month        ₹499
( ) 3 Months     ₹1,499
( ) 6 Months     ₹2,499
(•) 1 Year       ₹5,000

[ Coupon code              Apply ]

[        Pay ₹5,000 securely       ]
```

The button text and price follow the selected plan. With many plans or a small
phone, the list must scroll and the button must stay visible.

### Coupon box

On **Apply**, call `POST /api/coupons/preview` with `{ "code": "..." }`.

| Response | What the pop-up does |
| --- | --- |
| Success (hand-holding code) | Hide the plans, show `title`, `durationLabel` and ₹0. Button says **Activate Now** and calls `POST /api/coupons/redeem` |
| `useAtCheckout: true` (discount code) | Keep the plans. Say "Code will be applied at payment" and send it as `couponCode` with the order |
| `ALREADY_REDEEMED` | "Already active till `validUntil`". This is not an error |
| Any other failure | Show `message`, keep the plans. Support button as described in COUPON_ACTIVATION.md |

After a successful redeem, re-read `/api/subscriptions/me/status`.

For a discount code, the final price comes back as `amount` from the order call
and is what Razorpay shows. The app must not calculate it.

---

## 2. Getting the plans

`GET /api/premium-features/config` now includes `data.plans`:

```json
"plans": [
  { "id": "30d",  "durationDays": 30,  "label": "1 Month",  "price": 499,  "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "90d",  "durationDays": 90,  "label": "3 Months", "price": 1499,  "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "180d", "durationDays": 180, "label": "6 Months", "price": 2499, "originalPrice": 0, "badge": "", "isActive": true },
  { "id": "365d", "durationDays": 365, "label": "1 Year",   "price": 5000, "originalPrice": 0, "badge": "", "isActive": true }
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
- If `plans` is empty, keep the current card and pop-up (`data.pricing`).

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
| Starts with `COUPON_` | The discount code cannot be used. Show `message` and let them pay without it. |

**Always send `planId`.** An order without it is treated as an old app version and
charged the old fixed server price.

If `GET /api/payments/config` returns `enabled: false`, still show the plans, and
have the button open WhatsApp with the chosen plan in the message
("I want the 3 Months plan").

Extending adds to the time left: 2 months left plus a 6 month plan gives 8 months.
Show `premiumUntil` from the server; do not calculate it on the phone.

---

## 4. Checklist

- [ ] Card shows "Starting at" with the lowest plan price
- [ ] Pop-up lists every plan in `data.plans`, including 1 Year
- [ ] Pay button follows the selected plan
- [ ] No "Lifetime" text left
- [ ] `planId` sent with every premium order
- [ ] Free offer shown as soon as the Premium page opens
- [ ] Coupon box handles hand-holding, discount and wrong codes
- [ ] Premium users see their expiry date and **Extend**
- [ ] WhatsApp button still works when payments are disabled
