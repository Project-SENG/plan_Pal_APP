/**
 * DC-066: monthly anniversary grants.
 *
 * Every paid subscription, monthly or annual, gets its allowance one month-long window at a time. A window starts at
 * the subscription's anchor plus k months (`entitlement_window_start`) and has one row in `entitlement_grants`. The row's
 * primary key (platform, subscription_ref, window_index) is the idempotency key: it is inserted with ON CONFLICT DO
 * NOTHING, so a lazy grant at first use, the grant worker, a second replica and a replayed store callback can all try
 * at once and exactly one row exists. An annual plan therefore replenishes every month of its year; a monthly plan has
 * one window per paid period.
 *
 * Rules, each covered by tests/lifecycle-db:
 *  - Only the window that is current by the database clock is granted. There is never a backlog, so a long gap, a
 *    restore of an old subscription or a late worker cannot hand out missed months.
 *  - Only the server writes grants, from a verified store subscription that still grants access. A client cannot ask
 *    for one and no request field names a tier or a window.
 *  - A refund or an expiry stops access at once; its window row stays. A re-subscription in the same window finds the
 *    row and gets no second grant, and what was already used in that window stays counted.
 *  - The size of the allowance is not stored here: it comes from the account's current tier (DC-058 PlanPolicy, ASSUMED
 *    values), so an upgrade applies at once and a downgrade applies at once, with usage kept.
 *
 * Subscriptions without an anchor (rows written before DC-066, or never observed with a paid period end) have no windows:
 * metering falls back to the DC-058 calendar month for them.
 */
import type { DatabaseDependency } from '../../database.js';
import { DomainError, type Client } from '../domain/http.js';
import type { BillingPeriod, Platform, Tier } from './lifecycle.js';

/** The window an account is metered in right now, and which subscription it came from. */
export type PlanWindow = Readonly<{
  tier: Tier;
  platform: Platform;
  subscriptionRef: string;
  billingPeriod: BillingPeriod;
  /** Null when the subscription has no anchor: the caller uses the calendar month. */
  windowIndex: number | null;
  windowStart: Date | null;
  windowEnd: Date | null;
  /** True only for the call that created the grant row. Informational (logs, tests); never gates anything. */
  issued: boolean;
}>;

const ACCESS = `((s.state IN ('active','canceled') AND s.period_end > $2::timestamptz) OR (s.state = 'grace' AND s.grace_end > $2::timestamptz))`;

/**
 * The account's best subscription right now, and its current window, granting the window if it has no row yet.
 * Same tier choice as DC-056's view (higher tier, then the later end), then platform and reference so ties are stable.
 * Runs in the caller's transaction. `at` defaults to the database clock; only the grant worker and tests pass it.
 */
export async function ensureCurrentWindow(client: Client, owner: string, at: Date | null = null): Promise<PlanWindow | null> {
  const { rows } = await client.query<{
    platform: Platform; subscription_ref: string; tier: Tier; billing_period: BillingPeriod | null; anchor_at: Date | null;
    window_index: number | null; window_start: Date | null; window_end: Date | null;
  }>(`
    SELECT s.platform, s.subscription_ref, s.tier, s.billing_period, s.anchor_at,
      CASE WHEN s.anchor_at IS NULL THEN NULL ELSE entitlement_window_index(s.anchor_at, coalesce($2::timestamptz, now())) END AS window_index,
      CASE WHEN s.anchor_at IS NULL THEN NULL ELSE entitlement_window_start(s.anchor_at, entitlement_window_index(s.anchor_at, coalesce($2::timestamptz, now()))) END AS window_start,
      CASE WHEN s.anchor_at IS NULL THEN NULL ELSE entitlement_window_start(s.anchor_at, entitlement_window_index(s.anchor_at, coalesce($2::timestamptz, now())) + 1) END AS window_end
    FROM store_subscriptions s
    WHERE s.owner_id = $1 AND ${ACCESS.replaceAll('$2::timestamptz', 'coalesce($2::timestamptz, now())')}
    ORDER BY CASE s.tier WHEN 'pro_plus' THEN 2 ELSE 1 END DESC,
      CASE WHEN s.state = 'grace' THEN s.grace_end ELSE s.period_end END DESC, s.platform, s.subscription_ref
    LIMIT 1`, [owner.toLowerCase(), at]);
  const row = rows[0];
  if (!row) return null;
  const billingPeriod = row.billing_period ?? 'monthly';
  let issued = false;
  if (row.window_index !== null && row.window_start && row.window_end) {
    const inserted = await client.query(`
      INSERT INTO entitlement_grants(platform, subscription_ref, window_index, owner_id, tier, billing_period, window_start, window_end)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (platform, subscription_ref, window_index) DO NOTHING`,
    [row.platform, row.subscription_ref, row.window_index, owner.toLowerCase(), row.tier, billingPeriod, row.window_start, row.window_end]);
    issued = inserted.rowCount === 1;
  }
  return {
    tier: row.tier, platform: row.platform, subscriptionRef: row.subscription_ref, billingPeriod,
    windowIndex: row.window_index, windowStart: row.window_start, windowEnd: row.window_end, issued,
  };
}

/**
 * Worker: grants the current window to every subscription that has access and no row for it yet, in one statement.
 * Rows are taken in key order, so two workers racing on the same rows cannot deadlock; the loser inserts nothing.
 * Returns how many windows THIS call created. Safe to run on any schedule, on any number of workers.
 */
export async function issueDueGrants(database: DatabaseDependency, options: { limit?: number; at?: Date | null } = {}): Promise<number> {
  if (!database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 5000);
  return database.transaction(async (client) => (await client.query(`
    INSERT INTO entitlement_grants(platform, subscription_ref, window_index, owner_id, tier, billing_period, window_start, window_end)
    SELECT due.platform, due.subscription_ref, due.k, due.owner_id, due.tier, coalesce(due.billing_period, 'monthly'),
           entitlement_window_start(due.anchor_at, due.k), entitlement_window_start(due.anchor_at, due.k + 1)
    FROM (
      SELECT s.platform, s.subscription_ref, s.owner_id, s.tier, s.billing_period, s.anchor_at,
             entitlement_window_index(s.anchor_at, coalesce($1::timestamptz, now())) AS k
      FROM store_subscriptions s
      WHERE s.anchor_at IS NOT NULL AND ${ACCESS.replaceAll('$2::timestamptz', 'coalesce($1::timestamptz, now())')}
      ORDER BY s.platform, s.subscription_ref
    ) due
    WHERE NOT EXISTS (SELECT 1 FROM entitlement_grants g WHERE g.platform = due.platform AND g.subscription_ref = due.subscription_ref AND g.window_index = due.k)
    ORDER BY due.platform, due.subscription_ref
    LIMIT $2
    ON CONFLICT (platform, subscription_ref, window_index) DO NOTHING`, [options.at ?? null, limit])).rowCount ?? 0);
}
