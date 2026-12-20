/**
 * DC-065: the budget ledger.
 *
 * Every paid provider request is admitted or refused by ONE ledger, inside the DC-048 reservation transaction
 * (`UsageGovernor.reserve`), so the DC-048 daily counts, the DC-058 plan allowance and these ceilings are taken
 * together or not at all (a refusal rolls the savepoint back and uses nothing):
 *
 *   begin   policy in force, per-request bounds, and the reservation row. The row's primary key is the operation
 *           id, so the same operation id can be admitted only once (idempotency).
 *   take    request windows -> owner day (money + one foreground operation in flight) -> owner month
 *           (money, tokens by payer class) -> global day (money, operations in flight). Each step is one
 *           conditional upsert (`reserved + spent + n <= ceiling`), so concurrent callers on any number of
 *           replicas queue on the row lock and cannot pass a ceiling.
 *   finish  at commit: the reservation row moves forward exactly once, one spend entry is appended (unique
 *           operation id), reserved money becomes spent money. A failed call keeps the incurred cost.
 *   hold    a timeout: the money stays reserved (worst case) until reconcile; the customer is not charged.
 *
 * DC-071: a funded call names an organization. Its per-seat and aggregate caps are taken in the same step, before the personal
 * counters, under one advisory lock per organization (org-budget.ts); the personal plan, wallet and month counters are not used.
 *
 * Money is micro-USD from the DC-048 price book. Every price is ASSUMED (pricing.ts), so every money ceiling is too.
 * Nothing here stores text, audio or titles: numbers, labels and ids only.
 */
import { createHash } from 'node:crypto';

import type { Client } from '../domain/http.js';
import { mergePolicy, PolicyError, type BudgetClass, type BudgetPolicy, type RateBucket } from './budget-policy.js';
import { costMicros, priceFor, type PriceBook } from './pricing.js';
import { finishOrganizationBudget, takeOrganizationBudget, type OrgRefusalReason } from './org-budget.js';

/** Stable refusal reasons. They appear in metrics, logs and tests; HTTP clients see the code and `reset_at`. */
export type BudgetRefusalReason =
  | 'request_too_large'
  | 'owner_rate_minute' | 'owner_rate_day'
  | 'owner_open_operations'
  | 'owner_money_day' | 'owner_money_month' | 'owner_tokens_month'
  | 'global_money_day' | 'global_open_operations'
  | 'duplicate_operation'
  | 'policy_invalid'
  | OrgRefusalReason;

export type BudgetRefusal = Readonly<{
  reason: BudgetRefusalReason;
  scope: 'owner' | 'global' | 'operation' | 'organization';
  unit: 'money' | 'token' | 'request' | 'operation';
  /** When the ceiling renews (period end or window end); null when time alone will not help. */
  resetAt: Date | null;
  /** Fixed short wait for a transient condition (an operation in flight); null otherwise. */
  retryAfterSeconds: number | null;
  /** duplicate_operation: where the earlier reservation stands. */
  existing?: ReservationState;
}>;

export type ReservationState = 'reserved' | 'unknown' | 'committed' | 'failed' | 'reconciled';
export type CloseOutcome = 'committed' | 'failed' | 'reconciled';

/** What a ticket carries so commit and reconcile can close the reservation without the caller's memory. */
export type LedgerHold = Readonly<{
  operationId: string;
  class: BudgetClass | 'org';
  estMicros: number;
  estTokens: number;
  policyVersion: number;
  /** Ceilings this reservation left at or above the alert percent (metric only). */
  near: readonly string[];
}>;

export type Estimate = Readonly<{ inputTokens: number; outputTokens: number; audioSeconds: number }>;

/** Worst-case provider cost in micro-USD for one call: bounded tokens and audio at the dated price. */
export function estimateMicros(book: PriceBook, provider: string, model: string, estimate: Estimate, at: string) {
  const rows: Array<[Parameters<typeof priceFor>[2], number]> = [
    ['ai_job', 1], ['input_token', estimate.inputTokens], ['output_token', estimate.outputTokens], ['audio_second', estimate.audioSeconds],
  ];
  return rows.reduce((sum, [unit, quantity]) => sum + (quantity > 0 ? costMicros(priceFor(provider, model, unit, at, book), quantity) : 0), 0);
}

/** A stable operation id from the parts that identify one provider call (a job and its attempt, a client key): same parts, same id. */
export function operationIdFor(...parts: readonly string[]): string {
  const hex = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const FOREGROUND = new Set(['command', 'voice']);
export const rateBucket = (feature: string): RateBucket | null => (feature === 'command' || feature === 'voice' ? feature : null);

export type ReservationRow = Readonly<{
  operation_id: string; owner_id: string; feature: string; provider: string; model: string; class: BudgetClass | 'org' | null; state: ReservationState;
  est_input_tokens: string; est_output_tokens: string; audio_seconds: string; est_micros: string; price_version: string;
  policy_version: number; day_start: Date; month_start: Date; holds_slot: boolean; created_at: Date; unknown_at: Date | null;
}>;

type Begin = { ok: true; policy: BudgetPolicy; version: number; now: Date; dayEnd: Date; monthEnd: Date } | { ok: false; refusal: BudgetRefusal };
type Take = { ok: true; hold: LedgerHold } | { ok: false; refusal: BudgetRefusal };

const refuse = (reason: BudgetRefusalReason, details: Partial<BudgetRefusal> = {}): { ok: false; refusal: BudgetRefusal } => ({
  ok: false,
  refusal: {
    reason, resetAt: null, retryAfterSeconds: null,
    scope: reason.startsWith('global') ? 'global' : reason === 'duplicate_operation' || reason === 'policy_invalid' ? 'operation'
      : reason.startsWith('org_') || reason.startsWith('seat_') ? 'organization' : 'owner',
    unit: reason.includes('money') ? 'money' : reason.includes('token') ? 'token' : reason.includes('rate') || reason === 'request_too_large' ? 'request' : 'operation',
    ...details,
  },
});

const IN_FLIGHT_RETRY_SECONDS = 5;

export class BudgetLedger {
  readonly #parsed = new Map<number, BudgetPolicy>();
  constructor(readonly base: BudgetPolicy) {}

  /** The policy in force on the database clock: built-in defaults, or the newest effective `budget_policy` row on top. */
  async policy(client: Client): Promise<{ version: number; policy: BudgetPolicy }> {
    const { rows } = await client.query<{ version: number; doc: unknown }>(
      'SELECT version, doc FROM budget_policy WHERE effective_from <= now() ORDER BY version DESC LIMIT 1');
    const row = rows[0];
    if (!row) return { version: 0, policy: this.base };
    let policy = this.#parsed.get(row.version);
    if (!policy) { policy = mergePolicy(this.base, row.doc); this.#parsed.set(row.version, policy); }
    return { version: row.version, policy };
  }

  /** Policy, per-request bounds and the reservation row. Duplicate operation ids stop here, before any counter moves. */
  async begin(client: Client, request: {
    operationId: string; owner: string; feature: string; provider: string; model: string; estimate: Estimate; estMicros: number; priceVersion: string;
  }): Promise<Begin> {
    let resolved: { version: number; policy: BudgetPolicy };
    try { resolved = await this.policy(client); } catch (error) {
      if (error instanceof PolicyError) return refuse('policy_invalid');
      throw error;
    }
    const { policy, version } = resolved;
    const { estimate } = request;
    const bound = policy.request[request.feature as keyof BudgetPolicy['request']];
    if (!bound || estimate.inputTokens > bound.maxInputTokens || estimate.outputTokens > bound.maxOutputTokens || estimate.audioSeconds > bound.maxAudioSeconds) {
      return refuse('request_too_large');
    }
    const period = (await client.query<{ now: Date; day_end: Date; month_end: Date }>(
      `SELECT now() AS now, budget_period_end('day') AS day_end, budget_period_end('month') AS month_end`)).rows[0]!;
    const inserted = await client.query(`
      INSERT INTO budget_reservation(operation_id, owner_id, feature, provider, model, est_input_tokens, est_output_tokens, audio_seconds, est_micros,
        price_version, policy_version, day_start, month_start)
      VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9::bigint, $10, $11, budget_period_start('day'), budget_period_start('month'))
      ON CONFLICT (operation_id) DO NOTHING`,
    [request.operationId, request.owner, request.feature, request.provider, request.model, estimate.inputTokens, estimate.outputTokens,
      estimate.audioSeconds, request.estMicros, request.priceVersion, version]);
    if (inserted.rowCount === 0) {
      const existing = (await client.query<{ state: ReservationState }>('SELECT state FROM budget_reservation WHERE operation_id = $1', [request.operationId])).rows[0];
      return refuse('duplicate_operation', existing ? { existing: existing.state } : {});
    }
    return { ok: true, policy, version, now: period.now, dayEnd: period.day_end, monthEnd: period.month_end };
  }

  /** Takes the request windows, money, tokens and operation slots. Call after `begin`, inside the same savepoint. */
  async take(client: Client, started: Extract<Begin, { ok: true }>, request: {
    operationId: string; owner: string; feature: string; class: BudgetClass | 'org'; estMicros: number; tokens: number; nowEpoch: number;
    /** DC-071: the explicit funding context. With it the class is 'org'; without it the call is personal and never reaches an organization. */
    organizationId?: string;
  }): Promise<Take> {
    const { policy } = started;
    const { owner, estMicros, tokens } = request;
    const foreground = FOREGROUND.has(request.feature);
    const near: string[] = [];
    const nearCheck = (name: string, used: number, ceiling: number) => { if (ceiling > 0 && used * 100 >= ceiling * policy.alertPercent) near.push(name); };

    // 0. DC-071: the organization's aggregate and per-seat caps, first, under the organization lock. A refusal here never falls back.
    const funded = request.class === 'org';
    if (funded !== (request.organizationId !== undefined)) throw new Error('Invalid funding context.');
    if (request.organizationId !== undefined) {
      const org = await takeOrganizationBudget(client, {
        operationId: request.operationId, owner, orgId: request.organizationId, estMicros, tokens, dayEnd: started.dayEnd, monthEnd: started.monthEnd,
      });
      if (!org.ok) return refuse(org.reason, { resetAt: org.resetAt });
    }

    // 1. Request windows shared by every replica (paid routes only).
    const bucket = rateBucket(request.feature);
    if (bucket) {
      const windows: Array<[seconds: number, limit: number, reason: BudgetRefusalReason]> = [
        [60, policy.owner.rate[bucket].perMinute, 'owner_rate_minute'], [86_400, policy.owner.rate[bucket].perDay, 'owner_rate_day'],
      ];
      for (const [seconds, limit, reason] of windows) {
        const taken = await client.query(`
          INSERT INTO budget_rate_owner AS r(owner_id, bucket, window_seconds, window_start, used)
          VALUES ($1, $2, $3::int, to_timestamp(floor(extract(epoch FROM now())/$3::int)*$3::int), 1)
          ON CONFLICT (owner_id, bucket, window_seconds, window_start) DO UPDATE SET used = r.used + 1
          WHERE r.used + 1 <= $4::bigint`, [owner, bucket, seconds, limit]);
        if (taken.rowCount !== 1) {
          const resetAt = new Date((Math.floor(request.nowEpoch / seconds) + 1) * seconds * 1000);
          return refuse(reason, { resetAt });
        }
      }
    }

    // 2. Owner day row: money and the foreground operation slot.
    const slot = foreground ? 1 : 0;
    const dayCeiling = policy.owner.moneyMicrosPerDay;
    const personal = funded ? { money: 0, tokens: 0 } : { money: estMicros, tokens };
    const day = await client.query<{ total: string }>(`
      INSERT INTO budget_period_owner AS p(owner_id, kind, payer, period_start, period_end, reserved_micros, reserved_tokens, open_operations)
      SELECT $1, 'day', 'all', budget_period_start('day'), budget_period_end('day'), $2::bigint, $3::bigint, $4::int
      WHERE $2::bigint <= $5::bigint AND $4::int <= $6::int
      ON CONFLICT (owner_id, kind, payer, period_start) DO UPDATE SET reserved_micros = p.reserved_micros + EXCLUDED.reserved_micros,
        reserved_tokens = p.reserved_tokens + EXCLUDED.reserved_tokens, open_operations = p.open_operations + EXCLUDED.open_operations
      WHERE p.reserved_micros + p.spent_micros + EXCLUDED.reserved_micros <= $5::bigint
        AND p.open_operations + EXCLUDED.open_operations <= $6::int
      RETURNING (p.reserved_micros + p.spent_micros)::text AS total`, [owner, personal.money, personal.tokens, slot, dayCeiling, policy.owner.openOperations]);
    if (day.rowCount !== 1) {
      const current = (await client.query<{ open: number }>(
        `SELECT open_operations AS open FROM budget_period_owner WHERE owner_id = $1 AND kind = 'day' AND payer = 'all' AND period_start = budget_period_start('day')`, [owner])).rows[0];
      if (slot && (current?.open ?? 0) + slot > policy.owner.openOperations) return refuse('owner_open_operations', { retryAfterSeconds: IN_FLIGHT_RETRY_SECONDS });
      return refuse('owner_money_day', { resetAt: started.dayEnd });
    }
    nearCheck('owner_money_day', Number(day.rows[0]!.total), dayCeiling);

    // 3. Owner month row of this payer class: money and tokens. Each class has its own row, so one class's use never
    //    spends another class's ceiling (plan use does not eat into units the person bought).
    // An organization-funded call has no personal month row: the organization and seat caps above are its ceilings.
    if (!funded) {
    const perClass = policy.owner.perClass[request.class as BudgetClass];
    const month = await client.query<{ money: string; tokens: string }>(`
      INSERT INTO budget_period_owner AS p(owner_id, kind, payer, period_start, period_end, reserved_micros, reserved_tokens)
      SELECT $1, 'month', $6, budget_period_start('month'), budget_period_end('month'), $2::bigint, $3::bigint
      WHERE $2::bigint <= $4::bigint AND $3::bigint <= $5::bigint
      ON CONFLICT (owner_id, kind, payer, period_start) DO UPDATE SET reserved_micros = p.reserved_micros + EXCLUDED.reserved_micros,
        reserved_tokens = p.reserved_tokens + EXCLUDED.reserved_tokens
      WHERE p.reserved_micros + p.spent_micros + EXCLUDED.reserved_micros <= $4::bigint
        AND p.reserved_tokens + p.spent_tokens + EXCLUDED.reserved_tokens <= $5::bigint
      RETURNING (p.reserved_micros + p.spent_micros)::text AS money, (p.reserved_tokens + p.spent_tokens)::text AS tokens`,
    [owner, estMicros, tokens, perClass.moneyMicrosPerMonth, perClass.tokensPerMonth, request.class]);
    if (month.rowCount !== 1) {
      const current = (await client.query<{ tokens: string }>(
        `SELECT (reserved_tokens + spent_tokens)::text AS tokens FROM budget_period_owner WHERE owner_id = $1 AND kind = 'month' AND payer = $2 AND period_start = budget_period_start('month')`, [owner, request.class])).rows[0];
      const tokenBound = Number(current?.tokens ?? 0) + tokens > perClass.tokensPerMonth;
      return refuse(tokenBound ? 'owner_tokens_month' : 'owner_money_month', { resetAt: started.monthEnd });
    }
    nearCheck('owner_money_month', Number(month.rows[0]!.money), perClass.moneyMicrosPerMonth);
    nearCheck('owner_tokens_month', Number(month.rows[0]!.tokens), perClass.tokensPerMonth);
    }

    // 4. Global day row: the provider-wide money budget and operations in flight. Taken last: the hottest row.
    const global = await client.query<{ total: string }>(`
      INSERT INTO budget_period_global AS g(kind, period_start, period_end, reserved_micros, open_operations)
      SELECT 'day', budget_period_start('day'), budget_period_end('day'), $1::bigint, 1
      WHERE $1::bigint <= $2::bigint AND 1 <= $3::int
      ON CONFLICT (kind, period_start) DO UPDATE SET reserved_micros = g.reserved_micros + EXCLUDED.reserved_micros,
        open_operations = g.open_operations + EXCLUDED.open_operations
      WHERE g.reserved_micros + g.spent_micros + EXCLUDED.reserved_micros <= $2::bigint AND g.open_operations + 1 <= $3::int
      RETURNING (g.reserved_micros + g.spent_micros)::text AS total`, [estMicros, policy.global.moneyMicrosPerDay, policy.global.openOperations]);
    if (global.rowCount !== 1) {
      const current = (await client.query<{ open: number }>(
        `SELECT open_operations AS open FROM budget_period_global WHERE kind = 'day' AND period_start = budget_period_start('day')`)).rows[0];
      if ((current?.open ?? 0) + 1 > policy.global.openOperations) return refuse('global_open_operations', { retryAfterSeconds: IN_FLIGHT_RETRY_SECONDS });
      return refuse('global_money_day', { resetAt: started.dayEnd });
    }
    nearCheck('global_money_day', Number(global.rows[0]!.total), policy.global.moneyMicrosPerDay);

    await client.query('UPDATE budget_reservation SET class = $2, holds_slot = true WHERE operation_id = $1', [request.operationId, request.class]);
    return { ok: true, hold: { operationId: request.operationId, class: request.class, estMicros, estTokens: tokens, policyVersion: started.version, near } };
  }

  /** Locks one reservation row for the rest of the transaction. Null: the operation was never in the ledger. */
  async lock(client: Client, operationId: string): Promise<ReservationRow | null> {
    const { rows } = await client.query<ReservationRow>(`
      SELECT operation_id, owner_id, feature, provider, model, class, state, est_input_tokens::text, est_output_tokens::text, audio_seconds::text,
        est_micros::text, price_version, policy_version, day_start, month_start, holds_slot, created_at, unknown_at
      FROM budget_reservation WHERE operation_id = $1 FOR UPDATE`, [operationId]);
    return rows[0] ?? null;
  }

  async #counters(client: Client, row: ReservationRow, delta: { reservedMicros: number; spentMicros: number; reservedTokens: number; spentTokens: number; slots: number }) {
    const owner = FOREGROUND.has(row.feature) && row.holds_slot ? delta.slots : 0;
    // DC-071: an organization-funded reservation books no personal money or tokens (its caps live in org-budget.ts) and has no personal month row.
    const org = row.class === 'org';
    const money = org ? { reservedMicros: 0, spentMicros: 0, reservedTokens: 0, spentTokens: 0 } : delta;
    const owned = (kind: 'day' | 'month', payer: string, start: Date, slots: number) => client.query(`
      UPDATE budget_period_owner SET reserved_micros = GREATEST(0, reserved_micros + $4::bigint), spent_micros = spent_micros + $5::bigint,
        reserved_tokens = GREATEST(0, reserved_tokens + $6::bigint), spent_tokens = spent_tokens + $7::bigint,
        open_operations = GREATEST(0, open_operations + $8::int)
      WHERE owner_id = $1 AND kind = $2 AND period_start = $3 AND payer = $9`,
    [row.owner_id, kind, start, money.reservedMicros, money.spentMicros, money.reservedTokens, money.spentTokens, slots, payer]);
    await owned('day', 'all', row.day_start, owner);
    if (row.class && !org) await owned('month', row.class, row.month_start, 0);
    await client.query(`
      UPDATE budget_period_global SET reserved_micros = GREATEST(0, reserved_micros + $2::bigint), spent_micros = spent_micros + $3::bigint,
        open_operations = GREATEST(0, open_operations + $4::int)
      WHERE kind = 'day' AND period_start = $1`,
    [row.day_start, delta.reservedMicros, delta.spentMicros, row.holds_slot ? delta.slots : 0]);
  }

  /**
   * A timeout: the provider may or may not have charged. The money stays RESERVED at the worst case (so a
   * retry loop cannot dodge the ceiling); only the operation slots are given back. Reconcile closes it later.
   */
  async hold(client: Client, row: ReservationRow): Promise<'held' | 'already'> {
    if (row.state !== 'reserved') return 'already';
    await this.#counters(client, row, { reservedMicros: 0, spentMicros: 0, reservedTokens: 0, spentTokens: 0, slots: -1 });
    await client.query(`UPDATE budget_reservation SET state = 'unknown', unknown_at = now(), holds_slot = false WHERE operation_id = $1`, [row.operation_id]);
    return 'held';
  }

  /** Closes the reservation exactly once: one spend entry, reserved money becomes spent money. */
  async finish(client: Client, row: ReservationRow, outcome: CloseOutcome, actual: { micros: number; tokens: number; basis: 'reported' | 'estimated' }) {
    const estTokens = Number(row.est_input_tokens) + Number(row.est_output_tokens);
    const closed = await client.query(`
      UPDATE budget_reservation SET state = $2, settled_at = now(), holds_slot = false
      WHERE operation_id = $1 AND state IN ('reserved','unknown')`, [row.operation_id, outcome]);
    if (closed.rowCount !== 1) return false;
    // DC-071: the organization lock comes before every counter, the order `take` uses. The organization side closes with the reservation.
    if (row.class === 'org') {
      await finishOrganizationBudget(client, row.operation_id, { feature: row.feature, outcome, basis: actual.basis, micros: actual.micros, tokens: actual.tokens, priceVersion: row.price_version });
    }
    await client.query(`
      INSERT INTO budget_spend(operation_id, owner_id, outcome, basis, micros, tokens, price_version)
      VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7)`, [row.operation_id, row.owner_id, outcome, actual.basis, actual.micros, actual.tokens, row.price_version]);
    await this.#counters(client, row, {
      reservedMicros: -Number(row.est_micros), spentMicros: actual.micros, reservedTokens: -estTokens, spentTokens: actual.tokens, slots: -1,
    });
    return true;
  }
}
