# Coupon Activation — Flutter Guide

How a customer who bought the hand-holding programme offline unlocks Premium in
the app, without any payment.

Base URL: `http://52.35.230.229:3006/api`
All three endpoints need `Authorization: Bearer <jwt>`.

---

## 1. The idea in one paragraph

Our staff add a customer's **phone number** to a coupon in the admin panel —
often before that customer has even installed the app. When the customer signs
up, the app asks the backend "does this person have an offer waiting?" and if so
shows an activation sheet. They tap **Activate Now**, access is granted, done.
Razorpay is never involved: the money was already collected in person.

A customer whose number has **not** been added yet can still type the code
manually; they get a clear refusal that points them at our support WhatsApp.

---

## 2. The three endpoints

### `GET /coupons/available` — the main path

Call this **right after login** and whenever the premium screen opens.

```jsonc
{ "success": true, "data": { "offers": [
  {
    "code": "HANDHOLD3M",
    "title": "Hand-holding Program",
    "unlocks": "premium",
    "durationDays": 90,
    "durationLabel": "3 Months",
    "originalPrice": 4999,     // rupees, for the struck-through price
    "payableAmount": 0
  }
]}}
```

`offers` is **always an array** and this endpoint **never fails** — on any
internal error it returns an empty list rather than an error, so it can never
block the home screen. Empty list → show nothing.

If there is an offer, show the activation sheet (section 3).

### `POST /coupons/preview` — manual code entry

```jsonc
// request
{ "code": "HANDHOLD3M" }
```

Returns the **same object shape** as one entry of `offers` above. Nothing is
consumed — previewing then cancelling costs the customer nothing, so you can
call it freely.

On failure see the error table in section 4.

### `POST /coupons/redeem` — the Activate button

```jsonc
// request
{ "code": "HANDHOLD3M" }

// success
{ "success": true, "data": {
    "unlocked": "premium",
    "title": "Hand-holding Program",
    "validUntil": "2027-02-28T09:12:44.000Z"
}}
```

After a success, **re-fetch `/subscriptions/me/status`** before navigating. That
endpoint is the app's source of truth for premium, and it will now report
`active: true`.

---

## 3. Screens

### Activation sheet

Shown either automatically (from `/available`) or after a successful `preview`.

```
┌────────────────────────────────┐
│   Hand-holding Program         │   <- title
│                                │
│   3 Months Premium Access      │   <- durationLabel + unlocks
│   Valid till 28 Feb 2027       │
│                                │
│   ₹4,999    ₹0                 │   <- originalPrice struck through
│                                │
│   [    Activate Now    ]       │   -> POST /coupons/redeem
│   [      Cancel        ]       │
└────────────────────────────────┘
```

Hide the struck-through price when `originalPrice` is `0`.

### Code entry

Needed in **two** places:

1. **After signup** — skippable. Never a wall: ordinary paying customers sign up
   through the same flow, so there must always be a visible **Skip**.
2. **Settings / Premium screen** — permanent entry point. Plenty of customers
   skip at signup and are given the code by their instructor days later; without
   this their only recourse is deleting the account.

### Success

```
            ✓
      Activated!
   Premium unlocked till
   28 February 2027
   [   Start Learning   ]
```

---

## 4. Error handling

Every failure returns `success: false` with a `code`. **Branch on `code`, never
on the message text** — messages get reworded, codes do not.

| `code` | HTTP | Show | Route to support? |
| --- | --- | --- | --- |
| `INVALID_CODE` | 400 | "Invalid code — please check the spelling" | **No** |
| `INVALID_CODE` + `useAtCheckout: true` | 400 | nothing — **send the code to the payment screen** | No |
| `CODE_EXPIRED` | 400 | "This code has expired" | No |
| `NOT_ELIGIBLE` | 400 | the `message` (it names their number) | **Yes** |
| `LIMIT_REACHED` | 400 | "This code has reached its limit" | **Yes** |
| `ALREADY_REDEEMED` | **200** | "Already active till {validUntil}" | No |
| `TOO_MANY_ATTEMPTS` | 429 | "Too many attempts, try again later" | Yes |
| `GRANT_FAILED` | 400 | the `message` | Yes |
| `SERVER_ERROR` | 500 | "Something went wrong. Please try again." | No |

Three of these matter more than the rest:

**`ALREADY_REDEEMED` returns HTTP 200 and is a success, not an error.** It
carries their `validUntil`. Someone double-tapping Activate, or reinstalling and
re-entering the code, must see their access confirmed — not a red error.

**Only route `NOT_ELIGIBLE` and `LIMIT_REACHED` to support.** If a typo also
opened WhatsApp, our support line would fill with people who simply misspelled
the code.

**`TOO_MANY_ATTEMPTS`** appears after 8 wrong codes in an hour. Real customers
never hit it.

**A payment-discount code also returns `INVALID_CODE`**, deliberately, so the
existing app keeps forwarding it to the payment screen — which is where such a
code belongs. It is distinguishable by `useAtCheckout: true` in the response if
a future version wants to tell a real discount code apart from a typo, but
nothing needs to read that today. Treating both the same is correct: a typo sent
to checkout is simply rejected there.

### The support button

Responses that route to support include a `supportNumber`:

```jsonc
{ "success": false, "code": "NOT_ELIGIBLE",
  "message": "This code isn't available for your number (••••3210)",
  "supportNumber": "918510040076" }
```

**Use `supportNumber` from the response. Never hardcode a number** — it is
admin-controlled so it can change without an app release.

Open WhatsApp with a **prefilled** message:

```
https://wa.me/<supportNumber>?text=<url-encoded>

Hi, my code HANDHOLD3M isn't working. My number is 9876543210.
```

The prefill matters: without it support spends three messages establishing which
number the customer is on, which is the exact thing that is wrong.

The error message already contains their masked number, e.g. `••••3210`. Show it
— it is what lets support spot "signed up on a different SIM" instantly.

After the customer contacts us we add their number, and it works on retry. Offer
a **Retry** button next to "Contact us" so they do not have to retype the code.

---

## 5. Things to get right

**Premium state comes from `/subscriptions/me/status`, not from the redeem
response.** Treat redeem as "now go refresh status".

**Access extends, it does not replace.** A customer with 2 months left who
redeems a 6-month code ends up with 8 months. Always display `validUntil` from
the server; never compute it on the device.

**Call `/available` on every launch**, not only at signup. Staff may add a
customer days after they installed the app, and the offer should appear on the
next open.

**`unlocks`** is `premium`, `one_on_one` or `course`. Treat anything unknown as
premium rather than crashing; more types may be added.

---

## 6. Checklist

- [ ] `/coupons/available` called after login and on the premium screen
- [ ] Activation sheet shown automatically when an offer exists
- [ ] Code entry present at signup (**with Skip**) *and* in Settings
- [ ] `preview` called before showing the sheet for a typed code
- [ ] Branching on `code`, not on message text
- [ ] `ALREADY_REDEEMED` treated as success, showing `validUntil`
- [ ] Only `NOT_ELIGIBLE` / `LIMIT_REACHED` open WhatsApp
- [ ] `supportNumber` read from the response, not hardcoded
- [ ] WhatsApp message prefilled with the code and their number
- [ ] Retry button after a failure, no retyping
- [ ] `/subscriptions/me/status` re-fetched after a successful redeem
- [ ] Empty `offers` renders nothing and never blocks the screen
