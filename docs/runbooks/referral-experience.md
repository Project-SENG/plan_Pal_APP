# Referral experience (DC-061): operator guide

Ticket SCRUM-96. Owner A, built by C with A's agreement, so it is reviewed by A or B, not C.

Code:
* server: `apps/api/src/modules/referral/route.ts` (routes) and `status.ts` (what the screen shows);
* app: `apps/mobile/src/features/referrals/` and `apps/mobile/app/referrals.tsx`.

It builds on DC-059 (credit ledger, `docs/runbooks/referral-ledger.md`), DC-060 (redemption, `docs/runbooks/referral-redemption.md`) and DC-057 (paywall and purchases).

## Switching it on

| Setting | Meaning |
|---|---|
| `REFERRALS_ENABLED=true` | Registers the three routes. Off (default): they do not exist (404), and the app says "Invites are not available yet". |
| `REFERRAL_SHARE_URL_BASE` | Optional, `https://` only, no query or fragment; the code is appended. Unset: people share the code only. A link only helps once a page or app link at that address handles it (owner task). |

## Routes

| Route | What it does |
|---|---|
| `GET /api/v1/referrals?platform=&territory=` | Code, share link, friend counts, reward state, the open offer if any. `platform`/`territory` (store country) only decide `campaign`. |
| `POST /api/v1/referrals/code` | A new account types a friend's code. 5 tries a minute, 20 a day per account (code guessing). |
| `POST /api/v1/referrals/redemptions` | Reserves the earned reward for one store offer (DC-060 `reserveForAccount`) and returns the exact stored terms. 10 a minute, 50 a day. |

No route accepts a count, discount, price, subscriber state or another account. The app never reads the contacts list: sharing is the phone's share sheet.

## What the screen shows, and where each number comes from

| Shown | Server source |
|---|---|
| Joined (signed up, not subscribed) | attributions in state `attributed`, not held. **Never called a reward.** |
| Waiting (subscribed, in the qualification window) | attributions in state `pending`, not held |
| Being checked | held attributions (`attributed` or `pending`) |
| Qualified | `referral_qualified_count` (grants minus reversals), the same number that sets the discount |
| Discount, next step | `referral_discount_percent` (10%, then +2 points, 30% cap) |
| Rewards redeemed | DC-060 redemptions in state `consumed` |
| Reward state | DC-060's own watermark rule: `none`, `available`, `in_progress`, `redeemed` |
| Offer price | The verified store offer stored with the reservation: offer and regular price, currency, one month, earned and effective percent |

Wording rules:
* the store shows the final price before payment;
* after the month, the plan renews at the regular price unless cancelled;
* the reward is **not** applied to a renewal automatically.

## What is not done (owner and other tickets)

1. **No store purchase library** (DC-057). The app redeems only when a purchase provider with `purchaseWithOffer` and `storefront` is registered. Until then it says redeeming is not available and keeps the reward.
2. **No offers in the stores** (DC-060). Both campaigns stay blocked, so the screen says rewards cannot be redeemed in this store yet.
3. **Apple promotional offers need the owner's store key** for signing (DC-060 `OfferSigner`). Without it, an Apple redemption answers 503.
4. **The share link** needs a page or app link at `REFERRAL_SHARE_URL_BASE` that opens the app or the store and keeps the code. It is not built; the typed code works without it.
5. **Terms text:** qualification window (14 days), one reward per new qualified friend, monthly plans only. These follow DC-055's proposed policy and need the owner's approved terms page.
