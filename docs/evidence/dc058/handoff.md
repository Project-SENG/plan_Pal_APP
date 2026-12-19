# DC-058 handoff: plan-aware metering

```text
Ticket: DC-058 / SCRUM-93. Owner C (handed over by B), reviewer A. Estimate 14 h.
Single final outcome: AI/voice paid-tier quotas are enforced consistently without losing user work.
Base: branch arda-dc-056 at 635b684 (DC-056, PR #77, now merged), then main merged in at 2f0559f (19 December).
Branch: c-dc-058, PR #83. DC-060 (main) uses 012, so this migration is 013.
Migration: db/migrations/013_dc058_plan_metering.sql (new tables only).
```

## Status

**Built and tested on PostgreSQL. Not closable yet:**
* the paid allowances are ASSUMED starting values (an owner decision);
* bought units (wallets) cannot be sold yet: there is no consumable store product (DC-055) and no verifying adapter (DC-056).

## What was built

* **Free core and paid provider authorization are separate.**
  * Core (tasks, lists, sync, manual and automatic planning) never reads plan data.
  * Provider work (commands, voice, classification) needs a plan with allowance left, bought units, or a funded test account. Otherwise it is refused before the provider is called.
* **Atomic counters, one per account, unit and period.** The increment is conditional (`used + n <= allowance` in one statement). It runs inside DC-048's reservation transaction, so a refusal also returns the DC-048 counters taken in that transaction. Units:
  * `ai_job`: commands and classification;
  * `audio_second`: voice.
* **Periods and resets:** calendar months in UTC, by the database clock.
* **Upgrade and downgrade.** The allowance is read from the current plan at each request, so a change takes effect at once. Used units stay counted.
* **Refund and expiry.** A store refund, expiry or billing hold makes the account Free at once (DC-056 rule). No data is deleted.
* **Customer-credit refund rule.** A failed provider call (timeout, error, no output) releases the customer's units. DC-048 still meters the provider cost, so the incurred cost is preserved. A ledger row per reservation (unique operation id) makes the release happen exactly once.
* **Purchased wallets grant only their paid units:**
  * one grant per purchase (SHA-256 digest);
  * never below zero;
  * spent after the plan allowance, only for actions the person takes;
  * AI units do not open voice;
  * background classification never spends them;
  * a store refund revokes unused units and keeps used ones used.
* **Clear exhaustion reasons:** `429 QUOTA_EXHAUSTED` with a distinct message for each of `free_plan`, `plan_allowance` and `wallet_empty`. `plan_allowance` also sets `reset_at` (the next period start) and `Retry-After`. `reset_at` already existed as an optional field of the DC-002 error envelope, so the contract is unchanged (`contracts:check`, `compat:check` pass).
* **Funded test accounts (allow-list)** keep the DC-048 daily limits only, as before.

## Changed files

| Path | Change |
|---|---|
| `db/migrations/013_dc058_plan_metering.sql` | `plan_usage`, `usage_wallets`, `plan_usage_ledger` |
| `apps/api/src/modules/usage/plan.ts` | new: plan meter, policy, wallets, summary |
| `apps/api/src/modules/usage/governor.ts` | plan step inside `reserve`; `settle(ticket, actual, delivered)`; plan refusal messages |
| `apps/api/src/modules/entitlements/gate.ts` | bought units also open the gate, for their capability only |
| `apps/api/src/modules/commands/route.ts`, `transcription/route.ts`, `jobs/worker.ts` | pass "funded" and "background"; settle with "delivered" |
| `apps/api/src/modules/domain/http.ts`, `app.ts` | optional `resetAt` → `reset_at` in the error envelope |
| `apps/api/src/server.ts`, `jobs/classification-worker.ts` | create the plan meter from `PLAN_*` |
| `apps/api/src/data/owner-migration.ts` | the three tables move with an owner (DC-046) |
| `tests/deletion-db/schema-classification.test.mjs` | the three tables are erased with the account (DC-040) |
| `scripts/contracts/test-db.mjs` | migration list: main's 012 (DC-060), then 013 (DC-058) |
| `tests/usage-db/plan.test.mjs` | 21 new tests |
| `tests/usage-db/plan-routes.test.mjs` | 12 new tests (review): release and wallet gate through the real routes and the job worker |
| `docs/runbooks/plan-metering.md`, `.env.example`, `docs/handoff/manifest.json` | operator documentation, settings, manifest entry |

## Acceptance evidence

| Requirement | Test (`tests/usage-db/plan.test.mjs`) |
|---|---|
| Free manual allowed | "Free: manual work allowed, provider denied…": task create 201, list 200 |
| Free provider denied | same test: 429 QUOTA_EXHAUSTED, provider never called, no usage rows, no ledger rows |
| Paid core allowed | "Paid: manual work allowed and uncounted…": 5 task creates, plan counter stays 0 |
| Paid provider metered | same test: 200, plan counter 1, ledger `committed`, DC-048 usage row |
| Parallel requests cannot bypass quotas | 40 parallel reservations on two replicas → exactly 3 (the allowance); voice: 20 parallel × 7 s → 8 (56 of 60 s) |
| Refunds change access correctly | subscription `refunded` → `free_plan` at once; period over without notice → Free; wallet refund revokes 3 unused, keeps 2 used, closes the gate |
| Existing data retained | after refund: usage history kept; core still works after exhaustion (task create 201) |
| Manual paths usable | exhausted plan: task create still 201 |
| Wallets grant only paid units | 3 bought → exactly 3 of 20 parallel on two replicas; replayed grant adds nothing; AI units do not open voice; classification does not spend them; one purchase, one account |
| Upgrade / downgrade | Pro 3 used → Pro Plus admits 3 more → back to Pro refused, 6 stay counted |
| Periods / resets | month turned → new period starts at 0, old one keeps 3 |
| Customer credit, cost preserved | failed call → plan counter back to 0, ledger `released`, usage_events keep the cost; repeat settle changes nothing |
| Clear exhaustion reasons | 429 with "this month's … allowance", `reset_at` = next month start (UTC), `Retry-After` > 0 |

**Mutation checks** (code broken on purpose, then restored), all caught:

| Code broken on purpose | Tests failed |
|---|---|
| Allowance check removed from the counter update | 6 |
| Background work allowed to spend bought units | 1 |
| Failed calls not released | 1 |

## Checks run (PostgreSQL 16.15, Node 24.24.0, Linux)

| Command | Result |
|---|---|
| `npm run lint`, `npm run typecheck`, `npm run build` | pass |
| `npm test` | 935 passed, 3 skipped |
| `npm run compat:check`, `contracts:check` | pass (expand-only; contract unchanged) |
| `npm run test:contracts` | 53 passed |
| `npm run test:startup` | 6 passed |
| `npm run security:scan` | 0 findings |
| `npm run test:usage:db` | 55 passed (34 existing + 21 new) |
| `test:contracts:db` | 39 checks |
| `test:jobs:db` 31, `test:compat:db` 7, `test:identity:db` 35, `test:profile:db` 13, `test:tasks:db` 12, `test:availability:db` 6, `test:planner:db` 7, `test:apply:db` 21, `test:commands:db` 17, `test:deletion:db` 19, `test:schedule:db` 7, `test:classification:db` 23, `test:security:db` 5, `test:consent:db` 9, `test:scale:db` 24, `test:referral:db` 29, `test:entitlements:db` 55 | all pass |

Not run: `test:e2e` (browser) and the mobile checks. No web or mobile code changed.

## Review fixes (reviewer A, 19 December)

Arda's review (CHANGES_REQUESTED at 0320ccc) found three blocking gaps. All three are fixed on this branch:

1. **Migration clash with DC-060.**
   * `main` got `012_dc060_referral_redemption.sql` (#84), so this migration is renamed to `013_dc058_plan_metering.sql` (content unchanged).
   * `scripts/contracts/test-db.mjs` expects 012 (DC-060), then 013.
   * PR #87 also uses 013: whichever of #83 and #87 merges second moves to 014.
2. **Release at the route level.** `tests/usage-db/plan-routes.test.mjs` sends real requests to:
   * `/commands/interpret`, when the provider times out, returns an error or throws;
   * the voice route, when the provider times out or returns an error;
   * the job worker (`runNext`), when the extractor throws.

   Each case checks the status code, that the plan counter is back to 0, that the ledger row is `released`, and that the `usage_events` cost rows are kept. Three control tests check that a delivered result stays `committed`.
3. **Wallet gate at the route level.**
   * A Free account with bought AI units passes `/commands/interpret`, and the units come out of the wallet. When the wallet is empty, the route refuses again.
   * Bought AI units do not open voice: 429 before any provider call, and nothing is spent.
   * Bought voice seconds open the voice route.

**Mutation checks on the new tests** (each change undone after the run). All were caught:

| Code broken on purpose | Tests failed |
|---|---|
| `commands/route.ts`: `delivered = true` | 2 |
| `commands/route.ts`: settle always as delivered | 3 |
| `transcription/route.ts`: settle always as delivered | 2 |
| `jobs/worker.ts`: settle always as delivered | 1 |
| `entitlements/gate.ts`: wallets ignored | 2 |
| `entitlements/gate.ts`: any wallet opens any capability | 1 |

**Checks after the fixes:** Windows 11, Node 24, PostgreSQL 18, local. The results are in the PR #83 review comment.

## Limits and open items

1. **Allowances are ASSUMED** (Pro 300 AI / 60 min voice, Pro Plus 1,000 / 180 min a month).
   * The owner must set `PLAN_*` from approved unit economics (DC-048, DC-065).
   * The values must match the paywall text (DC-057 `PLAN_PAL_PRO_PLUS_LIMITS`).
2. **Bought units are not sold yet.**
   * The ledger, grant, refund and spending are built and tested.
   * Selling them needs DC-055 consumable products and DC-056 adapter support, then calls to `grantWallet`/`refundWallet` from verified purchase and refund events.
3. **A reservation is taken whole from one source** (plan or one wallet), not split across them. With a small remainder in each, a long recording can be refused even though the two together would cover it.
4. **Periods are calendar months (UTC), not store billing cycles.** A subscriber who starts on the 28th gets a fresh month on the 1st. Store-cycle periods would need the store period start from DC-056.
5. **Crash between reserve and settle:** the units stay counted, which is the safe side. The runbook gives the query to find such reservations.
6. **No usage screen yet.** `PlanMeter.summary` has the numbers; a route would be a contract addition (DC-057/DC-061).
7. Terraform wiring for `PLAN_*` is a follow-up with the other entitlement settings (DC-030/DC-044).

No secret, key or purchase token is in this change or this handoff.
