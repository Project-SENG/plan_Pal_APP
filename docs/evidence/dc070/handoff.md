# DC-070 handoff: institutional administration and contract lifecycle

Owner A (built by C on A's behalf), reviewer C. Stacked on DC-069 (`c-dc-069`, not yet merged): this branch contains that commit plus one for DC-070. Merge DC-069 first.

**Scope: complete in code.** Contracts, invoice claims, finance operator controls with audit, grace and suspension, seat ceiling, and web screens for organization setup, invitations, roles, seats, contract and invoices. Items the ticket leaves to the owner are covered by a labelled **simulated** stand-in: the contract policy (`docs/evidence/dc070/simulated/contract-policy.json`). Credentials stay outside source: the only configuration is `FINANCE_OPERATOR_IDS`.

## Acceptance evidence

| Acceptance | Test | Result |
| --- | --- | --- |
| Unpaid client claims cannot activate a contract | `tests/organizations-db/contracts.test.mjs` (42 tests in the suite, two replica pools): claim keeps `pending`; owner, admin, billing and strangers get 404 on every finance route; new members refused 409 `CONTRACT_INACTIVE`; only operator verification activates; double and concurrent decisions: one wins | pass |
| Billing role cannot read private tasks | billing reads contract and claims; a member's task is 404 for owner, admin and billing and absent from lists; foundation tests scan the module and the web screens for task endpoints | pass |
| Seat changes respect contract quantity | limit above quantity refused; finance cannot lower quantity below seated members; lowering the quantity lowers the limit; last-seat race with 6 acceptances over 2 replicas fills exactly the quantity | pass |
| Expiry and grace appear accurately | `days_to_end`/`days_to_grace_end` (11 and 25 for a term 10 days and 1 hour out), grace after the end date, expired after grace, zero grace days, renewal needs new terms and a verified invoice; web wording tested for every state | pass |

Also: every finance decision audited and append-only (including after the operator's erasure); erasure classification for the three new tables; contracts regenerated (109 schemas, 59 operations); web screens follow the API permission matrix (`tests/foundation/institution.test.ts` compares them role by role).

## Files

`db/migrations/014_dc070_contracts.sql`, `apps/api/src/modules/organizations/{contracts,contract-route}.ts` (+ permissions, service error mapping), `apps/api/src/{app,server}.ts`, contract files, `apps/web/src/features/institution/*`, `RoutePage.tsx`, `tests/organizations-db/contracts.test.mjs`, `tests/foundation/institution.test.ts`, classification and hardening tests, `.env.example`, `docs/runbooks/institution-contracts.md`.

Reviewer notes: migration 014 replaces two DC-069 trigger functions (`CREATE OR REPLACE`, no drops). The finance routes answer 404 to non-operators on purpose. Web screens are not yet covered by an end-to-end browser test.
