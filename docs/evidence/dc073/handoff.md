# DC-073 handoff: paid template ownership and restore

```text
Ticket: DC-073. Owner B, reviewer C. Estimate 16 h.
Single final outcome: verified purchases unlock persistent template-pack ownership across supported account devices.
Based on main 8bb520c (DC-056, DC-066, DC-067, DC-072 merged). Migration: db/migrations/021_dc073_template_ownership.sql.
Branch arda-dc-073, local commits only, nothing pushed.
```

## What was built

* Migration 021: `template_pack_ownership` (one row per account and pack: owned or revoked), `template_pack_purchases` (one row per verified purchase, SHA-256 digest only),
  `template_pack_events` (idempotency of store notifications), `template_pack_refund_notices` (refund before bind).
* `apps/api/src/modules/template-packs/`: `TemplatePackService` (verify with the store adapter, bind to the account with the DC-056 binding token, unlock once, refund, restore,
  reconcile), `PackAdapter` interface (same shape and rules as DC-067's `TopUpAdapter`, built on the DC-056 `StoreUnavailableError` and binding token), signed test double,
  `STORE_TEMPLATE_PACKS` parser (nothing built in; startup refuses unknown or free packs), the one disclosure text, routes.
* API (contracts regenerated with `npm run build`, 139 schemas, 73 operations): `GET /template-packs`, `POST /template-packs/purchases`, `POST /template-packs/restore`,
  new error code `403 TEMPLATE_PACK_NOT_OWNED`; `GET /templates` carries `ai_allowance_notice`. Webhook order: top-up refund, pack refund, subscription event.
* DC-072 import path: a paid pack is `locked` unless the account owns it (a plan does not unlock it any more; before this ticket it returned 429 for accounts without a plan).
  A revoked or never-bought pack is refused with 403 `TEMPLATE_PACK_NOT_OWNED` before anything is written. Existing tasks and import records are untouched. Free packs unchanged.
* `npm run jobs:template-packs:reconcile`, owner-move and account-deletion classification of the new tables, CI step `test:templates-ownership:db` (next to the wallet step).
* Web: minimal copy only (paid pack tag, not-owned message). No purchase or restore screen, and no mobile change.
* Docs: `docs/runbooks/template-ownership.md` (config, restore, revocation, operator checks, ASSUMED values), `docs/runbooks/templates.md` paid-pack paragraph updated.

## Acceptance, with the test that proves it (`npm run test:templates-ownership:db`, 23 tests on PostgreSQL, two replicas)

| Criterion | Test |
|---|---|
| Restore unlocks owned packs | "restore re-verifies the store proofs and unlocks every pack ...", "a verified purchase unlocks ... another device and another replica see it", "restore skips a forged proof ..." |
| Forged receipt fails | "every forged or unusable proof is refused ..." (ten kinds, no row written), forged notification refused, unknown product, wrong binding |
| Refund blocks new imports, keeps tasks | "a refund blocks new imports of the pack and keeps every task already imported" (edited task and import row identical after the refund) |
| Duplicate notifications, one entitlement | "the same proof sent again ...", "twelve identical purchases racing ...", "a notification repeated, replayed and racing revokes once", refund racing the purchase |
| Account conflict | "a purchase bound to another account is refused and never moved", restore variant |
| Revoked then bought again | "a new purchase unlocks the pack again; a replay of the refunded purchase does not" |
| Deletion | "erasing the account erases its ownership and purchase rows"; `tests/deletion-db/schema-classification.test.mjs` classifies all four tables |
| AI allowance separate | "a pack purchase gives no AI units and a plan or bought units do not unlock a pack"; the notice is in every answer; `tests/foundation/template-packs-config.test.ts` checks the runbook quotes it |

Config parsing and the store double are unit tested in `tests/foundation/template-packs-config.test.ts` (22 tests with the web mapping test file).

## Tests run (local, PostgreSQL 16 container, two replicas where the suite uses them)

lint, typecheck, build (only the expected generated files changed), compat:check, contracts:check, test:contracts (88), security:scan, `npm test` (1047 passed, 3 skipped, 8 todo),
templates:db 14, templates-ownership:db 23, wallet 28, lifecycle 30, entitlements 55, budget 68, usage 67, contracts:db 39 checks, organizations 60, deletion 20, scale 25,
security 5, redemption 65, referral 29, revenue 21, compat 7. All exit 0.

## Open owner decisions

* Store product ids and prices per pack (DC-055). The shipped catalog has no paid pack, so nothing can be sold yet. Which pack is first is a content decision.
* Whether a purchase should ever be transferable between accounts (not built: refused by design).
* Family sharing, and what to do with a double purchase on two stores (today: one entitlement, refund is a store matter).
* Restore limit (ten proofs) and refund lookback and retention (72 h, 180 days) are copied from DC-056/DC-067 assumptions.

## Not done

* No real Apple or Google adapter (needs the owner's store credentials and sandbox). Only the signed test double is proven; real proof and notification formats are unverified.
* No mobile or web purchase / restore screen, and no price display.
* DC-072's earlier behavior (a paid plan unlocks a paid pack) was replaced on purpose; the templates-db test and the web wording were updated to match.
* Lock order: a refund notification locks the purchase owner's profile first, like purchase and restore, so a restore racing the refund of one of two purchases of the same pack no longer deadlocks (a regression test runs 60 racing rounds).
