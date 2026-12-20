/**
 * DC-071: organization budgets, inside the DC-065 reservation transaction.
 *
 * An organization-funded call is one DC-065 reservation (class 'org') plus the steps here, in the SAME transaction and the
 * same savepoint, so a refusal anywhere rolls every counter back:
 *
 *   take    lock the organization (advisory, transaction scoped)  ->  the caller is an active seat of it (membership row,
 *           permission `funding.use`)  ->  the organization has a budget and funding is not suspended (also not by an
 *           inactive contract)  ->  the seat  ->  organization day, organization month, seat day, seat month: each one
 *           conditional upsert (`reserved + spent + n <= cap`, money and tokens). Two members racing for the last of the
 *           budget queue on the lock; the second one finds the cap reached.
 *   finish  at settle or reconcile: the same lock first, then reserved amounts become spent amounts, one append-only spend
 *           entry is written (unique operation id), the organization-side reservation closes.
 *
 * What an organization-funded call NEVER does: touch the personal plan, the DC-067 wallet, a funded-test allowance or the
 * personal month counters, and fall back to any of them when the organization cannot pay. What a personal call never does:
 * pass through here at all. Nothing here reads or stores text, audio or titles: numbers, labels and ids only.
 *
 * Every cap is ASSUMED (money is micro-USD from the assumed DC-048 price book) until the owner approves the unit economics.
 */
import type { Client } from '../domain/http.js';
import { may } from '../organizations/permissions.js';
import type { Role } from '../organizations/permissions.js';

export type OrgRefusalReason =
  | 'org_not_member' | 'org_not_funded' | 'org_suspended'
  | 'org_money_day' | 'org_money_month' | 'org_tokens_day' | 'org_tokens_month'
  | 'seat_money_day' | 'seat_money_month' | 'seat_tokens_day' | 'seat_tokens_month';

export const ORG_REFUSAL_REASONS: readonly OrgRefusalReason[] = [
  'org_not_member', 'org_not_funded', 'org_suspended', 'org_money_day', 'org_money_month', 'org_tokens_day', 'org_tokens_month',
  'seat_money_day', 'seat_money_month', 'seat_tokens_day', 'seat_tokens_month',
];

export type OrgTake =
  | { ok: true; orgId: string; seatId: string }
  | { ok: false; reason: OrgRefusalReason; resetAt: Date | null };

type Kind = 'day' | 'month';
type Scope = 'org' | 'seat';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The contract states that stop funded calls. `none` (no contract) and `active`/`grace` do not: the budget row is the authority then. */
export const CONTRACT_STATES_THAT_BLOCK_FUNDING: readonly string[] = ['pending', 'expired', 'suspended'];

export async function lockOrganization(client: Client, orgId: string): Promise<void> {
  await client.query('SELECT dc071_lock_org($1::uuid)', [orgId]);
}

/** Admission of one funded reservation. Must run after `BudgetLedger.begin` (the reservation row exists), inside its savepoint. */
export async function takeOrganizationBudget(client: Client, request: {
  operationId: string; owner: string; orgId: string; estMicros: number; tokens: number; dayEnd: Date; monthEnd: Date;
}): Promise<OrgTake> {
  const { orgId, owner, estMicros, tokens } = request;
  const refuse = (reason: OrgRefusalReason, resetAt: Date | null = null): OrgTake => ({ ok: false, reason, resetAt });
  if (!UUID.test(orgId)) return refuse('org_not_member');
  await lockOrganization(client, orgId);

  // The caller must be an active seat of THIS organization, right now. The share lock makes a removal that is in flight wait for
  // this reservation (or be seen by it): after it commits, no new funded call passes.
  const member = (await client.query<{ role: Role }>('SELECT role FROM organization_members WHERE org_id = $1 AND user_id = $2 FOR SHARE', [orgId, owner])).rows[0];
  if (!member || !may(member.role, 'funding.use')) return refuse('org_not_member');

  const budget = (await client.query<Record<string, string> & { funding_state: string; state: string | null }>(`
    SELECT b.funding_state, b.org_day_micros::text, b.org_day_tokens::text, b.org_month_micros::text, b.org_month_tokens::text,
      b.seat_day_micros::text, b.seat_day_tokens::text, b.seat_month_micros::text, b.seat_month_tokens::text,
      CASE WHEN c.org_id IS NULL THEN NULL ELSE dc070_contract_state(c.status, c.starts_at, c.ends_at, c.grace_days) END AS state
    FROM org_budgets b LEFT JOIN organization_contracts c ON c.org_id = b.org_id WHERE b.org_id = $1`, [orgId])).rows[0];
  if (!budget) return refuse('org_not_funded');
  if (budget.funding_state !== 'active' || (budget.state && CONTRACT_STATES_THAT_BLOCK_FUNDING.includes(budget.state))) return refuse('org_suspended');

  const seatId = await seatOf(client, orgId, owner);
  const caps = (name: string) => Number(budget[name]);
  const ends: Record<Kind, Date> = { day: request.dayEnd, month: request.monthEnd };
  const steps: Array<[Scope, Kind]> = [['org', 'day'], ['org', 'month'], ['seat', 'day'], ['seat', 'month']];
  for (const [scope, kind] of steps) {
    const money = caps(`${scope}_${kind}_micros`), cap = caps(`${scope}_${kind}_tokens`);
    const taken = scope === 'org'
      ? await client.query(`
          INSERT INTO org_budget_period AS p(org_id, kind, period_start, period_end, reserved_micros, reserved_tokens)
          SELECT $1::uuid, $2::text, budget_period_start($2::text), budget_period_end($2::text), $3::bigint, $4::bigint WHERE $3::bigint <= $5::bigint AND $4::bigint <= $6::bigint
          ON CONFLICT (org_id, kind, period_start) DO UPDATE SET reserved_micros = p.reserved_micros + EXCLUDED.reserved_micros,
            reserved_tokens = p.reserved_tokens + EXCLUDED.reserved_tokens
          WHERE p.reserved_micros + p.spent_micros + EXCLUDED.reserved_micros <= $5::bigint
            AND p.reserved_tokens + p.spent_tokens + EXCLUDED.reserved_tokens <= $6::bigint`, [orgId, kind, estMicros, tokens, money, cap])
      : await client.query(`
          INSERT INTO org_budget_seat_period AS p(seat_id, kind, period_start, period_end, reserved_micros, reserved_tokens)
          SELECT $1::uuid, $2::text, budget_period_start($2::text), budget_period_end($2::text), $3::bigint, $4::bigint WHERE $3::bigint <= $5::bigint AND $4::bigint <= $6::bigint
          ON CONFLICT (seat_id, kind, period_start) DO UPDATE SET reserved_micros = p.reserved_micros + EXCLUDED.reserved_micros,
            reserved_tokens = p.reserved_tokens + EXCLUDED.reserved_tokens
          WHERE p.reserved_micros + p.spent_micros + EXCLUDED.reserved_micros <= $5::bigint
            AND p.reserved_tokens + p.spent_tokens + EXCLUDED.reserved_tokens <= $6::bigint`, [seatId, kind, estMicros, tokens, money, cap]);
    if (taken.rowCount !== 1) {
      const current = (await client.query<{ micros: string; tokens: string }>(scope === 'org'
        ? `SELECT (reserved_micros + spent_micros)::text AS micros, (reserved_tokens + spent_tokens)::text AS tokens FROM org_budget_period WHERE org_id = $1 AND kind = $2 AND period_start = budget_period_start($2::text)`
        : `SELECT (reserved_micros + spent_micros)::text AS micros, (reserved_tokens + spent_tokens)::text AS tokens FROM org_budget_seat_period WHERE seat_id = $1 AND kind = $2 AND period_start = budget_period_start($2::text)`,
      [scope === 'org' ? orgId : seatId, kind])).rows[0];
      const tokenBound = Number(current?.tokens ?? 0) + tokens > cap && !(Number(current?.micros ?? 0) + estMicros > money);
      return refuse(`${scope}_${tokenBound ? 'tokens' : 'money'}_${kind}` as OrgRefusalReason, ends[kind]);
    }
  }
  const day = (await client.query<{ day_start: Date; month_start: Date }>('SELECT day_start, month_start FROM budget_reservation WHERE operation_id = $1', [request.operationId])).rows[0]!;
  await client.query(`
    INSERT INTO org_budget_reservation(operation_id, org_id, seat_id, est_micros, est_tokens, day_start, month_start) VALUES ($1, $2, $3, $4::bigint, $5::bigint, $6, $7)`,
  [request.operationId, orgId, seatId, estMicros, tokens, day.day_start, day.month_start]);
  return { ok: true, orgId, seatId };
}

/** The pseudonymous seat of this person in this organization; created on first use, kept for good (a rejoin gets it back). */
async function seatOf(client: Client, orgId: string, user: string): Promise<string> {
  const found = await client.query<{ id: string }>('SELECT id FROM org_budget_seats WHERE org_id = $1 AND user_id = $2', [orgId, user]);
  if (found.rows[0]) return found.rows[0].id;
  const made = await client.query<{ id: string }>(`
    INSERT INTO org_budget_seats(org_id, user_id, ordinal) SELECT $1::uuid, $2::uuid, COALESCE(max(ordinal), 0) + 1 FROM org_budget_seats WHERE org_id = $1 RETURNING id`, [orgId, user]);
  return made.rows[0]!.id;
}

/**
 * Closes the organization side of one reservation: the caller already holds the reservation row (`BudgetLedger.lock`). The
 * organization lock is taken first, the same order as `takeOrganizationBudget`, so the two cannot wait on each other.
 * Returns false when there is nothing open to close (an erased account's reservation, or a second settle).
 */
export async function finishOrganizationBudget(client: Client, operationId: string, close: {
  feature: string; outcome: 'committed' | 'failed' | 'reconciled'; basis: 'reported' | 'estimated'; micros: number; tokens: number; priceVersion: string;
}): Promise<boolean> {
  const peek = (await client.query<{ org_id: string }>('SELECT org_id FROM org_budget_reservation WHERE operation_id = $1', [operationId])).rows[0];
  if (!peek) return false;
  await lockOrganization(client, peek.org_id);
  const row = (await client.query<{ org_id: string; seat_id: string; est_micros: string; est_tokens: string; day_start: Date; month_start: Date }>(`
    SELECT org_id, seat_id, est_micros::text, est_tokens::text, day_start, month_start FROM org_budget_reservation WHERE operation_id = $1 AND open FOR UPDATE`, [operationId])).rows[0];
  if (!row) return false;
  const move = (table: 'org_budget_period' | 'org_budget_seat_period', key: 'org_id' | 'seat_id', id: string) => (kind: Kind, start: Date) => client.query(`
    UPDATE ${table} SET reserved_micros = GREATEST(0, reserved_micros - $4::bigint), spent_micros = spent_micros + $5::bigint,
      reserved_tokens = GREATEST(0, reserved_tokens - $6::bigint), spent_tokens = spent_tokens + $7::bigint
    WHERE ${key} = $1 AND kind = $2 AND period_start = $3`, [id, kind, start, row.est_micros, close.micros, row.est_tokens, close.tokens]);
  for (const [table, key, id] of [['org_budget_period', 'org_id', row.org_id], ['org_budget_seat_period', 'seat_id', row.seat_id]] as const) {
    const apply = move(table, key, id);
    await apply('day', row.day_start);
    await apply('month', row.month_start);
  }
  await client.query('UPDATE org_budget_reservation SET open = false WHERE operation_id = $1', [operationId]);
  await client.query(`
    INSERT INTO org_budget_spend(operation_id, org_id, seat_id, feature, outcome, basis, micros, tokens, price_version, day_start, month_start)
    VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8::bigint, $9, $10, $11) ON CONFLICT (operation_id) DO NOTHING`,
  [operationId, row.org_id, row.seat_id, close.feature, close.outcome, close.basis, close.micros, close.tokens, close.priceVersion, row.day_start, row.month_start]);
  return true;
}

/** Counters against the rows: organization and seat periods must equal open reservations plus spend entries. Returns mismatches. */
export async function verifyOrganizationBudgets(client: Client): Promise<string[]> {
  const out: string[] = [];
  const facts = `
    SELECT org_id, seat_id, day_start, month_start, est_micros AS rm, est_tokens AS rt, 0::bigint AS sm, 0::bigint AS st FROM org_budget_reservation WHERE open
    UNION ALL SELECT org_id, seat_id, day_start, month_start, 0, 0, micros, tokens FROM org_budget_spend`;
  const org = await client.query(`
    WITH f AS (${facts}), e AS (
      SELECT f.org_id, k.kind, CASE k.kind WHEN 'day' THEN f.day_start ELSE f.month_start END AS period_start,
        sum(rm) AS rm, sum(rt) AS rt, sum(sm) AS sm, sum(st) AS st
      FROM f JOIN organizations o ON o.id = f.org_id CROSS JOIN (VALUES ('day'), ('month')) AS k(kind) GROUP BY 1, 2, 3)
    SELECT 1 FROM e FULL JOIN org_budget_period p ON p.org_id = e.org_id AND p.kind = e.kind AND p.period_start = e.period_start
    WHERE COALESCE(p.reserved_micros, 0) <> COALESCE(e.rm, 0) OR COALESCE(p.reserved_tokens, 0) <> COALESCE(e.rt, 0)
      OR COALESCE(p.spent_micros, 0) <> COALESCE(e.sm, 0) OR COALESCE(p.spent_tokens, 0) <> COALESCE(e.st, 0)`);
  if (org.rowCount) out.push('organization budget counters');
  const seat = await client.query(`
    WITH f AS (${facts}), e AS (
      SELECT f.seat_id, k.kind, CASE k.kind WHEN 'day' THEN f.day_start ELSE f.month_start END AS period_start,
        sum(rm) AS rm, sum(rt) AS rt, sum(sm) AS sm, sum(st) AS st
      FROM f JOIN org_budget_seats s ON s.id = f.seat_id CROSS JOIN (VALUES ('day'), ('month')) AS k(kind) GROUP BY 1, 2, 3)
    SELECT 1 FROM e FULL JOIN org_budget_seat_period p ON p.seat_id = e.seat_id AND p.kind = e.kind AND p.period_start = e.period_start
    WHERE COALESCE(p.reserved_micros, 0) <> COALESCE(e.rm, 0) OR COALESCE(p.reserved_tokens, 0) <> COALESCE(e.rt, 0)
      OR COALESCE(p.spent_micros, 0) <> COALESCE(e.sm, 0) OR COALESCE(p.spent_tokens, 0) <> COALESCE(e.st, 0)`);
  if (seat.rowCount) out.push('seat budget counters');
  return out;
}
