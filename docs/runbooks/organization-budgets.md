# Organization budgets and privacy enforcement (DC-071)

Institutional AI spend is paid by the organization, counted apart from every personal counter, and reported without any task
content. This runbook covers configuration, caps, suspension, departure, reading the report and the assumptions that are not yet
owner-approved.

**Every cap and every price in this runbook is ASSUMED.** Money is micro-USD from the assumed DC-048 price book
(`apps/api/src/modules/usage/pricing.ts`). Nothing here is an approved price or an approved allowance. Finance sets the real caps
per organization once the owner approves the unit economics (see "Open owner decisions").

## How a funded call works

1. The app names the funding organization in the call. There is no implicit choice.
   * Typed commands: `funding_organization_id` (uuid) in the body of `POST /api/v1/commands/interpret`.
   * Voice: the `x-funding-organization` header on `POST /api/v1/transcriptions` (multipart has no JSON body).
   * A value that is not a uuid is refused with `422 VALIDATION_ERROR`; it is never ignored, so a typo cannot turn a funded call into a personal one.
2. A call with no funding context is personal. It uses only the personal plan or allowance and never touches an organization.
3. A call with a funding context skips the personal-plan gate. The reservation checks, in ONE transaction with the DC-065 reservation
   and under one advisory lock per organization (`dc071_lock_org`, order: owner profile, then this lock, then organization rows, then seat rows):
   * the caller is an active member of that organization (`organization_members` row, permission `funding.use`, held with a share lock);
   * the organization has a budget row, `funding_state = 'active'`, and its DC-070 contract is not `pending`, `suspended` or `expired`
     (`none`, `active` and `grace` pass; a budget row set by finance is the authority when there is no contract);
   * the organization day cap, organization month cap, seat day cap and seat month cap, each for money and for tokens
     (`reserved + spent + request <= cap`, one conditional upsert each).
4. The reservation is class `org`. It books **no** personal plan unit, **no** DC-067 wallet unit, **no** funded-test-account
   allowance, **no** personal money or token and **no** personal month row. It does hold the person's one foreground slot and counts toward the
   DC-048 per-account call counters and the global provider budget (those bound abuse and total provider cost, not who pays).
5. A refusal on the organization budget is final. It never falls back to the personal plan, the wallet or any allowance, and says so in its message.
6. Settlement and reconcile use the existing DC-065 paths (`settle`, `reconcile`). The organization side closes in the same transaction
   (same lock first): reserved becomes spent, one append-only `org_budget_spend` entry is written. A failed call keeps its incurred cost. A timeout keeps
   the money reserved until reconcile.

## Errors (shared envelope, no new envelope fields)

| Situation | HTTP | `error.code` | `reason` (logs, metrics) |
|---|---|---|---|
| Not an active member of that organization, or the organization has no budget | 403 | `FORBIDDEN` | `org_not_member`, `org_not_funded` |
| Funding suspended (finance state, or contract pending, suspended or expired) | 403 | `ORG_FUNDING_SUSPENDED` | `org_suspended` |
| Organization cap reached (day or month, money or tokens) | 429 | `QUOTA_EXHAUSTED` with `reset_at` | `org_money_day`, `org_money_month`, `org_tokens_day`, `org_tokens_month` |
| Seat cap reached | 429 | `QUOTA_EXHAUSTED` with `reset_at` | `seat_money_day`, `seat_money_month`, `seat_tokens_day`, `seat_tokens_month` |

A non-member and a missing organization are answered alike. Every message says nothing was charged and manual work still works.

## Configuration

* **Who sets the caps:** finance operators only (`FINANCE_OPERATOR_IDS`, the same list as DC-070). An organization cannot raise its own caps.
  `PUT /api/v1/finance/organizations/{id}/budget` with `funding_state` (`active` or `suspended`, a reason is required for `suspended`),
  `org_caps`, `seat_caps` (`day_micros`, `day_tokens`, `month_micros`, `month_tokens`) and optional `approved`. Everyone else gets 404.
  The same call is available in SQL on `org_budgets` (one row per organization); changing it takes effect on the next reservation.
* **No row means no funded AI.** `0` means nothing may be spent in that period.
* **`approved`** stays `false` until the owner approves the numbers. It is shown by the finance route; nothing reads it at reservation time.
* Periods are UTC days and months from the database clock (`budget_period_start`), the same as DC-065.
* Seat caps apply to every seat of the organization equally. A seat is created on first funded use and kept for good: a person who
  leaves and rejoins gets the same seat back, so leaving does not reset the seat caps.

## Suspension

* **Finance suspends** by `funding_state = 'suspended'` (route above) or through the DC-070 contract suspend. New funded calls are refused with `403 ORG_FUNDING_SUSPENDED` immediately.
* **In-flight calls** settle or release through the existing reconcile path; nothing is cancelled and nothing is lost.
* **Reinstating** (state back to `active`, or the DC-070 reinstate) admits funded calls again on the next request. Spend history and counters are untouched.
* Members keep Free basic access and their own plan the whole time.

## Departure

* Leaving, removal and erasure end organization-funded AI at once: the membership row is the live link, and a reservation holds a share lock on it,
  so a removal in flight waits for (or is seen by) the reservation. After it commits no new funded call passes.
* The person's private tasks, lists and plans are not touched. They are keyed by the person, and the organization never held a task. Free basic access is unchanged.
* No organization-funded allowance is kept: the organization spend lives in organization tables, and the next organization (or none) has its own caps.
* The organization keeps its aggregate spend history. Spend entries carry a pseudonymous seat id, labels and numbers only.
* **Account erasure:** the seat's link to the person is set to NULL, an open funded reservation gives its reserved amounts back (trigger
  `dc071_release_open_reservation`), and the spend history stays without any person on it.

## Reading the report

* `GET /api/v1/organizations/{id}/budget` (owner, admin, billing): funding state, caps, today and this month (`operations`, `spent_*`,
  `reserved_*`, `remaining_*`), one entry per pseudonymous seat (`Seat 3`, `active` or not) and up to 12 months of history.
* `GET /api/v1/organizations/{id}/budget/export` (same audience): the same numbers as flat rows (month for 12 months, day for 31 days, per seat). JSON, like every endpoint.
* `GET /api/v1/organizations/{id}/budget/me` (every active member): the caller's own seat only.
* A plain member gets 403 on the first two; a non-member gets 404. No response carries a task title, note, prompt, transcript or person id.
  `tests/org-budgets-db/http.test.mjs` plants text in tasks and commands and scans every response and every organization table.
* **Health check:** `verifyLedger` (DC-065) now also compares the organization and seat counters with the open reservations plus the spend entries (`organization budget counters`, `seat budget counters`). Zero mismatches is healthy.

## ASSUMED values to replace

| What | Where | Status |
|---|---|---|
| Every cap (organization and seat, day and month, money and tokens) | `org_budgets` rows, set by finance | ASSUMED, none approved; no default exists (no row = no funding) |
| Prices that turn tokens and audio into micro-USD | `pricing.ts` (DC-048) | ASSUMED |
| Whether `none` (no contract) may fund | `CONTRACT_STATES_THAT_BLOCK_FUNDING` in `org-budget.ts` | Design choice, owner to confirm |
| Seat caps equal for all seats | `org_budgets.seat_*` | Design choice |

## Operations

* Migration `022_dc071_org_budgets.sql` is expand-only apart from widening `budget_reservation.class` to admit `org` (`contract-approved: DC-071`, same case as DC-056).
* Rollback: stop sending funding contexts (older clients never do); the new tables can stay. Do not delete `org_budget_spend`.
* Lock order for any new code: owner profile, then `dc071_lock_org`, then organization rows, then seat rows. Never take the organization lock after a seat row.
* No new environment variable. `FINANCE_OPERATOR_IDS` (DC-070) decides who can set caps.

### Rollout order (required)

1. Deploy DC-071 to every API instance **and** to the reconcile job before any client sends a funding context. An older build never writes an `org` reservation, but its reconcile job can close one: it would subtract the organization call's estimate from the person's personal day row and never run the organization settlement, so the organization reservation would stay open and hold the cap. Nothing creates `org` rows until a client sends a funding context, so this order is safe.
2. After the migration, validate the widened check (it was added `NOT VALID`; it is already enforced for new rows). This takes only a SHARE UPDATE EXCLUSIVE lock and does not block reservations:

```sql
ALTER TABLE budget_reservation VALIDATE CONSTRAINT budget_reservation_class_check;
```
