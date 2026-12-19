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
 */
import { ConfigurationError } from '../../config.js';
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { DomainError, type Client } from '../domain/http.js';
import { randomUUID } from 'node:crypto';

import { costMicros, PRICE_BOOK, priceFor, type PriceBook, type PriceUnit } from './pricing.js';
import type { PlanHold, PlanMeter, PlanRefusalReason } from './plan.js';

export type UsageFeature = 'command' | 'voice' | 'classification';
export type QuotaUnit = 'ai_job' | 'token' | 'audio_second';
export const DAY_SECONDS = 86_400;

/**
 * Starting values. They are NOT approved paid quotas: the funded quotas need the owner-approved unit
 * economics (DC-065). They bound what one account and the whole system can consume per UTC day.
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
}>;

export type Ticket = Readonly<{
  owner: string; feature: UsageFeature; model: string;
  inputTokens: number; outputTokens: number; audioSeconds: number;
  /** DC-058: the plan or wallet units held for this call; null when no plan meter is configured. */
  plan: PlanHold | null;
}>;

export type Refusal = Readonly<{
  /**
   * 'owner': this owner's daily quota. 'global': the system-wide quota. 'protection': provider protection is on.
   * 'plan' (DC-058): the account's plan or bought units do not cover this call; see `reason`.
   */
  scope: 'owner' | 'global' | 'protection' | 'plan';
  unit: QuotaUnit | 'provider_call' | 'cost';
  /** Seconds until a retry can succeed; null when waiting will not help (Free, or bought units used up). */
  retryAfterSeconds: number | null;
  reason?: PlanRefusalReason;
  resetAt?: Date | null;
}>;
export type Reserved = { ok: true; ticket: Ticket } | { ok: false; refusal: Refusal };

/** What the provider reported. Absent means "unknown": the reserved estimate is recorded as an estimate. */
export type ActualUsage = Readonly<{ inputTokens: number; outputTokens: number }>;

const tooLarge = (n: number) => !Number.isSafeInteger(n) || n < 0;

export class UsageGovernor {
  constructor(
    private readonly database: DatabaseDependency,
    readonly limits: UsageLimits = DEFAULT_USAGE_LIMITS,
    private readonly options: { provider?: string; book?: PriceBook; plan?: PlanMeter } = {},
  ) {}

  get plan() { return this.options.plan; }

  get provider() { return this.options.provider ?? 'openai'; }
  get book() { return this.options.book ?? PRICE_BOOK; }

  /**
   * Reserves the units for ONE provider call, atomically. Returns a refusal (nothing reserved) or a ticket.
   * Call `settle` with the ticket after the call. Throws only for infrastructure faults.
   */
  async reserve(request: Reservation): Promise<Reserved> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    const ticket: Ticket = {
      owner: request.owner.toLowerCase(), feature: request.feature, model: request.model,
      inputTokens: Math.ceil(request.inputTokens ?? 0), outputTokens: Math.ceil(request.outputTokens ?? 0),
      audioSeconds: Math.ceil(request.audioSeconds ?? 0), plan: null,
    };
    if ([ticket.inputTokens, ticket.outputTokens, ticket.audioSeconds].some(tooLarge)) throw new Error('Invalid usage reservation.');
    const tokens = ticket.inputTokens + ticket.outputTokens;
    const { limits } = this;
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
      if (plan) {
        const taken = await plan.take(client, {
          owner: ticket.owner, feature: ticket.feature, operationId: randomUUID(),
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
        return { result: { ok: true, ticket: { ...ticket, plan: taken.hold } } };
      }
      return { result: { ok: true, ticket } };
    });
    if (outcome.tripped) await this.trip('call_spike');
    return outcome.result;
  }

  /**
   * Records what one provider call used. `actual` is the provider's own report; without it the reserved
   * estimate is stored and marked 'estimated'. Never throws: a metering fault is logged (code only) and
   * the user's request is not failed for it. A deleted account's rows are simply not written.
   *
   * DC-058 `delivered`: false when the call failed and the person got nothing. Their plan or bought units are
   * released (customer credit), while the provider cost is still metered here (the incurred cost is preserved).
   */
  async settle(ticket: Ticket, actual?: ActualUsage | null, delivered = true): Promise<void> {
    try {
      await this.#settle(ticket, actual ?? null, delivered);
    } catch (error) {
      if ((error as { code?: unknown })?.code === '23503' || (error as { code?: unknown })?.code === 'PE410') return; // erased meanwhile
      logError('usage_settle_failed', error, { feature: ticket.feature });
    }
  }

  async #settle(ticket: Ticket, actual: ActualUsage | null, delivered: boolean) {
    if (!this.database.transaction) return;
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
    const tripped = await this.database.transaction(async (client) => {
      await client.query(`
        INSERT INTO usage_events(owner_id, feature, unit, quantity, basis, provider, model, price_version, cost_micros)
        SELECT $1::uuid, $2::text, u.unit, u.quantity, u.basis, $3::text, $4::text, $5::text, u.cost
        FROM unnest($6::text[], $7::bigint[], $8::text[], $9::bigint[]) AS u(unit, quantity, basis, cost)`,
      [ticket.owner, ticket.feature, this.provider, ticket.model, this.book.version,
        priced.map((row) => row.unit), priced.map((row) => row.quantity), priced.map((row) => row.basis), priced.map((row) => row.cost)]);
      if (tokenDelta !== 0) {
        // Actual use replaces the reserved estimate. Applied unconditionally: the spend already happened.
        await client.query(`
          UPDATE usage_quota_owner SET used = GREATEST(0, used + $2::bigint)
          WHERE owner_id=$1 AND unit='token' AND window_seconds=$3
            AND window_start = to_timestamp(floor(extract(epoch FROM now())/$3::int)*$3::int)`, [ticket.owner, tokenDelta, DAY_SECONDS]);
        await client.query(`
          UPDATE usage_quota_global SET used = GREATEST(0, used + $1::bigint)
          WHERE unit='token' AND window_seconds=$2
            AND window_start = to_timestamp(floor(extract(epoch FROM now())/$2::int)*$2::int)`, [tokenDelta, DAY_SECONDS]);
      }
      if (ticket.plan) await this.options.plan?.settle(client, ticket.plan, delivered);
      const used = await add(client, 'cost_micros', spike.windowSeconds, total);
      return used > spike.costMicrosPerWindow;
    });
    if (tripped) await this.trip('spend_spike');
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

/**
 * Maps a refusal to the existing error contract: owner quota 429 QUOTA_EXHAUSTED, system capacity 503 PROVIDER_UNAVAILABLE.
 * DC-058 plan refusals are 429 QUOTA_EXHAUSTED with their own message and, for a plan allowance, `reset_at`.
 */
export function refusalError(refusal: Refusal, noun: 'commands' | 'voice capture' | 'automatic classification') {
  if (refusal.scope === 'plan' && refusal.reason) {
    return new DomainError(429, 'QUOTA_EXHAUSTED', PLAN_MESSAGES[refusal.reason](noun), refusal.resetAt ?? undefined);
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
  const reserved = await governor.reserve(request);
  if (reserved.ok) return reserved.ticket;
  if (reserved.refusal.retryAfterSeconds !== null) void reply?.header('Retry-After', String(reserved.refusal.retryAfterSeconds));
  throw refusalError(reserved.refusal, noun);
}
