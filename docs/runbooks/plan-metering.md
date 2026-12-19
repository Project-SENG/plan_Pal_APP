# Plan-aware metering (DC-058)

Ticket SCRUM-93. Owner C, reviewer A. Code: `apps/api/src/modules/usage/plan.ts` (plan meter), `usage/governor.ts`
(DC-048 reservation, now with the plan step), `entitlements/gate.ts`. Migration `db/migrations/013_dc058_plan_metering.sql`.

## What it does

Two authorizations, kept apart:

| | Free account | Paid account (Pro, Pro Plus) |
|---|---|---|
| **Core**: tasks, lists, sync, manual and automatic planning | allowed, never counted | allowed, never counted |
| **Provider**: typed or spoken commands, voice, automatic classification | refused before any provider call (unless it bought units) | allowed and counted against the plan for this month |

Provider work is admitted from one source, in this order:

1. **Plan**: a verified store subscription (DC-056) with allowance left in the current period.
2. **Bought units (wallet)**: only the units bought, never more. Used after the plan allowance, and only for actions the person takes (commands, voice). Background classification never spends them.
3. **Funded test account**: an owner on the existing allow-list keeps the DC-048 daily limits only.

DC-048's daily owner limits, global limits and provider protection still apply on top.

## Periods, resets and plan changes

* A period is a calendar month in UTC, by the database clock. Every replica agrees on the reset.
* The allowance is read from the account's plan at each request:
  * an upgrade gives the larger allowance at once;
  * a downgrade gives the smaller one;
  * units already used this month stay counted (after a downgrade the account may be over the new allowance until the reset).
* Store refund, expiry, billing hold: the account is Free at once (same rule as DC-056). No data is removed: tasks, plans and the usage history stay.
* Grace: paid access continues until `grace_end`.

## Allowances (owner decision)

The defaults are **ASSUMED starting values, not approved**:

| Plan | AI requests / month | Voice seconds / month |
|---|---|---|
| Pro | 300 | 3,600 (60 min) |
| Pro Plus | 1,000 | 10,800 (180 min) |

Set them with `PLAN_PRO_AI_JOBS_PER_MONTH`, `PLAN_PRO_AUDIO_SECONDS_PER_MONTH`, `PLAN_PRO_PLUS_AI_JOBS_PER_MONTH`,
`PLAN_PRO_PLUS_AUDIO_SECONDS_PER_MONTH` on the API **and** the classification worker. Rules:

* Pro Plus must not be below Pro; a bad value stops startup and names the variable only.
* The numbers must come from approved unit economics (DC-048 cost model, DC-065).
* They must match what the paywall promises (DC-057 `PLAN_PAL_PRO_PLUS_LIMITS`).

## Refunds and credits

| Event | What happens |
|---|---|
| A provider call fails (timeout, error, no output) | The customer gets the units back (plan or wallet). DC-048's `usage_events` still records the provider cost: the incurred cost is preserved. Each reservation is settled once; a repeat changes nothing. |
| A provider call succeeds | The units stay used. |
| Store refunds a subscription | Free at once; used units stay recorded. |
| Store refunds bought units | Unused units are revoked at once; used units stay used (cost incurred). A failed call after the refund gives nothing back to the refunded purchase. |

## What the person sees

Refusals are `429 QUOTA_EXHAUSTED` with a message that says why:

| Reason | Message | `reset_at` / `Retry-After` |
|---|---|---|
| Free, no units | "… part of paid plans. You can still add and plan tasks yourself for free." | none |
| Plan allowance used | "You have used this month's … allowance in your plan. It renews on the date shown. …" | start of next month (UTC) |
| Bought units used up | "You have used all the … you bought. …" | none |

`reset_at` is the optional field the DC-002 error envelope already has; no contract change.

## Granting bought units

`PlanMeter.grantWallet({ owner, platform, purchaseRef, unit, units, expiresAt })` grants a **verified** purchase, once:

* the purchase is stored only as a SHA-256 digest;
* a replay adds nothing;
* the same purchase on another account is refused.

`PlanMeter.refundWallet(platform, purchaseRef)` handles a store refund.

**Not wired yet:** no consumable product exists in DC-055's store plan, and DC-056 verifies subscriptions only. Selling unit packs needs:

1. DC-055 consumable products;
2. a DC-056 adapter that verifies them;
3. a call to `grantWallet` and `refundWallet` from the verified purchase and refund notifications.

## Support and checks

* **One account's month:** `PlanMeter.summary(owner)` returns the plan, period, allowance, used and bought units (numbers only).
* **Reservations never settled** (a crashed replica): `SELECT count(*) FROM plan_usage_ledger WHERE state = 'reserved' AND created_at < now() - interval '1 hour'`. They stay counted, which is the safe side. Release them only after checking the provider logs.
* **Erasure (DC-040):** `plan_usage`, `usage_wallets` and `plan_usage_ledger` are deleted with the account.
* **Owner moves (DC-046):** the three tables move with the account.
