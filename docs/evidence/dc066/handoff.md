# DC-066 handoff: Pro Plus and annual entitlement lifecycle

```text
Ticket: DC-066. Owner B, reviewer C.
Single final outcome: Free, Pro and Pro Plus states resolve to verified effective permissions and correct monthly allowances.
Base: main f736bd4 (DC-055/056/057/058/065 and DC-069/070 merged). Branch: arda-dc-066. Pushed; PR #94.
Migration: db/migrations/019_dc066_entitlement_lifecycle.sql (expand-only). Migration numbers: 017 is DC-065, 018 is DC-072 (PR #91, not in main yet) and 019 is this ticket. 019 is not applied anywhere yet.
Metering (review fix): the monthly counter belongs to the owner, not to a subscription. `PlanMeter` keeps using the owner's `plan_usage` row whose period is still running and opens a new window only when none is running, so a new purchase token, a store switch or an anchor set late (a pre-DC-066 row) does not reset the used count. Opening is serialized per owner and unit with an advisory lock. `entitlement_grants` keeps its exactly-once key per subscription and window.
Operations notes: docs/runbooks/entitlement-lifecycle.md
```

## What already existed (reused, not replaced)

| From | State at base |
|---|---|
| DC-056 | `store_subscriptions` already carried `tier IN ('pro','pro_plus')`, the seven lifecycle states, signed-event dedup and ordering, and `ad_free` for both tiers. Upgrade and downgrade already change `tier` when a newer proof or event names another product. |
| DC-058 | `PlanMeter` meters AI jobs and audio seconds per tier, with the allowance read from the live tier. Period was the UTC calendar month for every plan. |
| DC-057 | The mobile paywall already showed Pro and Pro Plus, monthly and yearly, with store-localized price text only. |
| DC-055 | `config/store-offer-plan.v1.json` already lists the four products and USD reference prices 14.99 / 139.99 / 29.99 / 279.99. |

## What was missing, and what this ticket adds

1. **No billing period anywhere on the server.** `STORE_PRODUCTS` mapped a product id to a tier only. Added `=tier/period` (`readProductPeriods`), `store_subscriptions.billing_period`, `catalogGaps` (startup log `entitlement_catalog_gap`, names only) and `billing_period` in the entitlements response (contract field, additive, nullable).
2. **No anniversary grants.** An annual plan got the same calendar-month counter as a monthly one, with no per-subscription grant and no exactly-once guarantee. Added `store_subscriptions.anchor_at` (set once from verified store input) and `entitlement_grants`, one row per subscription per monthly window, primary key `(platform, subscription_ref, window_index)`. `entitlements/grants.ts`: `ensureCurrentWindow` (lazy, inside the metering transaction) and `issueDueGrants` (worker, `npm run jobs:entitlements:grants`). `PlanMeter` now meters in the anniversary window when the subscription has an anchor; a row without an anchor keeps the DC-058 calendar month (so existing rows and tests behave as before).
3. **No transition record.** Added `entitlement_transitions` (keyed like `store_events`) and the pure `classifyTransition`: start, renewal, upgrade, downgrade, cancel, resume, grace, recover, hold, refund, expire.
4. **No single ad rule.** Added `mayRequestAds` on the API and on mobile (fail closed: unknown entitlement means no ad request; only a verified Free view may ask).
5. **Mobile standing card** names the plan and period ("Pro Plus (yearly)") when the server reports one.

Design decisions, each deliberate:
* The grant row is the right to a window; the size comes from the live tier (DC-058 policy). So an upgrade or downgrade applies at once and what was used stays counted, as DC-058 already tested. Rows record the tier at issue for audit only.
* `anchor_at` never moves. A renewal, upgrade, downgrade, refund and re-buy cannot restart the windows or mint a second allowance.
* No backlog: only the current window is granted, so a restore of an old subscription or a late worker gives nothing for missed months.
* No client input selects a tier, product mapping, window or allowance. The purchase route takes a proof only (existing behavior); tests assert an extra `tier` field gains nothing.

## Acceptance, item by item

| Acceptance item | Evidence (all real runs, scratch PostgreSQL 16) |
|---|---|
| Upgrade produces no duplicate grant | `tests/lifecycle-db` "upgrade Pro to Pro Plus": larger allowance at once, usage kept (3 + 3 = 6), one grant row, transitions `start, upgrade` |
| Downgrade produces no duplicate grant, data kept | "downgrade Pro Plus to Pro": refused when used (4) exceeds the new allowance (3), used stays 4, next window gives a fresh Pro allowance; "downgrade preserves Free data": tasks written under Pro Plus stay readable, Free can still add tasks |
| Annual renewal | "annual renewal extends the period, keeps the anchor and the window": same anchor, same window index, one grant, transitions `start, renewal` |
| Refund | "refund removes access at once; buying again in the same window does not mint a new allowance": Free after refund, resubscribe in the same window refused with `plan_allowance`, 1 grant, used still 6 |
| Grace | "grace keeps access ... recovery restores it without a new grant": metering continues in grace, Free after the grace end, `start, grace, recover`, 1 grant |
| Replay and duplicate callbacks | "replaying a notification, in any order": three concurrent deliveries give `applied, duplicate, duplicate`, one transition, one grant; "out-of-order callbacks" records nothing for a stale event |
| Monthly grant for annual plans exactly once, concurrent workers | "twelve months of grants" (12 windows, 36 worker runs across two pools, exactly 12 rows); "concurrent workers and replicas" (12 workers + 12 reservations at once: 1 grant row, allowance 6 spent exactly once); "a fresh allowance every month" (used up in window 3, available again in window 4) |
| No backlog | "no backlog": a 9-month-old anchor grants only window 9 |
| Both paid tiers request zero ads | "ads: both paid tiers request zero ads" (all four products hold `ad_free`, `mayRequestAds` false, `allows(ad_free)` true; refunded account is Free and may be shown ads; grace still ad-free); `tests/foundation/entitlement-lifecycle.test.ts` (API and mobile rules agree); mobile `model.test.ts` |
| Displayed prices match store data | Mobile `subscription-screens.test.tsx`: Pro Plus monthly and yearly show the store text (`€27,99`, `€259,99`), the four buy buttons exist, USD reference amounts never render, the purchase sends only the product and the proof. Foundation test: the mobile model source contains none of the reference amounts. **Not run: a real store.** See "Not run". |
| Free, Pro, Pro Plus share core features | `tests/foundation/entitlement-lifecycle.test.ts` and the catalog test: both tiers get `ai, voice, ad_free`; Free core routes pass with no subscription |
| Catalog covers both tiers and both periods | Four products x two platforms accepted by `STORE_PRODUCTS`; `catalogGaps` lists what a platform lacks; plan file, API config and mobile `PRODUCT_INFO` cross-checked for key, tier and period |

## Verification run (real results)

| Check | Result |
|---|---|
| `npm run lint` | exit 0 |
| `npm run typecheck` / `typecheck:mobile` | exit 0 / exit 0 |
| `npm run build` | exit 0 (116 schemas, 62 HTTP operations regenerated and committed) |
| `npm run test:startup` | 6 passed |
| `npm run test:compat` / `compat:check` | 27 passed / "Compatibility check passed" |
| `npm run contracts:check` / `test:contracts` | exit 0 / 77 passed |
| `npm run security:scan` | exit 0 |
| `npm test` | 61 files passed, 1 skipped; 1012 tests passed, 3 skipped, 8 todo |
| `npm run test:mobile` | 64 suites, 533 passed, 3 skipped; release script tests 21 passed |
| DB `test:lifecycle:db` (new) | 30 passed (7 added in the review fix) |
| DB `test:entitlements:db` | 55 passed |
| DB `test:usage:db` | 67 passed |
| DB `test:budget:db` | 68 passed on the 2nd and 3rd run. **The 1st run had 1 failure** ("spend invariant under chaos": `timeout exceeded when trying to connect`, a pool connect timeout on a cold container); not reproduced in two reruns. Reported, not hidden. |
| DB `test:referral:db` | 29 passed |
| DB `test:redemption:db` | 65 passed |
| DB `test:revenue:db` | 21 passed |
| DB `test:contracts:db` | 39 checks passed |
| DB `test:deletion:db` | 20 passed (includes schema classification of the two new tables) |
| DB `test:scale:db` | 25 passed |
| DB `test:organizations:db` | 60 passed |
| DB `test:compat:db` | 7 passed |

`docs/evidence/dc002/database.json` was modified by a test run and restored. The throwaway container `planpal-dc066-pg` was removed at the end.

## Not run (do not read these as done)
* **No real Apple or Google sandbox, purchase, restore or device test.** The store is the signed test double from DC-056; these tests prove the server's rules, not store formats. Real store callbacks (for example whether an Apple upgrade arrives as a new transaction on the same `originalTransactionId`, and the exact grace and hold events) must be confirmed in a sandbox before launch.
* No ad network or ad placement exists in the repository; only the gate was built. "Zero ads requested" is proven for the rule, not for a real ad SDK.
* No web paywall exists in `apps/web`; nothing was added there.
* No load test of the grant worker against production-sized data.
* No visual or screenshot review of the mobile screens.

## ASSUMED values (not owner-approved)
* Allowances stay at the DC-058 starting values: Pro 300 AI jobs and 3,600 voice seconds per month; Pro Plus 1,000 AI jobs and 10,800 voice seconds per month (`usage/plan.ts`, overridable with `PLAN_*`). Tests use small values (3/60 and 6/120) that are test-only.
* The same monthly allowance applies to monthly and annual billing of one tier (the requirement says annual plans replenish monthly; it gives no separate annual allowance).
* The headline prices 14.99 / 139.99 / 29.99 / 279.99 are the owner-stated requirement and live as reference data in `config/store-offer-plan.v1.json`; they are never shown to users. Store product ids in tests are test ids. DC-055 store setup is still owner-blocked.
* Window length is one calendar month counted from the anchor (UTC), not 30 days.
* The anchor is derived as "paid period end minus one billing period" from the first observation that carries a period end; no purchase date is available from the store double.

## Open owner decisions
1. **Approve the allowances** (Pro vs Pro Plus, AI jobs and voice seconds) and whether annual billing gets a different monthly allowance.
2. **Window basis:** subscription anniversary (built) or UTC calendar month. The DC-065 money and token ceilings are calendar-month, so a window that straddles two calendar months can meet the ceiling before its allowance. That is the safe direction (cost stays bounded) but may surprise a person late in a month. Aligning the ceilings to windows is a follow-up that touches the DC-065 ledger.
3. **Two store subscriptions on one account** (for example Apple Pro and Google Pro Plus): the higher tier wins; if the winning subscription changes, the window and used count change with it. Decide whether to block the second purchase server-side or accept this.
4. **Refund policy for already-used allowance:** the used count stays (provider cost was incurred) and no new allowance is minted in the same window. Confirm.
5. **Whether to show per-tier allowances on the paywall.** Not done: the numbers are ASSUMED and the usage screen belongs to DC-068.
6. **`STORE_PRODUCTS` default period is monthly.** An annual product listed without `/annual` would be treated as monthly (anchor one month, not one year, before the period end). The startup warning only covers missing products. Decide whether a missing period should refuse startup.

## Operations
See `docs/runbooks/entitlement-lifecycle.md`. In short: set `STORE_PRODUCTS` with `/annual` where it applies; nothing schedules `npm run jobs:entitlements:grants` yet: the lazy grant at first use covers metering, and adding a scheduler (hourly is enough) is a deploy task; rollback needs no data change (nullable columns, new tables only read by this version).

## Files
Source: `apps/api/src/modules/entitlements/{grants,lifecycle,config,service}.ts`, `modules/usage/plan.ts`, `jobs/entitlement-grants.ts`, `jobs/entitlement-reconcile.ts`, `server.ts`, `data/owner-migration.ts`. Contract: `packages/contracts` (definitions, fixture, generated schema) and `docs/architecture/api.yaml`. Mobile: `features/subscription/{model,PlanView}`. Tests: `tests/lifecycle-db`, `tests/foundation/entitlement-lifecycle.test.ts`, mobile model and screen tests, `tests/deletion-db/schema-classification.test.mjs`, `scripts/contracts/test-db.mjs`. CI: `.github/workflows/ci.yml`.
