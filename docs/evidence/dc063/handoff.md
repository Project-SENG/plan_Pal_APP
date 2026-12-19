# DC-063 handoff: revenue reconciliation and contribution reporting

Owner B, built by C with B's agreement, reviewer A. Stacked on DC-060 (PR #84, `c-dc-060`). Depends on DC-048, DC-056, DC-059 (in `main`), DC-060 (#84), DC-058 (#83) and DC-062 (#85).

**Honest scope: PARTIAL.** The import, reconciliation, report, scenarios, access control and audit are built and tested on real PostgreSQL with **fixture data only**. No real store report, ad network report or bill has been imported, so no real revenue figure exists yet. The AI cost uses the DC-048 price book, which still holds ASSUMED prices.

## What is built

| Area | State |
|---|---|
| Store revenue: gross apart from tax, fees, refunds and proceeds | **Built.** Per currency and product. Refunds never exceed the transaction they refund. Missing figures show as `unknown`. |
| No double counting | **Built.** Store transactions keyed by digest; ad days replaced on re-import; bill lines keyed by their reference; a file is imported whole or not at all. |
| Ad revenue realized only when finalized | **Built.** Estimates are shown apart. |
| Costs | **Built.** Bills by category; AI provider cost from DC-048 metering (refused as a bill, so not counted twice), flagged ASSUMED. |
| Referral discounts given | **Built** from consumed DC-060 redemptions. |
| Entitlement and active-account counts | **Built** (counts only; no owner leaves the database). |
| Contribution | **Built** per currency; `unknown` when proceeds or finalized ad earnings are missing; currencies never added. |
| Scenarios: 1% conversion, zero ads, 30% referral cap, combined | **Built.** Measured inputs only; a missing input makes the scenario `unknown`. |
| Access and audit | **Built.** `REVENUE_OPERATORS` allow-list; every import, report and refusal audited (counts and periods, no amounts). No HTTP endpoint. |
| Ad revenue never increases quotas | **Built and tested:** no API code outside the revenue module reads its tables; the module writes only its own tables. |
| Privacy | No owner id, e-mail, receipt or raw store id in any revenue table (tested); store ids stored as SHA-256. |

## Files

- `db/migrations/014_dc063_revenue_reporting.sql`: `revenue_store_transactions`, `revenue_ad_days`, `revenue_costs`, `revenue_audit`
- `apps/api/src/modules/revenue/`: `access.ts`, `importers.ts`, `report.ts`, `scenarios.ts`
- `scripts/revenue/revenue.mjs`: `npm run revenue -- <import-store|import-ads|import-costs|report>`
- `tests/revenue-db/revenue.test.mjs` (`npm run test:revenue:db`, CI step added) and `tests/foundation/revenue.test.ts`
- `docs/runbooks/revenue-reporting.md`, `.env.example` (`REVENUE_OPERATORS`)
- Classification (`tests/deletion-db/schema-classification.test.mjs`: retained, no owner id) and `scripts/contracts/test-db.mjs`

## Migration number

014. DC-058 (#83) must be renumbered to 013 after DC-060 (#84, 012) merges. Merge order: #84, then #83, then this PR.

## Decisions that need the owner

1. Who is on `REVENUE_OPERATORS`.
2. Converting the stores' and ad network's own exports into the layouts in the runbook (manual for now; no store or AdMob API connection is built).
3. Replace the ASSUMED AI prices (DC-048) before AI cost is used for a decision.
