# DC-071 handoff: organization budgets and privacy enforcement

Single outcome: institutional AI spend is isolated from personal spend and from member task content.
Owner B, reviewer C. Dependencies DC-065 (budget ledger), DC-069 (organization identity and seats), DC-070 (organization contracts), all merged.
Operations notes: `docs/runbooks/organization-budgets.md`.

**Every cap and price is ASSUMED. Nothing in this change is an approved price or allowance.** There is no default cap: an organization with no `org_budgets` row has no funded AI.

## What was built

* **Migration `022_dc071_org_budgets.sql`** (021 is left free for DC-073): `org_budgets` (caps, funding state), `org_budget_seats` (pseudonymous seat per person per
  organization), `org_budget_period` and `org_budget_seat_period` (counters), `org_budget_reservation` (organization side of one reservation), `org_budget_spend`
  (append-only, no person, no text, no foreign keys so it outlives the account), the advisory lock function `dc071_lock_org`, and the erasure trigger that gives an open
  reservation back. It widens `budget_reservation.class` to admit `org` (needs `DROP CONSTRAINT`, so it carries `-- contract-approved: DC-071`, the same case as DC-056 / migration 011; reviewer to confirm).
* **One reservation transaction.** `UsageGovernor.reserve` takes a new `organizationId`. `BudgetLedger.take` runs the organization step first (`usage/org-budget.ts`):
  organization lock, active-seat check (share lock on the membership row), budget and suspension check, seat, then org day, org month, seat day, seat month, money and tokens,
  each one conditional upsert. The rest of the DC-065 reservation (request windows, owner day slot, global day) follows in the same transaction and savepoint. No parallel ledger.
* **Isolation.** Class `org` skips `plan.take` (no plan, no wallet, no allowance), books no personal money, tokens or month row, and `#ticketOf` gives a reconciled org reservation no plan hold.
  A refusal never falls back. A personal call (no funding context) never reaches the organization code.
* **Explicit funding context.** Commands: `funding_organization_id` in the body of `POST /commands/interpret`. Voice: `x-funding-organization` header (multipart has no JSON body; not in the contract).
  A non-uuid is a 422, never ignored. A funded call skips the personal-plan gate; the reservation checks membership and caps.
* **Suspension.** `org_budgets.funding_state = 'suspended'` or a DC-070 contract in `pending`, `suspended` or `expired` refuses new funded calls with `403 ORG_FUNDING_SUSPENDED`. In-flight reservations settle or reconcile as before.
* **Departure.** The membership row is the live link, so leaving, removal and erasure end funded AI at once. Private tasks and Free basic access are untouched. A rejoin gets the same seat (caps do not reset).
* **Reporting.** `GET /organizations/{id}/budget` and `/budget/export` (owner, admin, billing), `GET /organizations/{id}/budget/me` (own seat), `PUT /finance/organizations/{id}/budget` (finance operators, same list as DC-070).
  Permissions added to the DC-069 matrix: `funding.use`, `budget.read`, `budget.self`. Seats appear as `Seat N`; no person id, no text.
* **Contracts** (`definitions.mjs`, examples, regenerated `contracts.schema.json`, `api.yaml`, `endpoint-inventory.md` by `npm run build`): 4 operations, 12 schemas, `funding_organization_id` on `CommandInterpret`, error code `ORG_FUNDING_SUSPENDED` (403).
* **Verification helper.** `verifyLedger` also compares organization and seat counters with open reservations plus spend entries, and excludes `org` reservations from the personal owner counters.
* **Deletion classification** (`tests/deletion-db/schema-classification.test.mjs`): `org_budgets`, `org_budget_period`, `org_budget_seat_period`, `org_budget_reservation` exempt; `org_budget_seats.user_id` cascades to NULL; `org_budget_spend` retained with a frozen column list.

## Requirement to test (`tests/org-budgets-db`, 42 tests)

| Requirement | Test |
|---|---|
| Two members cannot overdraw (concurrent, several rounds, both replicas) | `budgets.test.mjs` "exactly the affordable calls win, over several rounds…" (6 rounds, 12 attempts each), token-cap variant, refusal leaves no counter |
| Per-seat cap, aggregate cap | "a seat stops at its own cap…", seat month and token caps, "the aggregate cap binds even when…" |
| Funding context required, membership checked | "explicit funding context" (non-member, no budget, malformed id, other organization, personal call never charges the organization) |
| No personal-wallet or personal-allowance fallback | "no fallback…" (Pro plan and wallet untouched on every refusal, on admission and on reconcile; Free member can use the org budget; org use does not eat the personal day ceiling) |
| Suspension blocks, reinstate works | "suspension" (funding state and every DC-070 contract state) and the finance route test |
| Departure preserves private tasks and stops org AI | "departure" (service level, race with a removal, rejoin, join elsewhere) and `http.test.mjs` "departure keeps private tasks and Free basic access…" |
| Free basic access survives | same HTTP test (task read and create after leaving), "a Free member can use the organization budget", "Free stays Free" after joining elsewhere |
| Aggregate export has no task text | `http.test.mjs` "scans every response and every organization table for task titles, notes, command text and account ids" |
| Non-admin cannot read the report, a member reads only its seat | "aggregate report: access control" |
| Account erasure | "account erasure" and the DC-040 classification suite |
| Idempotency, immutability, reconcile, timeout | settle twice, duplicate operation id, `PE411` on update, timeout then reconcile |
| No deadlock | mixed reservations, settlements, removals and finance edits at once |
| Schema privacy | no person, text or content column in any `org_budget*` table; `user_id` only on the seat table |

## Verification run (PostgreSQL 16 container, loopback only)

| Command | Exit | Result |
|---|---|---|
| `npm run lint` | 0 | clean |
| `npm run typecheck` | 0 | clean |
| `npm run build` | 0 | regenerated files committed, `git status` clean afterwards |
| `npm run compat:check` | 0 | passed |
| `npm run contracts:check` | 0 | passed |
| `npm run test:contracts` | 0 | 89 passed |
| `npm run security:scan` | 0 | passed |
| `npm test` | 0 | 64 files, 1,085 passed (root, no `apps/mobile` import) |
| `npm run test:org-budgets:db` | 0 | 42 passed (3 consecutive runs) |
| `test:organizations:db` | 0 | 60 passed |
| `test:budget:db` | 0 | 68 passed |
| `test:usage:db` | 0 | 67 passed |
| `test:wallet:db` | 0 | 28 passed |
| `test:entitlements:db` | 0 | 55 passed |
| `test:lifecycle:db` | 0 | 30 passed |
| `test:contracts:db` | 0 | 39 checks passed (`dc002/database.json` restored) |
| `test:deletion:db` | 0 | 20 passed |
| `test:scale:db` | 0 | 25 passed |
| `test:security:db` | 0 | 5 passed |
| `test:redemption:db` | 0 | 65 passed |
| `test:referral:db` | 0 | 29 passed |
| `test:revenue:db` | 0 | 21 passed |
| `test:compat:db` | 0 | 7 passed |
| `test:templates:db` | 0 | 14 passed |

## Open owner decisions

1. The real caps per organization (money and tokens, day and month, aggregate and seat) and their approval (`org_budgets.approved`). Nothing reads `approved` at reservation time yet.
2. Whether an organization with no DC-070 contract (`none`) may be funded when finance has set a budget row. Today it may. (`CONTRACT_STATES_THAT_BLOCK_FUNDING`.)
3. Whether seat caps may differ per seat (today one pair of seat caps for every seat).
4. Who may read the aggregate report: today owner, admin and billing. A different audience is one line in `permissions.ts`. Per-seat daily rows use pseudonymous labels, but in a small organization an admin can still tell who is who; decide whether per-seat rows are shown below a minimum organization size.
5. Review of the `contract-approved: DC-071` marker (widening `budget_reservation.class`).

## What is NOT done

* No mobile or web UI for choosing a funding organization or showing the seat budget. The mobile app does not send a funding context yet, so nothing is funded until a client does.
* The voice funding header is not in the OpenAPI contract (multipart).
* No audit row for finance cap changes (`organization_contract_audit` has a fixed action list; extending it was left out). Changes are visible through `org_budgets.updated_at` only.
* No alert on organization caps nearing their limit (the `near` metric covers the personal ceilings only).
* Provider overrun: a call is reserved at its worst case, but if the provider reports more tokens than the estimate the extra is booked as spent (the spend already happened, as in DC-065). A cap can therefore be passed by at most one call's overrun.
* Funded calls for one organization are serialized by the advisory lock until their transaction ends. Measured under the 1 s pool connection timeout, about 16 simultaneous funded calls on one organization queue safely; a much larger burst on one organization can see `timeout exceeded when trying to connect` on the callers that queue longest (an infrastructure error, nothing charged). If a real institution needs more, the lock can be narrowed to the cap check only.
* Reservations of an erased account release the organization counters, but the global DC-065 day counter is not corrected by a raw `DELETE FROM user_profiles` (an existing property of the ledger, not introduced here).
* Not run: mobile tests, e2e (Playwright), `npm run verify` as a whole.
