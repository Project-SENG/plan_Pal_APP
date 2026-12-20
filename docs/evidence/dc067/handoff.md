# DC-067 handoff: verified top-up wallet

```text
Ticket: DC-067 (SCRUM-103). Owner B, reviewer C. Estimate 24 h.
Single final outcome: a durable wallet grants and spends purchased AI/audio credits exactly once.
Based on main with DC-065 (PR #90, migration 017) merged. Migration: db/migrations/020_dc067_topup_wallet.sql (018 is DC-072, 019 is DC-066 in PR #94).
```

## What was built

* `wallet_purchases` (one row per verified purchase, digest only), `wallet_events`, `wallet_refund_notices`, view `wallet_ledger` (credit grant, debit, revoke).
* `TopUpService` (verify with the store adapter, bind to the account, grant once, refund, reconcile), `TopUpAdapter` interface and a signed test double.
* Routes `getWallet`, `submitTopUpPurchase`; webhook dispatch; `jobs:wallet:reconcile`; contracts regenerated (120 schemas, 64 operations).
* DC-058 `grantWallet`/`refundWallet` now share transaction-level helpers. The spend order is documented and tested.

## Acceptance, with the test that proves it (`npm run test:wallet:db`, 28 tests on PostgreSQL, two replicas)

| Criterion | Test |
|---|---|
| Duplicate callbacks grant once | "twenty simultaneous callbacks ... grant once", "a repeat of the same proof adds nothing" |
| Concurrent debits never overdraw | "thirty simultaneous spends over two replicas never go below zero" |
| Reinstall retains the balance | "keeps the balance across a reinstall" |
| Revoked unused credits are removed | "revoke the units still unused and keep the ones already used"; early refund; reconcile |
| Daily caps still block paid-wallet spending | "the daily money ceiling still blocks paid-wallet spending" |
| Signed verification, account binding | forged/unknown/canceled proof; binding token tests; purchase cannot move accounts |
| Consume/acknowledge by lifecycle | "Google is consumed by the server once; Apple is finished by the app"; failed consume retried |
| Explicit spend order | "uses the plan allowance first", "spends the wallet that expires soonest first", background never spends |
| Ledger adds up | "lists credit_grant, debit and revoke entries that add up to the balance" |
| Erasure | "removes the wallet, its purchase records and its ledger entries" |

## Local checks before push

build, typecheck, lint, `contracts:check`, `npm test` (978 passed), DB suites: wallet 28, budget 68, usage 67, entitlements 55, redemption 65, referral 29, deletion 20, scale 25, compat 7, identity 35, security 5, organizations 60, revenue 21, contracts 39 checks.

## Needs the owner / not proven

* Real Apple and Google store adapters and credentials (only the signed test double is exercised).
* Pack sizes, product ids and prices (`STORE_TOPUPS`; none built in).
* Migration number: this one is 020 because 018 is DC-072 (merged) and 019 is DC-066 (PR #94). Nothing else refers to the number except the list in `scripts/contracts/test-db.mjs`.
