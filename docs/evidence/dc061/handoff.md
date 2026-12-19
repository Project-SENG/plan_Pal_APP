# DC-061 handoff: referral user experience

```text
Ticket: DC-061 / SCRUM-96. Owner A; built by C with A's agreement, so A or B reviews (not C). Estimate 12 h.
Single final outcome: Users can invite friends and understand pending, earned and redeemed rewards.
Base: branch c-dc-060 (PR #84, DC-060, not merged yet) on main 11b35f9. Branch: c-dc-061. Merge after #84.
No migration. Contract: 3 new operations, 7 new schemas (additive; compat:check passes).
```

## Status

**Built and tested. Not closable yet.** Redeeming needs:
* a store purchase library (DC-057);
* verified store offers (DC-060);
* for Apple, the owner's signing key.

Until then the screen shows everything else and says redeeming is not available yet.

## What was built

**Server** (on only with `REFERRALS_ENABLED=true`):

| Route | What it does |
|---|---|
| `GET /api/v1/referrals` | Code, optional https share link, friend counts (joined / waiting / qualified / being checked), discount and next step, rewards redeemed, reward state, campaign state for the store, the open offer |
| `POST /api/v1/referrals/code` | Typed-code fallback for a new account. Throttled against guessing |
| `POST /api/v1/referrals/redemptions` | Reserves the earned reward and returns the exact stored store terms |

* No route accepts a count, a percent, a price or a subscriber state.
* **Fixed in DC-060's code:** an account with no profile row got a 500 on redeem. `reserveForAccount` now creates the profile first, and a test covers it.

**App** (`Settings → Invite friends`):
* code in readable groups;
* sharing through the phone's share sheet only (no contacts);
* typed-code entry, shown until a code has been used;
* plain sentences per friend group;
* the reward and the next step;
* the reserved offer: store price, regular price, the effective discount (explained when the store's price point differs from the earned percent), expiry, and renewal at the regular price;
* the store shows the final price, and **the reward is not applied to a renewal automatically**.

The purchase interface gained two optional methods: `storefront()` (the store account's country) and `purchaseWithOffer()`. A purchase is finished only when the server grants it (the DC-057 rule).

## Acceptance evidence

| Acceptance | Evidence |
|---|---|
| Counts agree with server | `tests/redemption-db/referral-routes.test.mjs`: counts equal the DC-059 ledger's own standing and attribution rows. The app shows the server numbers verbatim (`referral-screens.test.tsx`). |
| Free signup not labeled paid reward | Server: a joined, unpaid friend gives `joined: 1`, `reward: none`, 0%. App: "A free sign-up does not earn a reward." (model and screen tests). |
| Eligibility and final store price clear | Offer shows the stored store price, regular price, effective percent and why it differs. Blocked campaign and missing store library each have their own message. Annual plans are refused (422). Monthly plans only, stated on screen. |
| No unavailable automatic renewal promise | Wording tests: "not applied to a renewal automatically"; "renews at the regular price … unless you cancel". |
| Share link/code, typed fallback, no contacts upload | Share-sheet test (code always, link only when configured, https only). Typed code: spaces, dashes and lower case accepted; 5 tries a minute. Nothing reads contacts. |
| Actual offer preview, expiry, terms | Reserve test: offer price and terms equal the stored verified offer; status returns the same offer; expiry shown; terms line on screen. |

## Checks run (PostgreSQL 16.15, Node 24.24.0)

| Command | Result |
|---|---|
| lint, typecheck, build | pass |
| `npm test` | 941 passed, 3 skipped |
| `typecheck:mobile`, `test:mobile` | 64 suites, 519 passed, 3 skipped (28 new: 14 tests × iOS and Android presets) |
| `compat:check`, `contracts:check` (88 schemas, 41 operations), `test:contracts` (56), `test:startup` (6) | pass |
| `security:scan` | 0 findings |
| all 20 DB suites | pass, including `test:redemption:db` 60 (DC-060's 45 + 15 new route tests), `test:referral:db` 29, `test:entitlements:db` 55, `test:contracts:db` 39 checks |

Not run: e2e (no web change) and any store or device test (no store library).

## Open items

1. Store purchase library with `storefront` and `purchaseWithOffer` (DC-057 follow-up).
2. Verified store offers and the Apple signing key (DC-060, owner).
3. Share link page or app link at `REFERRAL_SHARE_URL_BASE` (owner); typed codes work without it.
4. Owner-approved referral terms page (14-day window, one reward per qualified friend, monthly plans only).
5. No web screen: the ticket's flows are in the mobile app.

Operator guide: `docs/runbooks/referral-experience.md`. No secret or key is in this change.
