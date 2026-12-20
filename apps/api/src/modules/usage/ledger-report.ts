/**
 * DC-065: read-only views over the budget ledger, for operators and the scheduled check.
 * Numbers and labels only. No owner id, text or audio leaves this file.
 */
import type { DatabaseDependency } from '../../database.js';
import { logEvent } from '../../observability/log.js';
import { verifyOrganizationBudgets } from './org-budget.js';

export type BudgetStatus = Readonly<{
  /** Today's global counters (UTC day), micro-USD. Prices are ASSUMED, so these are assumptions, not invoices. */
  day: Readonly<{ reservedMicros: number; spentMicros: number; openOperations: number }>;
  /** Provider exposure from reservations that are still open: worst-case cost nobody has closed yet. */
  open: Readonly<{ reserved: number; unknown: number; exposureMicros: number; oldestSeconds: number }>;
  policyVersion: number;
}>;

export async function budgetStatus(database: DatabaseDependency): Promise<BudgetStatus> {
  if (!database.transaction) throw new Error('Data service is unavailable.');
  return database.transaction(async (client) => {
    const day = (await client.query<{ reserved: string; spent: string; open: number }>(`
      SELECT COALESCE(sum(reserved_micros),0)::text AS reserved, COALESCE(sum(spent_micros),0)::text AS spent, COALESCE(sum(open_operations),0)::int AS open
      FROM budget_period_global WHERE kind = 'day' AND period_start = budget_period_start('day')`)).rows[0]!;
    const open = (await client.query<{ reserved: string; unknown: string; exposure: string; oldest: string }>(`
      SELECT count(*) FILTER (WHERE state = 'reserved')::text AS reserved, count(*) FILTER (WHERE state = 'unknown')::text AS unknown,
        COALESCE(sum(est_micros), 0)::text AS exposure, COALESCE(ceil(extract(epoch FROM now() - min(created_at))), 0)::text AS oldest
      FROM budget_reservation WHERE state IN ('reserved','unknown')`)).rows[0]!;
    const version = (await client.query<{ version: number }>('SELECT COALESCE(max(version), 0)::int AS version FROM budget_policy WHERE effective_from <= now()')).rows[0]!;
    return {
      day: { reservedMicros: Number(day.reserved), spentMicros: Number(day.spent), openOperations: day.open },
      open: { reserved: Number(open.reserved), unknown: Number(open.unknown), exposureMicros: Number(open.exposure), oldestSeconds: Number(open.oldest) },
      policyVersion: version.version,
    };
  });
}

export type BudgetCheck = BudgetStatus & Readonly<{ staleReservations: number; nearCeiling: boolean }>;

/**
 * The scheduled check: emits the exposure and stale-reservation gauges and `BudgetNearCeiling` when today's global
 * money is at or above `alertPercent` of `globalCeilingMicros`. The ceiling itself is enforced at reserve time whether
 * or not anybody reads this alert (Section 20.2).
 */
export async function checkBudget(database: DatabaseDependency, options: { globalCeilingMicros: number; alertPercent: number; staleAfterSeconds: number }): Promise<BudgetCheck> {
  const status = await budgetStatus(database);
  const stale = status.open.oldestSeconds > options.staleAfterSeconds
    ? (await database.transaction!((client) => client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM budget_reservation WHERE state = 'reserved' AND created_at <= now() - make_interval(secs => $1::int)`, [options.staleAfterSeconds]))).rows[0]!.n
    : '0';
  const total = status.day.reservedMicros + status.day.spentMicros;
  const nearCeiling = total * 100 >= options.globalCeilingMicros * options.alertPercent;
  logEvent('budget_check', { policy_version: status.policyVersion, near_ceiling: nearCeiling }, [
    { name: 'BudgetOpenExposureMicros', value: status.open.exposureMicros, unit: 'Count' },
    { name: 'BudgetStaleReservations', value: Number(stale), unit: 'Count' },
    ...(nearCeiling ? [{ name: 'BudgetNearCeiling', value: 1, unit: 'Count' as const }] : []),
  ]);
  return { ...status, staleReservations: Number(stale), nearCeiling };
}

/**
 * The ledger's own invariant, checked against the rows: for every owner and period the counters equal the sum of the
 * spend entries plus the open reservations, and no counter is negative. Returns the number of mismatches (0 = healthy).
 */
export async function verifyLedger(database: DatabaseDependency): Promise<{ mismatches: number; details: string[] }> {
  if (!database.transaction) throw new Error('Data service is unavailable.');
  return database.transaction(async (client) => {
    const owner = await client.query<{ kind: string }>(`
      WITH expected AS (
        SELECT r.owner_id, k.kind, CASE k.kind WHEN 'day' THEN 'all' ELSE r.class END AS payer,
          CASE k.kind WHEN 'day' THEN r.day_start ELSE r.month_start END AS period_start,
          COALESCE(sum(r.est_micros) FILTER (WHERE r.state IN ('reserved','unknown')), 0) AS reserved_micros,
          COALESCE(sum(s.micros), 0) AS spent_micros,
          COALESCE(sum(r.est_input_tokens + r.est_output_tokens) FILTER (WHERE r.state IN ('reserved','unknown')), 0) AS reserved_tokens,
          COALESCE(sum(s.tokens), 0) AS spent_tokens
        FROM budget_reservation r CROSS JOIN (VALUES ('day'), ('month')) AS k(kind) LEFT JOIN budget_spend s ON s.operation_id = r.operation_id
        WHERE r.class IS NOT NULL AND r.class <> 'org' -- DC-071: organization-funded calls book no personal money; org-budget.ts verifies them
        GROUP BY 1, 2, 3, 4)
      SELECT COALESCE(e.kind, p.kind) AS kind FROM expected e FULL JOIN budget_period_owner p
        ON p.owner_id = e.owner_id AND p.kind = e.kind AND p.payer = e.payer AND p.period_start = e.period_start
      WHERE COALESCE(p.reserved_micros, 0) <> COALESCE(e.reserved_micros, 0) OR COALESCE(p.spent_micros, 0) <> COALESCE(e.spent_micros, 0)
        OR COALESCE(p.reserved_tokens, 0) <> COALESCE(e.reserved_tokens, 0) OR COALESCE(p.spent_tokens, 0) <> COALESCE(e.spent_tokens, 0)`);
    const global = await client.query<{ period_start: Date }>(`
      WITH expected AS (
        SELECT r.day_start AS period_start, COALESCE(sum(r.est_micros) FILTER (WHERE r.state IN ('reserved','unknown')), 0) AS reserved_micros,
          COALESCE(sum(s.micros), 0) AS spent_micros, count(*) FILTER (WHERE r.holds_slot) AS open_operations
        FROM budget_reservation r LEFT JOIN budget_spend s ON s.operation_id = r.operation_id WHERE r.class IS NOT NULL GROUP BY 1)
      SELECT COALESCE(g.period_start, e.period_start) AS period_start FROM expected e FULL JOIN budget_period_global g ON g.kind = 'day' AND g.period_start = e.period_start
      WHERE COALESCE(g.reserved_micros, 0) <> COALESCE(e.reserved_micros, 0) OR COALESCE(g.spent_micros, 0) <> COALESCE(e.spent_micros, 0)
        OR COALESCE(g.open_operations, 0) <> COALESCE(e.open_operations, 0)`);
    const org = await verifyOrganizationBudgets(client);
    const details = [...owner.rows.map((row) => `owner counters (${row.kind})`), ...global.rows.map(() => 'global counters (day)'), ...org];
    return { mismatches: details.length, details };
  });
}
