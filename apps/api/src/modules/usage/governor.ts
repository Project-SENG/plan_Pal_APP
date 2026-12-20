/**
 * DC-048: distributed quotas, metering and provider protection.
 *
 * One PostgreSQL row is the single source of truth for every counter, so any number of API replicas and
 * workers honor ONE quota. A reservation is a conditional increment (`ON CONFLICT DO UPDATE ... WHERE used + n <= limit`):
 * the check and the reservation are one atomic statement, and concurrent callers queue on the row lock.
 * Nothing is counted in process memory. Window starts come from the database clock, so replicas with
 * different clocks agree.
 *
 * Order inside one transaction: provider protection -> global call spike bucket -> global day counters ->
 * owner day counters. Any refusal rolls the counters back (savepoint), so a refused request uses nothing.
 * The provider is called only after `reserve` succeeds.
 *
 * Metering rows hold owner, feature, unit, quantity, provider, model, price version and cost: never text,
 * audio, titles or any other content.
 *
 * DC-065: with a `BudgetLedger` option the same transaction also takes the money, token, concurrency and request-window
 * ceilings and writes the reservation row (ledger.ts). The surface is reserve (admit), settle/commit (close exactly once,
 * keep the incurred cost) and reconcile (close what a crash or a timeout left open). Without the option nothing changes.
 */
import { ConfigurationError } from '../../config.js';
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { DomainError, type Client } from '../domain/http.js';
import { randomUUID } from 'node:crypto';

import { costMicros, PRICE_BOOK, priceFor, type PriceBook, type PriceUnit } from './pricing.js';
import { unitFor, type PlanHold, type PlanMeter, type PlanRefusalReason } from './plan.js';
import {
  estimateMicros, type BudgetLedger, type BudgetRefusal, type BudgetRefusalReason, type LedgerHold, type ReservationRow,
} from './ledger.js';
import { ORG_REFUSAL_REASONS } from './org-budget.js';
import type { BudgetClass } from './budget-policy.js';

export type UsageFeature = 'command' | 'voice' | 'classification';
export type QuotaUnit = 'ai_job' | 'token' | 'audio_second';
export const DAY_SECONDS = 86_400;

/**
 * Starting values. They are NOT approved paid quotas: the funded quotas need the owner-approved unit
 * economics (owner decision; DC-065 adds the money and token ceilings in the budget ledger). They bound what one account and the whole system can consume per UTC day.
 */
export type UsageLimits = Readonly<{
  owner: Readonly<{ aiJobsPerDay: number; tokensPerDay: number; audioSecondsPerDay: number }>;
  global: Readonly<{ aiJobsPerDay: number; tokensPerDay: number; audioSecondsPerDay: number }>;
  spike: Readonly<{ windowSeconds: number; callsPerWindow: number; costMicrosPerWindow: number; cooldownSeconds: number }>;
  /** Spend alert: total cost of one UTC day above this raises SpendOverBudget. */
  spendAlertMicrosPerDay: number;
}>;

export const DEFAULT_USAGE_LIMITS: UsageLimits = Object.freeze({
  owner: Object.freeze({ aiJobsPerDay: 500, tokensPerDay: 500_000, audioSecondsPerDay: 1_800 }),
  global: Object.freeze({ aiJobsPerDay: 150_000, tokensPerDay: 400_000_000, audioSecondsPerDay: 100_000 }), // about 2x the assumed 100k-account base case (docs/evidence/dc048/cost-model.md)
  spike: Object.freeze({ windowSeconds: 60, callsPerWindow: 600, costMicrosPerWindow: 5_000_000, cooldownSeconds: 120 }),
  spendAlertMicrosPerDay: 1_000_000_000, // 1,000 currency units a day (assumed prices); set from the real budget
});

/** Optional overrides (USAGE_*). Bad values stop startup and name the variable only, never the value. */
export function readUsageLimits(env: Readonly<Record<string, string | undefined>>): UsageLimits {
  const errors: string[] = [];
  const read = (name: string, fallback: number, max = 1_000_000_000_000) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = /^\d{1,13}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < 1 || value > max) { errors.push(name); return fallback; }
    return value;
  };
  const d = DEFAULT_USAGE_LIMITS;
  const limits: UsageLimits = {
    owner: {
      aiJobsPerDay: read('USAGE_OWNER_JOBS_PER_DAY', d.owner.aiJobsPerDay),
      tokensPerDay: read('USAGE_OWNER_TOKENS_PER_DAY', d.owner.tokensPerDay),
      audioSecondsPerDay: read('USAGE_OWNER_AUDIO_SECONDS_PER_DAY', d.owner.audioSecondsPerDay),
    },
    global: {
      aiJobsPerDay: read('USAGE_GLOBAL_JOBS_PER_DAY', d.global.aiJobsPerDay),
      tokensPerDay: read('USAGE_GLOBAL_TOKENS_PER_DAY', d.global.tokensPerDay),
      audioSecondsPerDay: read('USAGE_GLOBAL_AUDIO_SECONDS_PER_DAY', d.global.audioSecondsPerDay),
    },
    spike: {
      windowSeconds: read('USAGE_SPIKE_WINDOW_SECONDS', d.spike.windowSeconds, 3600),
      callsPerWindow: read('USAGE_SPIKE_CALLS_PER_WINDOW', d.spike.callsPerWindow),
      costMicrosPerWindow: read('USAGE_SPIKE_COST_MICROS_PER_WINDOW', d.spike.costMicrosPerWindow),
      cooldownSeconds: read('USAGE_PROTECTION_COOLDOWN_SECONDS', d.spike.cooldownSeconds, 86_400),
    },
    spendAlertMicrosPerDay: read('USAGE_SPEND_ALERT_MICROS_PER_DAY', d.spendAlertMicrosPerDay),
  };
  if (errors.length) throw new ConfigurationError(errors);
  return Object.freeze(limits);
}

export type Reservation = Readonly<{
  owner: string;
  feature: UsageFeature;
  model: string;
  /** Upper-bound estimates, from lengths and configured maxima only. */
  inputTokens?: number;
  outputTokens?: number;
  audioSeconds?: number;
  /** DC-058: the owner is on this feature's funded-test-account allow-list. */
  funded?: boolean;
  /** DC-058: background work (classification) never spends bought units. */
  background?: boolean;
  /**
   * DC-065: the idempotency key of this provider call. The same operation id is admitted once: a repeat is
   * refused as `duplicate_operation` and never charged again. Absent: a fresh random id (one call, one charge).
   */
  operationId?: string;
  /**
   * DC-071: the explicit funding context. Present: the call is funded by this organization and ONLY by it (the caller must be an
   * active seat; the per-seat and aggregate caps are taken in the same transaction). It never falls back to the personal plan,
   * the DC-067 wallet or a funded allowance. Absent: the call is personal and never charges an organization. There is no implicit choice.
   */
  organizationId?: string;
}>;

export type Ticket = Readonly<{
  owner: string; feature: UsageFeature; model: string;
  inputTokens: number; outputTokens: number; audioSeconds: number;
  /** DC-058: the plan or wallet units held for this call; null when no plan meter is configured. */
  plan: PlanHold | null;
  /** DC-065: the operation id (also the key of the plan ledger row) and the budget ledger hold; null without a ledger. */
  operationId: string;
  ledger: LedgerHold | null;
}>;

export type Refusal = Readonly<{
  /**
   * 'owner': this owner's daily quota. 'global': the system-wide quota. 'protection': provider protection is on.
   * 'plan' (DC-058): the account's plan or bought units do not cover this call; see `reason`.
   */
  scope: 'owner' | 'global' | 'protection' | 'plan' | 'operation' | 'organization';
  unit: QuotaUnit | 'provider_call' | 'cost' | 'money' | 'request' | 'operation';
  /** Seconds until a retry can succeed; null when waiting will not help (Free, or bought units used up). */
  retryAfterSeconds: number | null;
  /** DC-058 plan reasons and DC-065 budget reasons: a stable set, see docs/runbooks/budget-ledger.md. */
  reason?: PlanRefusalReason | BudgetRefusalReason;
  resetAt?: Date | null;
  /** DC-065 duplicate_operation: where the earlier reservation with this operation id stands. */
  existing?: BudgetRefusal['existing'];
}>;
export type Reserved = { ok: true; ticket: Ticket } | { ok: false; refusal: Refusal };

/** What the provider reported. Absent means "unknown": the reserved estimate is recorded as an estimate. */
export type ActualUsage = Readonly<{ inputTokens: number; outputTokens: number }>;

const tooLarge = (n: number) => !Number.isSafeInteger(n) || n < 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type SettleOutcome = 'delivered' | 'failed' | 'unknown' | 'reconciled';
type Settled = { kind: 'already' } | { kind: 'held' } | { kind: 'closed'; outcome: SettleOutcome; micros: number };
export type ReconcileResult = Readonly<{ examined: number; reconciled: number; microsSpent: number }>;

export class UsageGovernor {
  constructor(
    private readonly database: DatabaseDependency,
    readonly limits: UsageLimits = DEFAULT_USAGE_LIMITS,
    private readonly options: { provider?: string; book?: PriceBook; plan?: PlanMeter; ledger?: BudgetLedger } = {},
  ) {}

  get plan() { return this.options.plan; }
  get ledger() { return this.options.ledger; }

  get provider() { return this.options.provider ?? 'openai'; }
  get book() { return this.options.book ?? PRICE_BOOK; }

  /**
   * Reserves the units for ONE provider call, atomically. Returns a refusal (nothing reserved) or a ticket.
   * Call `settle` with the ticket after the call. Throws only for infrastructure faults.
   */
  async reserve(request: Reservation): Promise<Reserved> {
    let result = await this.#reserveOnce(request);
    // DC-065: the one foreground slot is held by a request that a crash or a kill left open. Requests that old cannot still be
    // running (a provider call is capped at 20 s), so close them now, keeping their worst-case cost, and try once more. The
    // person is not locked out until the scheduled reconcile, or until midnight UTC if that job is not running.
    if (!result.ok && result.refusal.reason === 'owner_open_operations' && this.options.ledger) {
      const healed = await this.reconcile({ owner: request.owner.toLowerCase(), staleForegroundOnly: true });
      if (healed.reconciled > 0) result = await this.#reserveOnce(request);
    }
    if (this.options.ledger) this.#emitReserve(result, request.feature);
    return result;
  }

  async #reserveOnce(request: Reservation): Promise<Reserved> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    const ticket: Ticket = {
      owner: request.owner.toLowerCase(), feature: request.feature, model: request.model,
      inputTokens: Math.ceil(request.inputTokens ?? 0), outputTokens: Math.ceil(request.outputTokens ?? 0),
      audioSeconds: Math.ceil(request.audioSeconds ?? 0), plan: null, operationId: request.operationId ?? randomUUID(), ledger: null,
    };
    if ([ticket.inputTokens, ticket.outputTokens, ticket.audioSeconds].some(tooLarge)) throw new Error('Invalid usage reservation.');
    if (request.operationId !== undefined && !UUID.test(request.operationId)) throw new Error('Invalid usage reservation.');
    const tokens = ticket.inputTokens + ticket.outputTokens;
    const { limits } = this;
    const { ledger } = this.options;
    // DC-071: organization funding needs the ledger (its caps are taken there). Without it the call is refused, never charged elsewhere.
    if (request.organizationId !== undefined && !ledger) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'AI is unavailable right now. Nothing was changed. You can still add and plan tasks yourself.');
    const outcome = await this.database.transaction(async (client): Promise<{ result: Reserved; tripped?: 'call_spike' }> => {
      // An erased owner stays erased: the tombstone trigger refuses this insert (PE410).
      await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [ticket.owner]);
      const state = (await client.query<{ wait: number; now_epoch: number }>(`
        SELECT CASE WHEN tripped_until > now() THEN ceil(extract(epoch FROM tripped_until - now()))::int ELSE 0 END AS wait,
          extract(epoch FROM now())::float8 AS now_epoch FROM provider_protection WHERE id = 1`)).rows[0];
      if (!state) throw new Error('provider_protection row is missing.');
      const retryIn = (windowSeconds: number) => Math.max(1, Math.ceil(windowSeconds - (state.now_epoch % windowSeconds)));
      if (state.wait > 0) return { result: { ok: false, refusal: { scope: 'protection', unit: 'provider_call', retryAfterSeconds: state.wait } } };

      await client.query('SAVEPOINT reserve');
      const refuse = async (refusal: Refusal, tripped?: 'call_spike') => {
        await client.query('ROLLBACK TO SAVEPOINT reserve');
        return { result: { ok: false, refusal } as Reserved, ...(tripped ? { tripped } : {}) };
      };
      const fromBudget = (budget: BudgetRefusal): Refusal => ({
        scope: budget.scope, unit: budget.unit, reason: budget.reason, resetAt: budget.resetAt, ...(budget.existing ? { existing: budget.existing } : {}),
        retryAfterSeconds: budget.retryAfterSeconds ?? (budget.resetAt ? Math.max(1, Math.ceil((budget.resetAt.getTime() - state.now_epoch * 1000) / 1000)) : null),
      });
      // DC-065: policy, per-request bounds and the reservation row (the idempotency check) come first, before any counter moves.
      const estimate = { inputTokens: ticket.inputTokens, outputTokens: ticket.outputTokens, audioSeconds: ticket.audioSeconds };
      const estMicros = ledger ? estimateMicros(this.book, this.provider, ticket.model, estimate, new Date().toISOString()) : 0;
      const begun = ledger ? await ledger.begin(client, {
        operationId: ticket.operationId, owner: ticket.owner, feature: ticket.feature, provider: this.provider, model: ticket.model,
        estimate, estMicros, priceVersion: this.book.version,
      }) : null;
      if (begun && !begun.ok) return refuse(fromBudget(begun.refusal));

      const { spike } = limits;
      if (!await take(client, 'global', null, 'provider_call', spike.windowSeconds, 1, spike.callsPerWindow)) {
        return refuse({ scope: 'protection', unit: 'provider_call', retryAfterSeconds: spike.cooldownSeconds }, 'call_spike');
      }
      const checks: Array<[scope: 'global' | 'owner', unit: QuotaUnit, quantity: number, limit: number]> = [
        ['global', 'ai_job', 1, limits.global.aiJobsPerDay],
        ['global', 'token', tokens, limits.global.tokensPerDay],
        ['global', 'audio_second', ticket.audioSeconds, limits.global.audioSecondsPerDay],
        ['owner', 'ai_job', 1, limits.owner.aiJobsPerDay],
        ['owner', 'token', tokens, limits.owner.tokensPerDay],
        ['owner', 'audio_second', ticket.audioSeconds, limits.owner.audioSecondsPerDay],
      ];
      for (const [scope, unit, quantity, limit] of checks) {
        if (quantity === 0) continue;
        if (!await take(client, scope, scope === 'owner' ? ticket.owner : null, unit, DAY_SECONDS, quantity, limit)) {
          return refuse({ scope, unit, retryAfterSeconds: retryIn(DAY_SECONDS) });
        }
      }
      // DC-058: the plan or bought units, in the same transaction, so a refusal also returns the DC-048 counters.
      const { plan } = this.options;
      let planHold: PlanHold | null = null;
      if (plan && request.organizationId === undefined) { // DC-071: a funded call has no plan, wallet or allowance step
        const taken = await plan.take(client, {
          owner: ticket.owner, feature: ticket.feature, operationId: ticket.operationId,
          quantity: ticket.feature === 'voice' ? ticket.audioSeconds : 1,
          funded: request.funded ?? false, spendWallet: !(request.background ?? false),
        });
        if (!taken.ok) {
          const { reason, unit, resetAt } = taken.refusal;
          return refuse({
            scope: 'plan', unit: unit === 'ai_job' ? 'ai_job' : 'audio_second', reason, resetAt,
            retryAfterSeconds: resetAt ? Math.max(1, Math.ceil((resetAt.getTime() - state.now_epoch * 1000) / 1000)) : null,
          });
        }
        planHold = taken.hold;
      }
      // DC-065: money, tokens by payer class, operations in flight and request windows, in the same transaction.
      let hold: LedgerHold | null = null;
      if (ledger && begun?.ok) {
        const payer: BudgetClass | 'org' = request.organizationId !== undefined ? 'org' : !planHold ? 'funded' : planHold.source === 'plan' ? (planHold.tier ?? 'pro') : planHold.source;
        const took = await ledger.take(client, begun, {
          operationId: ticket.operationId, owner: ticket.owner, feature: ticket.feature, class: payer, estMicros, tokens, nowEpoch: state.now_epoch,
          ...(request.organizationId !== undefined ? { organizationId: request.organizationId } : {}),
        });
        if (!took.ok) return refuse(fromBudget(took.refusal));
        hold = took.hold;
      }
      return { result: { ok: true, ticket: { ...ticket, plan: planHold, ledger: hold } } };
    });
    if (outcome.tripped) await this.trip('call_spike');
    return outcome.result;
  }

  /** DC-065 metrics after the transaction is final: admitted, refused by reason, and ceilings nearly reached. No content, no owner. */
  #emitReserve(result: Reserved, feature: UsageFeature) {
    if (result.ok) {
      logEvent('budget_admitted', { feature, class: result.ticket.ledger?.class, policy_version: result.ticket.ledger?.policyVersion }, [{ name: 'BudgetAdmitted', value: 1, unit: 'Count' }]);
      for (const name of result.ticket.ledger?.near ?? []) logEvent('budget_near_ceiling', { ceiling: name, feature }, [{ name: 'BudgetNearCeiling', value: 1, unit: 'Count' }]);
      return;
    }
    const reason = refusalReason(result.refusal);
    logEvent('budget_refused', { feature, reason }, [{ name: 'BudgetRefused', value: 1, unit: 'Count' }, { name: `BudgetRefused_${reason}`, value: 1, unit: 'Count' }]);
  }

  /**
   * Records what one provider call used and closes its reservation exactly once (the commit). `actual` is the provider's own
   * report; without it the reserved estimate is stored and marked 'estimated'. Never throws: a metering fault is logged (code
   * only) and the user's request is not failed for it. A deleted account's rows are simply not written.
   *
   * DC-058 `delivered`: false when the call failed and the person got nothing. Their plan or bought units are
   * released (customer credit), while the provider cost is still metered here (the incurred cost is preserved).
   * DC-065 `delivered` 'unknown': the call timed out and the provider may have charged. The customer units are
   * released, but the money stays reserved at the worst case until `reconcile` (without a ledger it counts as failed).
   * Settling the same ticket again writes nothing (with a ledger).
   */
  async settle(ticket: Ticket, actual?: ActualUsage | null, delivered: boolean | 'unknown' = true): Promise<void> {
    try {
      const done = await this.#settle(ticket, actual ?? null, delivered === 'unknown' ? 'unknown' : delivered ? 'delivered' : 'failed');
      if (this.options.ledger && done) this.#emitSettle(done, ticket.feature);
    } catch (error) {
      if ((error as { code?: unknown })?.code === '23503' || (error as { code?: unknown })?.code === 'PE410') return; // erased meanwhile
      logError('usage_settle_failed', error, { feature: ticket.feature });
    }
  }

  #emitSettle(done: Settled, feature: UsageFeature) {
    if (done.kind === 'already') return;
    if (done.kind === 'held') {
      logEvent('budget_unknown', { feature }, [{ name: 'BudgetUnknown', value: 1, unit: 'Count' }, { name: 'BudgetReleased', value: 1, unit: 'Count' }]);
      return;
    }
    const name = done.outcome === 'delivered' ? 'BudgetCommitted' : done.outcome === 'reconciled' ? 'BudgetReconciled' : 'BudgetFailed';
    logEvent('budget_closed', { feature, outcome: done.outcome }, [
      { name, value: 1, unit: 'Count' }, { name: 'BudgetSpendMicros', value: done.micros, unit: 'Count' },
      ...(done.outcome === 'delivered' ? [] : [{ name: 'BudgetReleased', value: 1, unit: 'Count' as const }]),
    ]);
  }

  async #settle(ticket: Ticket, actual: ActualUsage | null, requested: SettleOutcome): Promise<Settled | null> {
    if (!this.database.transaction) return null;
    const { ledger } = this.options;
    const basis = actual ? 'reported' : 'estimated';
    const input = actual ? Math.max(0, Math.round(actual.inputTokens)) : ticket.inputTokens;
    const output = actual ? Math.max(0, Math.round(actual.outputTokens)) : ticket.outputTokens;
    const at = new Date().toISOString();
    const rows: Array<{ unit: PriceUnit; quantity: number; basis: string }> = [
      { unit: 'ai_job', quantity: 1, basis: 'reported' }, // a call was made: that is certain
      { unit: 'input_token', quantity: input, basis },
      { unit: 'output_token', quantity: output, basis },
      { unit: 'audio_second', quantity: ticket.audioSeconds, basis: 'reported' }, // measured from the recording bytes
    ];
    const priced = rows.filter((row) => row.quantity > 0).map((row) => {
      const entry = priceFor(this.provider, ticket.model, row.unit, at, this.book);
      return { ...row, cost: costMicros(entry, row.quantity) };
    });
    const total = priced.reduce((sum, row) => sum + row.cost, 0);
    const tokenDelta = (input + output) - (ticket.inputTokens + ticket.outputTokens);
    const { spike } = this.limits;
    const done = await this.database.transaction(async (client): Promise<Settled & { tripped?: boolean }> => {
      // DC-065: the reservation row is locked first. A second settle of the same operation finds it closed and writes nothing.
      let row: ReservationRow | null = null;
      if (ledger && ticket.ledger) {
        row = await ledger.lock(client, ticket.operationId);
        if (row && row.state !== 'reserved' && row.state !== 'unknown') return { kind: 'already' };
        if (row && requested === 'unknown' && row.state === 'unknown') return { kind: 'already' };
      }
      const outcome: SettleOutcome = requested === 'unknown' && !row ? 'failed' : requested;
      if (ledger && row && outcome === 'unknown') {
        // Timeout: customer units go back now, the money stays reserved until reconcile.
        if (ticket.plan) await this.options.plan?.settle(client, ticket.plan, false);
        await ledger.hold(client, row);
        return { kind: 'held' };
      }
      await client.query(`
        INSERT INTO usage_events(owner_id, feature, unit, quantity, basis, provider, model, price_version, cost_micros)
        SELECT $1::uuid, $2::text, u.unit, u.quantity, u.basis, $3::text, $4::text, $5::text, u.cost
        FROM unnest($6::text[], $7::bigint[], $8::text[], $9::bigint[]) AS u(unit, quantity, basis, cost)`,
      [ticket.owner, ticket.feature, this.provider, ticket.model, this.book.version,
        priced.map((row) => row.unit), priced.map((row) => row.quantity), priced.map((row) => row.basis), priced.map((row) => row.cost)]);
      if (tokenDelta !== 0) {
        // Actual use replaces the reserved estimate. Applied unconditionally: the spend already happened.
        // Global before owner, the order `reserve` takes the same rows, so the two cannot wait on each other.
        await client.query(`
          UPDATE usage_quota_global SET used = GREATEST(0, used + $1::bigint)
          WHERE unit='token' AND window_seconds=$2
            AND window_start = to_timestamp(floor(extract(epoch FROM now())/$2::int)*$2::int)`, [tokenDelta, DAY_SECONDS]);
        await client.query(`
          UPDATE usage_quota_owner SET used = GREATEST(0, used + $2::bigint)
          WHERE owner_id=$1 AND unit='token' AND window_seconds=$3
            AND window_start = to_timestamp(floor(extract(epoch FROM now())/$3::int)*$3::int)`, [ticket.owner, tokenDelta, DAY_SECONDS]);
      }
      if (ticket.plan) await this.options.plan?.settle(client, ticket.plan, outcome === 'delivered');
      if (ledger && row) {
        await ledger.finish(client, row, outcome === 'delivered' ? 'committed' : outcome === 'reconciled' ? 'reconciled' : 'failed',
          { micros: total, tokens: input + output, basis });
      }
      // A reconciled reservation was spent when the crash or timeout happened, not now. Counting it in the current spike
      // window would let a large backlog trip provider protection for everyone, so it only enters the ledger and the day counters.
      if (outcome === 'reconciled') return { kind: 'closed', outcome, micros: total, tripped: false };
      const used = await add(client, 'cost_micros', spike.windowSeconds, total);
      return { kind: 'closed', outcome, micros: total, tripped: used > spike.costMicrosPerWindow };
    });
    if (done.kind === 'closed' && done.tripped) await this.trip('spend_spike');
    return done;
  }

  /**
   * DC-065 reconcile: closes reservations a crash or a timeout left open. A 'reserved' row older than the policy's
   * reservedMaxAgeSeconds (default 900 s), a foreground (command, voice) 'reserved' row older than
   * foregroundReservedMaxAgeSeconds (default 120 s; a provider call is capped at 20 s) and an 'unknown' row older than
   * unknownHoldSeconds (default 3600 s) are closed at the reserved worst-case estimate (basis 'estimated'): the
   * provider may have charged, so the cost is kept, and the customer's units are released. With `operationId` (and the
   * provider's own `actual` usage, when known) exactly that operation is closed. With `owner` and `staleForegroundOnly`
   * only that person's stale foreground rows are closed (what `reserve` does when their one slot is taken).
   * Safe to run concurrently and repeatedly.
   */
  async reconcile(options: { operationId?: string; actual?: ActualUsage | null; limit?: number; owner?: string; staleForegroundOnly?: boolean } = {}): Promise<ReconcileResult> {
    const { ledger } = this.options;
    if (!ledger || !this.database.transaction) return { examined: 0, reconciled: 0, microsSpent: 0 };
    const candidates = await this.database.transaction(async (client) => {
      const { policy } = await ledger.policy(client);
      const limit = Math.min(Math.max(1, options.limit ?? policy.reconcile.batch), 10_000);
      if (options.operationId) {
        const { rows } = await client.query<{ operation_id: string }>(
          `SELECT operation_id FROM budget_reservation WHERE operation_id = $1 AND state IN ('reserved','unknown')`, [options.operationId]);
        return rows.map((row) => row.operation_id);
      }
      const { rows } = await client.query<{ operation_id: string }>(`
        SELECT operation_id FROM budget_reservation
        WHERE ($5::uuid IS NULL OR owner_id = $5::uuid)
          AND ((state = 'reserved' AND feature IN ('command','voice') AND created_at <= now() - make_interval(secs => $4::int))
            OR (NOT $6::boolean AND state = 'reserved' AND created_at <= now() - make_interval(secs => $1::int))
            OR (NOT $6::boolean AND state = 'unknown' AND unknown_at <= now() - make_interval(secs => $2::int)))
        ORDER BY created_at LIMIT $3`,
      [policy.reconcile.reservedMaxAgeSeconds, policy.reconcile.unknownHoldSeconds, limit, policy.reconcile.foregroundReservedMaxAgeSeconds,
        options.owner ?? null, options.staleForegroundOnly ?? false]);
      return rows.map((row) => row.operation_id);
    });
    let reconciled = 0, microsSpent = 0;
    for (const operationId of candidates) {
      const ticket = await this.database.transaction((client) => this.#ticketOf(client, operationId));
      if (!ticket) continue;
      const done = await this.#settle(ticket, options.actual ?? null, 'reconciled');
      if (done?.kind === 'closed') { reconciled += 1; microsSpent += done.micros; this.#emitSettle(done, ticket.feature); }
    }
    return { examined: candidates.length, reconciled, microsSpent };
  }

  async #ticketOf(client: Client, operationId: string): Promise<Ticket | null> {
    const row = await this.options.ledger!.lock(client, operationId);
    if (!row || (row.state !== 'reserved' && row.state !== 'unknown')) return null;
    const feature = row.feature as UsageFeature;
    const klass: BudgetClass | 'org' = row.class ?? 'funded';
    // DC-071: an organization-funded reservation holds no plan or wallet units, so closing it can never touch them.
    const plan: PlanHold | null = this.options.plan && klass !== 'org' ? {
      operationId, unit: unitFor(feature), quantity: 1, source: klass === 'wallet' ? 'wallet' : klass === 'funded' ? 'funded' : 'plan',
      tier: klass === 'pro' || klass === 'pro_plus' ? klass : null, walletId: null, periodEnd: null,
    } : null;
    return {
      owner: row.owner_id, feature, model: row.model, inputTokens: Number(row.est_input_tokens), outputTokens: Number(row.est_output_tokens),
      audioSeconds: Number(row.audio_seconds), plan, operationId,
      ledger: { operationId, class: klass, estMicros: Number(row.est_micros), estTokens: Number(row.est_input_tokens) + Number(row.est_output_tokens), policyVersion: row.policy_version, near: [] },
    };
  }

  /** Turns protection on for the cooldown. Counts and alerts only when it was off, so one spike pages once. */
  async trip(reason: 'call_spike' | 'spend_spike'): Promise<boolean> {
    if (!this.database.transaction) return false;
    const newly = await this.database.transaction(async (client) => (await client.query(`
      UPDATE provider_protection SET tripped_until = now() + make_interval(secs => $1::int), trip_count = trip_count + 1,
        last_reason = $2, last_tripped_at = now()
      WHERE id = 1 AND tripped_until <= now() RETURNING trip_count`, [this.limits.spike.cooldownSeconds, reason])).rowCount === 1);
    if (newly) logEvent('provider_protection', { reason, cooldown_seconds: this.limits.spike.cooldownSeconds }, [{ name: 'ProviderProtectionTrips', value: 1, unit: 'Count' }]);
    return newly;
  }
}

/** Atomic conditional increment of one counter; false when it would pass `limit`. */
async function take(client: Client, scope: 'global' | 'owner', owner: string | null, unit: string, windowSeconds: number, quantity: number, limit: number) {
  if (quantity > limit) return false; // the first insert has no WHERE, so reject an oversized request up front
  const start = 'to_timestamp(floor(extract(epoch FROM now())/$2::int)*$2::int)';
  const { rowCount } = scope === 'global'
    ? await client.query(`
        INSERT INTO usage_quota_global AS q(unit, window_seconds, window_start, used)
        VALUES ($1, $2::int, ${start}, $3::bigint)
        ON CONFLICT (unit, window_seconds, window_start) DO UPDATE SET used = q.used + EXCLUDED.used
        WHERE q.used + EXCLUDED.used <= $4::bigint`, [unit, windowSeconds, quantity, limit])
    : await client.query(`
        INSERT INTO usage_quota_owner AS q(owner_id, unit, window_seconds, window_start, used)
        VALUES ($5, $1, $2::int, ${start}, $3::bigint)
        ON CONFLICT (owner_id, unit, window_seconds, window_start) DO UPDATE SET used = q.used + EXCLUDED.used
        WHERE q.used + EXCLUDED.used <= $4::bigint`, [unit, windowSeconds, quantity, limit, owner]);
  return rowCount === 1;
}

/** Unconditional add to a global counter; returns the new total. */
async function add(client: Client, unit: string, windowSeconds: number, quantity: number) {
  const { rows } = await client.query<{ used: string }>(`
    INSERT INTO usage_quota_global AS q(unit, window_seconds, window_start, used)
    VALUES ($1, $2::int, to_timestamp(floor(extract(epoch FROM now())/$2::int)*$2::int), $3::bigint)
    ON CONFLICT (unit, window_seconds, window_start) DO UPDATE SET used = q.used + EXCLUDED.used
    RETURNING q.used::text AS used`, [unit, windowSeconds, quantity]);
  return Number(rows[0]!.used);
}

const PLAN_MESSAGES: Readonly<Record<PlanRefusalReason, (noun: string) => string>> = {
  free_plan: (noun) => `${noun[0]!.toUpperCase()}${noun.slice(1)} ${noun === 'voice capture' ? 'is' : 'are'} part of paid plans. You can still add and plan tasks yourself for free.`,
  plan_allowance: (noun) => `You have used this month's ${noun} allowance in your plan. It renews on the date shown. You can still add and plan tasks yourself.`,
  wallet_empty: (noun) => `You have used all the ${noun} you bought. You can still add and plan tasks yourself.`,
};

/** The stable name a refusal gets in metrics and logs: DC-065 and DC-058 reasons as they are, DC-048 ones by scope and unit. */
export function refusalReason(refusal: Refusal): string {
  if (refusal.reason) return refusal.reason;
  if (refusal.scope === 'protection') return 'provider_protection';
  return `${refusal.scope}_daily_${refusal.unit}`;
}

const BUDGET_REASONS: ReadonlySet<string> = new Set<BudgetRefusalReason>([
  'request_too_large', 'owner_rate_minute', 'owner_rate_day', 'owner_open_operations', 'owner_money_day', 'owner_money_month',
  'owner_tokens_month', 'global_money_day', 'global_open_operations', 'duplicate_operation', 'policy_invalid', ...ORG_REFUSAL_REASONS,
]);

/**
 * DC-065 refusals on the existing error contract (no new codes, no new fields): budget exhausted 429 QUOTA_EXHAUSTED with
 * `reset_at`; request windows and operations in flight 429 RATE_LIMITED; the global budget stop 503 PROVIDER_UNAVAILABLE with
 * `reset_at`; a repeated operation 409 IDEMPOTENCY_KEY_REUSED; an oversized request 422 VALIDATION_ERROR. The stable `reason`
 * names the cause in metrics and logs. Every message says manual work still works.
 */
function budgetError(refusal: Refusal, noun: string) {
  const resetAt = refusal.resetAt ?? undefined;
  const manual = 'You can still add and plan tasks yourself.';
  switch (refusal.reason as BudgetRefusalReason) {
    case 'request_too_large': return new DomainError(422, 'VALIDATION_ERROR', `This request is too large for ${noun}. Split it into smaller parts. ${manual}`);
    case 'owner_rate_minute': return new DomainError(429, 'RATE_LIMITED', `Too many requests for ${noun} in the last minute. Wait a moment and try again.`, resetAt);
    case 'owner_rate_day': return new DomainError(429, 'RATE_LIMITED', `You have reached the daily limit for ${noun}. ${manual}`, resetAt);
    case 'owner_open_operations': return new DomainError(429, 'RATE_LIMITED', `Another AI request is still running. Wait for it to finish.`);
    case 'owner_money_day': return new DomainError(429, 'QUOTA_EXHAUSTED', `You have used today's AI budget for ${noun}. It renews at the time shown. ${manual}`, resetAt);
    case 'owner_money_month':
    case 'owner_tokens_month': return new DomainError(429, 'QUOTA_EXHAUSTED', `You have used this month's AI budget for ${noun}. It renews at the time shown. ${manual}`, resetAt);
    case 'global_money_day': return new DomainError(503, 'PROVIDER_UNAVAILABLE', `AI is paused for now to keep costs within budget. Nothing was changed. It resumes at the time shown. ${manual}`, resetAt);
    case 'org_not_member':
    case 'org_not_funded': return new DomainError(403, 'FORBIDDEN', `Your organization cannot fund ${noun} for you. Nothing was charged. ${manual}`);
    case 'org_suspended': return new DomainError(403, 'ORG_FUNDING_SUSPENDED', `Your organization's AI funding is suspended. Nothing was charged. ${manual}`);
    case 'org_money_day': case 'org_tokens_day': case 'seat_money_day': case 'seat_tokens_day':
      return new DomainError(429, 'QUOTA_EXHAUSTED', `Your organization's AI budget for ${noun} is used up for today. It renews at the time shown. Nothing was charged to your own account. ${manual}`, resetAt);
    case 'org_money_month': case 'org_tokens_month': case 'seat_money_month': case 'seat_tokens_month':
      return new DomainError(429, 'QUOTA_EXHAUSTED', `Your organization's AI budget for ${noun} is used up for this month. It renews at the time shown. Nothing was charged to your own account. ${manual}`, resetAt);
    case 'duplicate_operation': return new DomainError(409, 'IDEMPOTENCY_KEY_REUSED', 'This request was already received. Check its result before sending it again.');
    default: return new DomainError(503, 'PROVIDER_UNAVAILABLE', `AI is unavailable right now. Nothing was changed. Try again later. ${manual}`);
  }
}

/**
 * Maps a refusal to the existing error contract: owner quota 429 QUOTA_EXHAUSTED, system capacity 503 PROVIDER_UNAVAILABLE.
 * DC-058 plan refusals are 429 QUOTA_EXHAUSTED with their own message and, for a plan allowance, `reset_at`.
 */
export function refusalError(refusal: Refusal, noun: 'commands' | 'voice capture' | 'automatic classification') {
  if (refusal.reason && BUDGET_REASONS.has(refusal.reason)) return budgetError(refusal, noun);
  if (refusal.scope === 'plan' && refusal.reason) {
    return new DomainError(429, 'QUOTA_EXHAUSTED', PLAN_MESSAGES[refusal.reason as PlanRefusalReason](noun), refusal.resetAt ?? undefined);
  }
  if (refusal.scope === 'owner') {
    return new DomainError(429, 'QUOTA_EXHAUSTED', `You have used your daily allowance for ${noun}. You can still add and plan tasks yourself.`);
  }
  return new DomainError(503, 'PROVIDER_UNAVAILABLE', `${noun[0]!.toUpperCase()}${noun.slice(1)} ${noun === 'voice capture' ? 'is' : 'are'} busy right now. Nothing was changed. Try again later or add tasks yourself.`);
}

/**
 * Route helper: reserve or throw the mapped error with a Retry-After header. Without a governor
 * (tests and tools that do not configure one) it admits, so existing behavior is unchanged.
 */
export async function admit(
  governor: UsageGovernor | undefined, reply: { header(name: string, value: string): unknown } | undefined,
  request: Reservation, noun: Parameters<typeof refusalError>[1],
): Promise<Ticket | null> {
  if (!governor) return null;
  let reserved: Reserved;
  try { reserved = await governor.reserve(request); } catch (error) {
    // DC-065: an unavailable budget service fails closed for AI only. Manual work does not pass through here.
    if (error instanceof DomainError) throw error;
    logError('usage_reserve_failed', error, { feature: request.feature });
    throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'AI is unavailable right now. Nothing was changed. You can still add and plan tasks yourself.');
  }
  if (reserved.ok) return reserved.ticket;
  if (reserved.refusal.retryAfterSeconds !== null) void reply?.header('Retry-After', String(reserved.refusal.retryAfterSeconds));
  throw refusalError(reserved.refusal, noun);
}
