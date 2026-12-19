# Institution contracts and finance controls (DC-070)

Builds on DC-069 (`docs/runbooks/organizations.md`). Source: `apps/api/src/modules/organizations/{contracts,contract-route}.ts`, migration `db/migrations/014_dc070_contracts.sql`, web screens `apps/web/src/features/institution/`.

## Who can do what

| Person | Can |
| --- | --- |
| Owner, admin, billing | Read the contract (state, seats, dates, grace). |
| Owner, billing | Read invoice claims, report an invoice as paid (a **claim**), change the seat limit within the contract. |
| Finance operator (id in `FINANCE_OPERATOR_IDS`) | Set contract terms, verify or reject claims, suspend, reinstate, read the audit. |
| Everyone else, including organization owners | Finance routes answer **404** as if they did not exist. |

A claim is a note to finance. Nothing a member sends changes contract status, quantity or dates. Only an operator verifying a claim moves a contract to `active`.

## States

`none` (no contract, DC-069 behaviour) | `pending` (terms set, no verified invoice, or start date in the future) | `active` (to the end date) | `grace` (end date to end + `grace_days`) | `expired` | `suspended`. The state is computed by `dc070_contract_state()` from the stored status and the clock, so expiry needs no job. `days_to_end` and `days_to_grace_end` are whole days rounded up and go negative afterwards.

* New members are admitted only in `active` and `grace` (or with no contract). Otherwise acceptance fails with 409 `CONTRACT_INACTIVE` and the invitation stays pending. Existing members keep access and their own data in every state.
* The organization seat limit can never exceed the contracted quantity (trigger, 409 `SEAT_LIMIT_REACHED`). Verifying an invoice sets the limit to the quantity. Finance cannot set a quantity below the members already seated.

## Finance procedure

1. `PUT /api/v1/finance/organizations/{id}/contract` with `seat_quantity`, `starts_at`, `ends_at`, `grace_days`. Status stays `pending`.
2. The client reports an invoice: it appears in `GET /api/v1/finance/invoice-claims`.
3. Compare the reference with the finance ledger. `POST /api/v1/finance/invoice-claims/{claim_id}/decision` with `{"decision":"verified"|"rejected","note":"..."}`. Verified activates; it is refused if terms are missing, the contract is suspended (reinstate first) or the grace period is over (set new terms first).
4. Renewal: set new terms (new `ends_at`), then verify the renewal invoice.
5. Suspension: `POST .../contract/suspend` with a reason; `POST .../contract/reinstate` returns it to `active` (or `pending` if it was never activated).
6. Evidence: `GET /api/v1/finance/organizations/{id}/contract-audit`.

## Audit

`organization_contract_audit` is append-only (trigger `P0695` on update or delete). It records terms, decisions, activation, suspension and reinstatement with references and counts only. Erasing an operator's account clears only the `actor` id. The audit has no foreign key to the organization and outlives it.

## Configuration and secrets

`FINANCE_OPERATOR_IDS` (comma-separated account ids) is the only setting. Empty means nobody can use the finance routes. No payment provider, bank or credential is involved: invoice verification is a human check against finance's own records, recorded here. Never commit real operator ids.

## Contract policy (owner input)

The real policy comes from the owner. Until then `docs/evidence/dc070/simulated/contract-policy.json` is a labelled simulated stand-in with the assumptions the code accepts (seats 1 to 100, grace 0 to 90 days, default 14). Terms are per contract, so adopting the real policy needs no code change unless it exceeds those bounds.

## Queries

* Contracts needing attention: `SELECT org_id, dc070_contract_state(status, starts_at, ends_at, grace_days) AS state, ends_at FROM organization_contracts WHERE dc070_contract_state(status, starts_at, ends_at, grace_days) IN ('grace','expired','suspended');`
* Open claims older than 3 days: `SELECT id, org_id, reference FROM organization_invoice_claims WHERE state = 'claimed' AND claimed_at < now() - interval '3 days';`

## Not in this ticket

Payment provider integration, automatic invoicing or reminders, email notices, a finance console UI (finance uses the API), mobile screens, per-member billing.
