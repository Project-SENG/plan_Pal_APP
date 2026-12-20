# Pro, Pro Plus and annual entitlement lifecycle: operator guide (DC-066)

Owner of this area: B. Reviewer: C. Builds on DC-056 (entitlements), DC-058 (plan metering), DC-065 (budget ledger).
Every price, allowance and product id below that the owner has not approved is **ASSUMED**.

## What is decided where
- **Server only.** The tier comes from a verified store subscription (DC-056). No request field names a tier, a window or an allowance. `STORE_PRODUCTS` (server setting) maps a store product id to a tier and a billing period.
- **Pro and Pro Plus share the core capabilities** (AI, voice, ad-free). They differ only in the monthly allowance (`PLAN_*` settings, ASSUMED starting values in `usage/plan.ts`). Monthly and annual billing of one tier grant the same capabilities and the same monthly allowance.
- **Free** is the absence of a paid subscription. Tasks, sync and deterministic planning never read any of these tables.

## Settings
`STORE_PRODUCTS` entries are `platform:productId=tier` with an optional billing period: `apple:planpal.pro-plus.annual=pro_plus/annual`.
An entry without `/period` is read as **monthly**, so every annual product **must** say `/annual`. A bad value stops startup and names only `STORE_PRODUCTS`.
With `ENTITLEMENTS_ENABLED=true`, startup logs `entitlement_catalog_gap` (platform and missing tier/period names only) for any platform that lacks one of the four approved products. It is a warning, not a stop, because store setup (DC-055) is owner-blocked.

## Monthly anniversary windows (the "monthly replenishment")
- Each subscription has an `anchor_at`: the start of the first paid period the server saw (`period_end` minus one month or one year). It is set once and never moves, so a renewal, an upgrade or a downgrade does not restart the windows.
- Window `k` runs from `anchor + k months` to `anchor + (k+1) months` (UTC, counted from the anchor, so an anchor on the 31st gives the 28th or 29th in February and the 31st again in March).
- A monthly plan has one window per paid period. An annual plan has twelve, so the allowance replenishes every month of the year.
- `entitlement_grants` has one row per subscription per window. The primary key makes the grant exactly once, whatever the number of workers, replicas or replayed callbacks. Only the window that is current by the database clock is ever granted: no backlog.
- Metering (`PlanMeter.take`) grants lazily at first use, so a paying person never waits for a worker. The worker keeps the table complete: `npm run jobs:entitlements:grants` (idempotent, any schedule, any number of copies; hourly is enough). **Nothing schedules this job today.** The lazy grant at first use covers metering, so no one is blocked; running a scheduler is a deploy task.
- A subscription without an anchor (a row written before DC-066) is metered in the DC-058 calendar month and gets no grant rows. If an event later gives it an anchor, the running calendar-month counter keeps counting until it ends.
- The monthly counter belongs to the owner. `plan_usage` has one running row per owner and unit; a new or different `subscription_ref` (a Google re-buy has a new purchase token), a store switch, a refund and re-buy, an upgrade or a downgrade inside that window keep the same used count. A new row opens only when no running row exists. The new subscription's own `entitlement_grants` row is still written once.

## Plan transitions (authoritative, store-driven)
Written to `entitlement_transitions`, one row per store event: `start`, `renewal`, `upgrade`, `downgrade`, `cancel`, `resume`, `grace`, `recover`, `hold`, `refund`, `expire`.
- **Upgrade / downgrade:** the new tier's allowance applies at once, what was already used in the window stays counted (it never goes below zero; a downgrade below the used amount refuses until the next window). No new grant, no reset.
- **Refund:** access ends at once. The window row stays. Buying again in the same window finds the row and used count: no second allowance.
- **Grace:** access and metering continue in the same window until the grace end; after it the account is Free. A later recovery event restores access with no new grant.
- **Replay and out-of-order events:** `store_events` (DC-056) deduplicates and orders them; a duplicate or stale event records no transition.

## Ads
Pro and Pro Plus both hold `ad_free`. `mayRequestAds` (API, `lifecycle.ts`) and `mayRequestAds` (mobile, `subscription/model.ts`) are the single rule: only a verified Free view may ask for an ad; an unknown entitlement asks for none. **No ad SDK or ad placement exists in this repository**; this ticket supplies the gate any future placement must call.

## Known limits (open owner decisions are listed in docs/evidence/dc066/handoff.md)
- Two live store subscriptions on one account (for example Apple Pro and Google Pro Plus) are not additive: the higher tier is used, with a stable tie-break. If the chosen subscription changes, the running metering window and its used count stay; the new subscription's own window starts only after the running one ends.
- The DC-065 money and token ceilings are per UTC calendar month, while allowance windows follow the anniversary. A window that straddles two calendar months can meet a ceiling earlier than its allowance. The ceiling is the safe direction (cost stays bounded).
- Paywall prices are the store's own localized text. The USD reference prices live only in `config/store-offer-plan.v1.json`.

## Operations
- Rollback of a bad deploy needs no data change: the new columns are nullable and the new tables are only read by this version.
- To inspect an account: `SELECT * FROM entitlement_grants WHERE owner_id = $1 ORDER BY window_start DESC;` and the same on `entitlement_transitions`.
