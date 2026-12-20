/**
 * DC-058: plan-aware metering.
 *
 * Two authorizations, kept apart:
 *   core      tasks, lists, sync, manual and deterministic planning. Every account, Free included. Never reads
 *             anything in this file.
 *   provider  paid AI and voice work that calls a provider. Allowed only from one of these sources, in order:
 *               1. plan     a verified store subscription (DC-056) with allowance left this period
 *               2. wallet   units the account bought (only those units, never more)
 *               3. funded   a funded test account on the existing allow-list (DC-029/DC-048 daily limits only)
 *             A Free account with none of these is refused before any provider call.
 *
 * Periods are by the database clock, so every replica agrees on the reset. DC-066: the counter belongs to the owner. While the
 * owner's plan_usage row for a unit is still running, every subscription (new ref, other store, upgrade) meters in it; when
 * none is running, a subscription with an anchor opens its monthly anniversary window (entitlements/grants.ts), which for an
 * annual plan means a fresh allowance every month of the year, granted exactly once. A subscription without an anchor (written before DC-066)
 * keeps the DC-058 calendar month in UTC. The limit is
 * read from the account's plan at each reservation: an upgrade gives the larger allowance at once, a downgrade the
 * smaller one, and what was already used this period stays counted. Ending a subscription removes no data.
 *
 * Every reservation is one ledger row with a unique operation id, inside the DC-048 reservation transaction:
 * the counter increment is conditional (`used + n <= limit` in one statement), so concurrent requests on any
 * number of replicas cannot pass the allowance. A reservation is settled exactly once:
 *   committed  the provider was used (the units stay used)
 *   released   the call failed; the customer gets the units back. DC-048's usage_events still record the provider
 *              cost, so the incurred cost is preserved while the customer is not charged for a failed request.
 * Background classification counts against the plan allowance but never spends wallet units: only an action the
 * person takes spends what they bought.
 */
import { createHash } from 'node:crypto';

import { ConfigurationError } from '../../config.js';
import type { DatabaseDependency } from '../../database.js';
import { DomainError, ENSURE_PROFILE, type Client } from '../domain/http.js';
import { ensureCurrentWindow, type PlanWindow } from '../entitlements/grants.js';
import type { Capability, Tier } from '../entitlements/lifecycle.js';
import type { UsageFeature } from './governor.js';

export type PlanUnit = 'ai_job' | 'audio_second';
export const PLAN_UNITS: readonly PlanUnit[] = ['ai_job', 'audio_second'];
export const unitFor = (feature: UsageFeature): PlanUnit => (feature === 'voice' ? 'audio_second' : 'ai_job');
export const unitForCapability = (capability: Capability): PlanUnit | null =>
  capability === 'voice' ? 'audio_second' : capability === 'ai' ? 'ai_job' : null;

/** Allowance per plan and unit for one period (calendar month, UTC). */
export type PlanPolicy = Readonly<Record<Tier, Readonly<Record<PlanUnit, number>>>>;

/**
 * STARTING VALUES, NOT APPROVED. The paid allowances must come from owner-approved unit economics (DC-065,
 * DC-048 cost model) and match what the paywall says (DC-057 `PLAN_PAL_PRO_PLUS_LIMITS`). DC-065 adds money and token ceilings per period on top. Override with PLAN_*.
 */
export const DEFAULT_PLAN_POLICY: PlanPolicy = Object.freeze({
  pro: Object.freeze({ ai_job: 300, audio_second: 3_600 }),
  pro_plus: Object.freeze({ ai_job: 1_000, audio_second: 10_800 }),
});

/** PLAN_PRO_AI_JOBS_PER_MONTH, PLAN_PRO_AUDIO_SECONDS_PER_MONTH, PLAN_PRO_PLUS_... Bad values stop startup (name only). */
export function readPlanPolicy(env: Readonly<Record<string, string | undefined>>): PlanPolicy {
  const errors: string[] = [];
  const read = (name: string, fallback: number) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < 0) { errors.push(name); return fallback; }
    return value;
  };
  const d = DEFAULT_PLAN_POLICY;
  const policy: PlanPolicy = {
    pro: { ai_job: read('PLAN_PRO_AI_JOBS_PER_MONTH', d.pro.ai_job), audio_second: read('PLAN_PRO_AUDIO_SECONDS_PER_MONTH', d.pro.audio_second) },
    pro_plus: { ai_job: read('PLAN_PRO_PLUS_AI_JOBS_PER_MONTH', d.pro_plus.ai_job), audio_second: read('PLAN_PRO_PLUS_AUDIO_SECONDS_PER_MONTH', d.pro_plus.audio_second) },
  };
  if (errors.length) throw new ConfigurationError(errors);
  if (policy.pro_plus.ai_job < policy.pro.ai_job || policy.pro_plus.audio_second < policy.pro.audio_second) {
    throw new ConfigurationError(['PLAN_PRO_PLUS_AI_JOBS_PER_MONTH', 'PLAN_PRO_PLUS_AUDIO_SECONDS_PER_MONTH']);
  }
  return Object.freeze(policy);
}

/** Why provider work was refused. Each has its own message; `resetAt` only where a period reset will help. */
export type PlanRefusalReason =
  | 'free_plan'        // no subscription, no bought units, not a funded account
  | 'plan_allowance'   // this period's allowance is used; resets at period_end (bought units may still be used)
  | 'wallet_empty';    // no subscription, and the bought units are used up or refunded
export type PlanRefusal = Readonly<{ reason: PlanRefusalReason; unit: PlanUnit; resetAt: Date | null }>;

export type PlanHold = Readonly<{
  operationId: string; unit: PlanUnit; quantity: number;
  source: 'plan' | 'wallet' | 'funded'; tier: Tier | null; walletId: string | null; periodEnd: Date | null;
}>;
export type PlanTake = { ok: true; hold: PlanHold } | { ok: false; refusal: PlanRefusal };

const PERIOD = `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
const PERIOD_END = `(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'`;

type MeterWindow = { start: Date; end: Date };

/**
 * The owner's metering window for one unit: the `plan_usage` row whose period is still running by the database clock.
 * The window belongs to the OWNER, not to a subscription: a new or different subscription_ref (a Google re-buy gets a
 * new purchase token, an Apple/Google switch has a different anchor) inside a running window keeps the same counter and
 * gets no new allowance. A new window opens only when no running one exists, from the current subscription's anniversary
 * window (or the DC-058 calendar month without an anchor). Opening is serialized per owner and unit with a transaction
 * advisory lock, so concurrent first uses, on any replica, create exactly one row.
 */
async function meteringWindow(client: Client, owner: string, unit: PlanUnit, open: PlanWindow | null, create: boolean): Promise<MeterWindow | null> {
  const running = async () => (await client.query<{ start: Date; end: Date }>(`
    SELECT period_start AS start, period_end AS end FROM plan_usage
    WHERE owner_id = $1 AND unit = $2 AND period_end > now() ORDER BY period_start LIMIT 1`, [owner, unit])).rows[0] ?? null;
  const found = await running();
  if (found || !create) return found;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`plan_usage:${owner}:${unit}`]);
  const again = await running(); // another transaction may have opened it while this one waited for the lock
  if (again) return again;
  const { rows } = await client.query<{ start: Date; end: Date }>(`
    INSERT INTO plan_usage(owner_id, unit, period_start, period_end, used)
    VALUES ($1, $2, coalesce($3::timestamptz, ${PERIOD}), coalesce($4::timestamptz, ${PERIOD_END}), 0)
    ON CONFLICT (owner_id, unit, period_start) DO NOTHING RETURNING period_start AS start, period_end AS end`,
  [owner, unit, open?.windowStart ?? null, open?.windowEnd ?? null]);
  return rows[0] ?? (await running());
}

/** The account's best plan right now (database clock), or null for Free. Same rule as DC-056's view. */
export async function currentTier(client: Client, owner: string): Promise<Tier | null> {
  const { rows } = await client.query<{ tier: Tier }>(`
    SELECT tier FROM store_subscriptions
    WHERE owner_id = $1 AND ((state IN ('active','canceled') AND period_end > now()) OR (state = 'grace' AND grace_end > now()))
    ORDER BY CASE tier WHEN 'pro_plus' THEN 2 ELSE 1 END DESC LIMIT 1`, [owner]);
  return rows[0]?.tier ?? null;
}

export const walletDigest = (platform: string, purchaseRef: string) =>
  createHash('sha256').update(`${platform}:${purchaseRef}`).digest('hex');

export type WalletGrant = Readonly<{
  owner: string; platform: 'apple' | 'google' | 'test'; purchaseRef: string; unit: PlanUnit; units: number; expiresAt?: Date | null;
}>;
export type WalletRefund = Readonly<{ outcome: 'refunded' | 'duplicate' | 'unknown'; revoked: number; consumed: number }>;

export type PlanUsageSummary = Readonly<{
  tier: Tier | 'free'; periodStart: Date; periodEnd: Date;
  units: Readonly<Record<PlanUnit, { allowance: number; used: number; wallet: number }>>;
}>;

export class PlanMeter {
  constructor(private readonly database: DatabaseDependency, readonly policy: PlanPolicy = DEFAULT_PLAN_POLICY) {}

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }

  /**
   * Reserves `quantity` units for one provider call inside the caller's transaction (DC-048's reserve).
   * `funded`: the owner is on the feature's funded-test allow-list. `spendWallet`: false for background work.
   */
  async take(client: Client, request: {
    owner: string; feature: UsageFeature; quantity: number; operationId: string; funded: boolean; spendWallet: boolean;
  }): Promise<PlanTake> {
    const owner = request.owner.toLowerCase();
    const unit = unitFor(request.feature);
    const quantity = Math.max(1, Math.ceil(request.quantity));
    const window = await ensureCurrentWindow(client, owner);
    const tier = window?.tier ?? null;
    let periodEnd: Date | null = null;
    if (tier) {
      const allowance = this.policy[tier][unit];
      const meter = (await meteringWindow(client, owner, unit, window, true))!;
      const { rows } = await client.query<{ period_start: Date; period_end: Date }>(`
        UPDATE plan_usage SET used = used + $3::bigint
        WHERE owner_id = $1 AND unit = $2 AND period_start = $5 AND used + $3::bigint <= $4::bigint
        RETURNING period_start, period_end`, [owner, unit, quantity, allowance, meter.start]);
      if (rows[0]) {
        await this.#ledger(client, request, owner, unit, quantity, 'plan', tier, null, rows[0].period_start);
        return { ok: true, hold: { operationId: request.operationId, unit, quantity, source: 'plan', tier, walletId: null, periodEnd: rows[0].period_end } };
      }
      periodEnd = meter.end;
    }
    if (request.spendWallet) {
      // SPEND ORDER (DC-067, pinned by tests/wallet-db): 1. the plan allowance, 2. bought units, from the wallet that expires soonest
      // (no expiry last), then the oldest purchase, then id. A reservation comes whole from one wallet. Row lock, then a conditional
      // update: never below zero. Background work never reaches this branch (spendWallet is false for it).
      const { rows } = await client.query<{ id: string }>(`
        UPDATE usage_wallets w SET consumed = w.consumed + $3::bigint
        WHERE w.id = (
          SELECT id FROM usage_wallets
          WHERE owner_id = $1 AND unit = $2 AND state = 'active' AND (expires_at IS NULL OR expires_at > now())
            AND granted - consumed - revoked >= $3::bigint
          ORDER BY expires_at NULLS LAST, granted_at, id LIMIT 1 FOR UPDATE)
          AND w.state = 'active' AND w.granted - w.consumed - w.revoked >= $3::bigint
        RETURNING w.id`, [owner, unit, quantity]);
      if (rows[0]) {
        await this.#ledger(client, request, owner, unit, quantity, 'wallet', null, rows[0].id, null);
        return { ok: true, hold: { operationId: request.operationId, unit, quantity, source: 'wallet', tier, walletId: rows[0].id, periodEnd: null } };
      }
    }
    if (tier) return { ok: false, refusal: { reason: 'plan_allowance', unit, resetAt: periodEnd } };
    // A funded test account keeps the pre-DC-058 behavior: DC-048's daily limits only, no plan counter.
    if (request.funded) return { ok: true, hold: { operationId: request.operationId, unit, quantity, source: 'funded', tier: null, walletId: null, periodEnd: null } };
    const hadWallet = (await client.query('SELECT 1 FROM usage_wallets WHERE owner_id = $1 AND unit = $2 LIMIT 1', [owner, unit])).rowCount === 1;
    return { ok: false, refusal: { reason: hadWallet ? 'wallet_empty' : 'free_plan', unit, resetAt: null } };
  }

  async #ledger(client: Client, request: { feature: UsageFeature; operationId: string }, owner: string, unit: PlanUnit, quantity: number,
    source: 'plan' | 'wallet', tier: Tier | null, walletId: string | null, periodStart: Date | null) {
    await client.query(`
      INSERT INTO plan_usage_ledger(operation_id, owner_id, feature, unit, quantity, source, tier, wallet_id, period_start)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [request.operationId, owner, request.feature, unit, quantity, source, tier, walletId, periodStart]);
  }

  /**
   * Settles one reservation exactly once. `delivered` false: the provider call failed, so the units go back to
   * the plan period (if it is still the same period) or to the wallet (if it is still active). A repeat is a no-op.
   */
  async settle(client: Client, hold: PlanHold, delivered: boolean): Promise<'committed' | 'released' | 'already_settled' | 'none'> {
    if (hold.source === 'funded') return 'none';
    const { rows } = await client.query<{ owner_id: string; unit: PlanUnit; quantity: string; source: string; wallet_id: string | null; period_start: Date | null }>(`
      UPDATE plan_usage_ledger SET state = $2, settled_at = now()
      WHERE operation_id = $1 AND state = 'reserved'
      RETURNING owner_id, unit, quantity::text, source, wallet_id, period_start`, [hold.operationId, delivered ? 'committed' : 'released']);
    const row = rows[0];
    if (!row) return 'already_settled';
    if (delivered) return 'committed';
    if (row.source === 'plan') {
      await client.query(`UPDATE plan_usage SET used = GREATEST(0, used - $4::bigint) WHERE owner_id = $1 AND unit = $2 AND period_start = $3`,
        [row.owner_id, row.unit, row.period_start, row.quantity]);
    } else {
      // A refunded wallet keeps its refund: the released units are not given back to a revoked purchase.
      await client.query(`UPDATE usage_wallets SET consumed = GREATEST(0, consumed - $2::bigint) WHERE id = $1 AND state = 'active'`, [row.wallet_id, row.quantity]);
    }
    return 'released';
  }

  /** May this owner use the paid capability through bought units? (Gate check; the reservation decides for real.) */
  async hasWalletBalance(owner: string, capability: Capability): Promise<boolean> {
    const unit = unitForCapability(capability);
    if (!unit) return false;
    return this.#tx(async (client) => (await client.query(`
      SELECT 1 FROM usage_wallets WHERE owner_id = $1 AND unit = $2 AND state = 'active'
        AND (expires_at IS NULL OR expires_at > now()) AND granted - consumed - revoked > 0 LIMIT 1`, [owner.toLowerCase(), unit])).rowCount === 1);
  }

  /** Grants a verified purchase of units. Idempotent by purchase: a repeat grants nothing more. */
  async grantWallet(grant: WalletGrant): Promise<{ outcome: 'granted' | 'duplicate'; walletId: string }> {
    return this.#tx((client) => this.grantWalletIn(client, grant));
  }

  /** The same grant inside the caller's transaction (DC-067 records the purchase in the same commit). */
  async grantWalletIn(client: Client, grant: WalletGrant): Promise<{ outcome: 'granted' | 'duplicate'; walletId: string }> {
    if (!Number.isSafeInteger(grant.units) || grant.units < 1) throw new Error('A wallet grant needs a positive whole number of units.');
    const owner = grant.owner.toLowerCase();
    const digest = walletDigest(grant.platform, grant.purchaseRef);
    await client.query(ENSURE_PROFILE, [owner]);
    const inserted = await client.query<{ id: string }>(`
      INSERT INTO usage_wallets(owner_id, source_digest, unit, granted, expires_at) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (source_digest) DO NOTHING RETURNING id`, [owner, digest, grant.unit, grant.units, grant.expiresAt ?? null]);
    if (inserted.rows[0]) return { outcome: 'granted', walletId: inserted.rows[0].id };
    const existing = await client.query<{ id: string; owner_id: string }>('SELECT id, owner_id FROM usage_wallets WHERE source_digest = $1', [digest]);
    // One purchase belongs to one account and never moves (same rule as DC-056 subscriptions).
    if (existing.rows[0]!.owner_id !== owner) throw new DomainError(422, 'VALIDATION_ERROR', 'This purchase could not be verified for this account.');
    return { outcome: 'duplicate', walletId: existing.rows[0]!.id };
  }

  /**
   * A store refunded a unit purchase. Unused units are revoked at once; used units stay used (the provider cost
   * was incurred and is not reversed). Idempotent; an unknown purchase changes nothing.
   */
  async refundWallet(platform: WalletGrant['platform'], purchaseRef: string): Promise<WalletRefund> {
    return this.#tx((client) => this.refundWalletIn(client, walletDigest(platform, purchaseRef)));
  }

  /** The same refund inside the caller's transaction, by the purchase digest. */
  async refundWalletIn(client: Client, digest: string): Promise<WalletRefund> {
    const { rows } = await client.query<{ state: string; consumed: string; revoked: string; granted: string }>(
      'SELECT state, consumed::text, revoked::text, granted::text FROM usage_wallets WHERE source_digest = $1 FOR UPDATE', [digest]);
    const row = rows[0];
    if (!row) return { outcome: 'unknown', revoked: 0, consumed: 0 };
    if (row.state === 'refunded') return { outcome: 'duplicate', revoked: Number(row.revoked), consumed: Number(row.consumed) };
    const updated = await client.query<{ revoked: string; consumed: string }>(`
      UPDATE usage_wallets SET revoked = granted - consumed, state = 'refunded', refunded_at = now()
      WHERE source_digest = $1 RETURNING revoked::text, consumed::text`, [digest]);
    return { outcome: 'refunded', revoked: Number(updated.rows[0]!.revoked), consumed: Number(updated.rows[0]!.consumed) };
  }

  /** What the account has this period: for support and for a later "usage" screen. Numbers only. */
  async summary(owner: string): Promise<PlanUsageSummary> {
    owner = owner.toLowerCase();
    return this.#tx(async (client) => {
      const window = await ensureCurrentWindow(client, owner);
      const tier = window?.tier ?? null;
      // The running window per unit (DC-066), else the window a first use would open. The two units open together.
      const calendar = (await client.query<{ start: Date; end: Date }>(`SELECT ${PERIOD} AS start, ${PERIOD_END} AS end`)).rows[0]!;
      const fresh: MeterWindow = window?.windowStart && window.windowEnd ? { start: window.windowStart, end: window.windowEnd } : calendar;
      const running = tier ? await Promise.all(PLAN_UNITS.map((unit) => meteringWindow(client, owner, unit, window, false))) : PLAN_UNITS.map(() => null);
      const byUnit = new Map(PLAN_UNITS.map((unit, i) => [unit, running[i] ?? (tier ? fresh : calendar)]));
      const period = byUnit.get('ai_job')!;
      const used = { rows: [] as { unit: PlanUnit; used: string }[] };
      for (const unit of PLAN_UNITS) {
        const row = (await client.query<{ used: string }>('SELECT used::text FROM plan_usage WHERE owner_id = $1 AND unit = $2 AND period_start = $3',
          [owner, unit, byUnit.get(unit)!.start])).rows[0];
        if (row) used.rows.push({ unit, used: row.used });
      }
      const wallet = await client.query<{ unit: PlanUnit; left: string }>(`
        SELECT unit, sum(granted - consumed - revoked)::text AS left FROM usage_wallets
        WHERE owner_id = $1 AND state = 'active' AND (expires_at IS NULL OR expires_at > now()) GROUP BY unit`, [owner]);
      const units = Object.fromEntries(PLAN_UNITS.map((unit) => [unit, {
        allowance: tier ? this.policy[tier][unit] : 0,
        used: Number(used.rows.find((row) => row.unit === unit)?.used ?? 0),
        wallet: Number(wallet.rows.find((row) => row.unit === unit)?.left ?? 0),
      }])) as PlanUsageSummary['units'];
      return { tier: tier ?? 'free', periodStart: period.start, periodEnd: period.end, units };
    });
  }
}
