/**
 * DC-056: verified subscription entitlements.
 *
 * Paid access exists only as rows written from authenticated store input: a proof checked by a StoreAdapter,
 * a signed notification checked by a StoreAdapter, or a reconciliation read through a StoreAdapter. There is no
 * route that accepts a client's claim of a plan. The account's devices all read the same rows.
 *
 * Rules, each covered by tests/entitlements-db:
 *  - Binding: a proof binds a subscription to the account only when the purchase carries that account's own
 *    binding token. A subscription is bound once; its owner is never updated. No transfer between accounts.
 *  - Ordering: every observation carries the store's own time. The newest (time, id) wins; an older one is
 *    recorded as `stale` and changes nothing, in whatever order messages arrive.
 *  - Deduplication: (platform, event id) is a primary key. A replayed event changes nothing.
 *  - Unbound events: a notification for a subscription no account owns yet is kept and replayed when a
 *    verified proof binds it.
 *  - Expiry: access is decided by the database clock against period_end / grace_end, so an account returns to
 *    Free on time even if no expiry message ever arrives. Nothing of the user's data is touched.
 */
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { DomainError, ENSURE_PROFILE, lockProfile, type Client } from '../domain/http.js';
import { snapshotEvent, StoreUnavailableError, type StoreAdapter, type StoreSnapshot } from './adapter.js';
import {
  classifyTransition, effectiveState, grantsAccess, nextRow, TIER_CAPABILITIES, tiersWith,
  type BillingPeriod, type Capability, type Lifecycle, type Platform, type StoreEvent, type SubscriptionRow, type Tier,
} from './lifecycle.js';

export type ProductMap = ReadonlyMap<string, Tier>;
/** DC-066: billing period per product, same keys as ProductMap. A product not listed is read as monthly. */
export type ProductPeriods = ReadonlyMap<string, BillingPeriod>;
export const productKey = (platform: Platform, productId: string) => `${platform}:${productId}`;

/** What a feature gate asks. Implemented by EntitlementService and, in tests, by a stub. */
export interface EntitlementGate {
  allows(ownerId: string, capability: Capability): Promise<boolean>;
}

export type EntitlementView = {
  tier: 'free' | Tier;
  entitlements: Capability[];
  state: 'none' | Lifecycle;
  access_until: string | null;
  auto_renew: boolean;
  store: Platform | null;
  /** DC-066: how the granting subscription bills. Null on Free. Informational: it never changes what is granted. */
  billing_period: BillingPeriod | null;
  account_binding_token: string;
  deletion_notice: string | null;
  checked_at: string;
};

/** DC-060: called inside the event's transaction when a verified store event says one of our referral offers was redeemed. `owner` is the account that owns the subscription. */
export type OfferRedeemedHook = (client: Client, owner: string, event: StoreEvent) => Promise<void>;

export type EventOutcome = 'applied' | 'stale' | 'ignored' | 'unbound' | 'duplicate';

/** One generic message for every reason a purchase cannot be linked, so it reveals nothing about other accounts. */
export const cannotLink = () => new DomainError(422, 'VALIDATION_ERROR', 'This purchase could not be verified for this account.');
const unavailable = () => new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Purchase verification is unavailable right now. Your access has not changed. Try again later.');
const MAX_FUTURE_MS = 15 * 60_000;
const MAX_RESTORE_PROOFS = 10;

export const DELETION_NOTICE: Readonly<Record<Platform, string>> = Object.freeze({
  apple: 'Deleting your Plan Pal account does not cancel your subscription. Cancel it in your Apple ID subscriptions first, or Apple may keep billing you. A purchase cannot be moved to another Plan Pal account.',
  google: 'Deleting your Plan Pal account does not cancel your subscription. Cancel it in Google Play subscriptions first, or Google may keep billing you. A purchase cannot be moved to another Plan Pal account.',
});

type Row = SubscriptionRow & { platform: Platform; updated_at: Date; billing_period: BillingPeriod | null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RANK: Record<Tier, number> = { pro: 1, pro_plus: 2 };

/** True when this owner has at least one subscription that grants `capability` right now (database clock). */
export async function ownerHasCapability(client: Client, owner: string, capability: Capability): Promise<boolean> {
  const { rows } = await client.query<{ allowed: boolean }>(`
    SELECT EXISTS(
      SELECT 1 FROM store_subscriptions
      WHERE owner_id = $1 AND tier = ANY($2::text[])
        AND ((state IN ('active','canceled') AND period_end > now()) OR (state = 'grace' AND grace_end > now()))) AS allowed`,
  [owner.toLowerCase(), tiersWith(capability)]);
  return rows[0]!.allowed;
}

export class EntitlementService implements EntitlementGate {
  readonly #adapters: ReadonlyMap<Platform, StoreAdapter>;
  readonly #products: ProductMap;
  readonly #periods: ProductPeriods;
  readonly #onOfferRedeemed: OfferRedeemedHook | undefined;

  constructor(private readonly database: DatabaseDependency, options: { adapters?: readonly StoreAdapter[]; products?: ProductMap; periods?: ProductPeriods; onOfferRedeemed?: OfferRedeemedHook } = {}) {
    this.#onOfferRedeemed = options.onOfferRedeemed;
    this.#adapters = new Map((options.adapters ?? []).map((adapter) => [adapter.platform, adapter]));
    this.#products = options.products ?? new Map();
    this.#periods = options.periods ?? new Map();
  }

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }
  #adapter(platform: Platform): StoreAdapter {
    const adapter = this.#adapters.get(platform);
    if (!adapter) throw unavailable();
    return adapter;
  }
  #tierOf = (platform: Platform) => (productId: string): Tier | undefined => this.#products.get(productKey(platform, productId));

  get configured() { return this.#adapters.size > 0; }

  /** Feature gate. Throws on a database fault (the caller answers 503); never grants on doubt. */
  async allows(ownerId: string, capability: Capability): Promise<boolean> {
    return this.#tx((client) => ownerHasCapability(client, ownerId, capability));
  }

  /** The account's entitlement summary. Creates the account's binding token on first read. */
  async view(client: Client, owner: string): Promise<EntitlementView> {
    owner = owner.toLowerCase();
    await client.query(ENSURE_PROFILE, [owner]);
    await client.query('INSERT INTO store_account_bindings(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
    const token = (await client.query<{ binding_token: string }>('SELECT binding_token FROM store_account_bindings WHERE owner_id = $1', [owner])).rows[0]!.binding_token;
    const { rows } = await client.query<Row & { now: Date }>(`
      SELECT platform, state, product_id, tier, billing_period, auto_renew, period_end, grace_end, updated_at, now() AS now
      FROM store_subscriptions WHERE owner_id = $1`, [owner]);
    const now = rows[0]?.now ?? new Date();
    const granting = rows.filter((row) => grantsAccess(row, now))
      .sort((a, b) => RANK[b.tier] - RANK[a.tier] || accessEnd(b).getTime() - accessEnd(a).getTime());
    const best = granting[0] ?? [...rows].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())[0];
    const capabilities = new Set<Capability>(granting.flatMap((row) => TIER_CAPABILITIES[row.tier]));
    const notice = rows.find((row) => grantsAccess(row, now) || row.state === 'pending' || row.state === 'grace');
    return {
      tier: granting[0]?.tier ?? 'free',
      entitlements: [...capabilities].sort(),
      state: best ? effectiveState(best, now) : 'none',
      access_until: granting[0] ? accessEnd(granting[0]).toISOString() : null,
      auto_renew: granting[0]?.auto_renew ?? false,
      store: best?.platform ?? null,
      billing_period: granting[0] ? (granting[0].billing_period ?? 'monthly') : null,
      account_binding_token: token,
      deletion_notice: notice ? DELETION_NOTICE[notice.platform] : null,
      checked_at: now.toISOString(),
    };
  }

  async read(owner: string): Promise<EntitlementView> {
    return this.#tx((client) => this.view(client, owner));
  }

  /** Verifies one proof with the store, then binds it to `owner`. The network call happens before any transaction. */
  async verifyPurchase(owner: string, platform: Platform, token: string): Promise<EntitlementView> {
    const snapshot = await this.#proof(platform, token);
    if (!snapshot) throw cannotLink();
    return this.#tx(async (client) => {
      await this.#bind(client, owner.toLowerCase(), snapshot);
      return this.view(client, owner);
    });
  }

  /**
   * Restore: the app sends the proofs the device's store account holds. Each is verified and bound exactly like a
   * purchase, so a proof that belongs to another account, or is forged, is skipped. At least one must link.
   */
  async restore(owner: string, proofs: ReadonlyArray<{ platform: Platform; token: string }>): Promise<EntitlementView> {
    if (proofs.length === 0 || proofs.length > MAX_RESTORE_PROOFS) throw new DomainError(422, 'VALIDATION_ERROR', 'Invalid request.');
    const snapshots: StoreSnapshot[] = [];
    for (const proof of proofs) {
      const snapshot = await this.#proof(proof.platform, proof.token);
      if (snapshot) snapshots.push(snapshot);
    }
    return this.#tx(async (client) => {
      let linked = 0;
      for (const snapshot of snapshots) {
        await client.query('SAVEPOINT restore_one');
        try { await this.#bind(client, owner.toLowerCase(), snapshot); linked += 1; await client.query('RELEASE SAVEPOINT restore_one'); }
        catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT restore_one');
          if (!(error instanceof DomainError && error.code === 'VALIDATION_ERROR')) throw error;
        }
      }
      if (linked === 0) throw cannotLink();
      return this.view(client, owner);
    });
  }

  async #proof(platform: Platform, token: string): Promise<StoreSnapshot | null> {
    const adapter = this.#adapter(platform);
    let snapshot: StoreSnapshot | null;
    try { snapshot = await adapter.verifyProof(token); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (!snapshot || snapshot.platform !== platform) return null;
    if (!this.#tierOf(platform)(snapshot.productId)) return null; // not a Plan Pal product
    if (snapshot.observedAt.getTime() > Date.now() + MAX_FUTURE_MS) return null;
    return snapshot;
  }

  async #bind(client: Client, owner: string, snapshot: StoreSnapshot) {
    await lockProfile(client, owner);
    await client.query('INSERT INTO store_account_bindings(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
    const binding = (await client.query<{ binding_token: string }>('SELECT binding_token FROM store_account_bindings WHERE owner_id = $1', [owner])).rows[0]!.binding_token;
    // The purchase must carry THIS account's token. A purchase made without a token, or for another account, is refused.
    if (!snapshot.bindingToken || snapshot.bindingToken.toLowerCase() !== binding.toLowerCase()) throw cannotLink();
    const tier = this.#tierOf(snapshot.platform)(snapshot.productId)!;
    await client.query(`
      INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, last_event_at, last_event_id)
      VALUES ($1, $2, $3, $4, $5, 'expired', '-infinity', '') ON CONFLICT DO NOTHING`,
    [snapshot.platform, snapshot.subscriptionRef, owner, snapshot.productId, tier]);
    const bound = (await client.query<{ owner_id: string }>(
      'SELECT owner_id FROM store_subscriptions WHERE platform = $1 AND subscription_ref = $2', [snapshot.platform, snapshot.subscriptionRef])).rows[0]!;
    if (bound.owner_id.toLowerCase() !== owner) throw cannotLink(); // bound to another account: never transferred
    await this.applyEvent(client, snapshotEvent(snapshot, 'proof'));
    await this.#replayUnbound(client, snapshot.platform, snapshot.subscriptionRef);
  }

  /** Authenticates and applies one store notification. The webhook route calls this with the raw body. */
  async handleNotification(platform: Platform, rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<EventOutcome> {
    const adapter = this.#adapter(platform);
    let event: StoreEvent | null;
    try { event = await adapter.verifyNotification(rawBody, headers); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (!event || event.platform !== platform) throw new DomainError(401, 'UNAUTHENTICATED', 'Notification rejected.');
    if (event.eventTime.getTime() > Date.now() + MAX_FUTURE_MS) throw new DomainError(422, 'VALIDATION_ERROR', 'Notification rejected.');
    const outcome = await this.#tx((client) => this.applyEvent(client, event));
    logEvent('store_event', { platform, outcome, event_type: event.eventType });
    return outcome;
  }

  /**
   * Records one observation exactly once and applies it if it is newer than what the subscription already holds.
   * Safe to call for any order, any number of times.
   */
  async applyEvent(client: Client, event: StoreEvent): Promise<EventOutcome> {
    const inserted = await client.query(`
      INSERT INTO store_events(platform, event_id, subscription_ref, event_type, event_time, outcome, mapped_state, product_id, auto_renew, period_end, grace_end, payload_sha256, redemption_id, redemption_offer)
      VALUES ($1, $2, $3, $4, $5, 'ignored', $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (platform, event_id) DO NOTHING`,
    [event.platform, event.eventId, event.subscriptionRef, event.eventType, event.eventTime, event.state, event.productId ?? null,
      event.autoRenew ?? null, event.periodEnd ?? null, event.graceEnd ?? null, event.payloadSha256,
      // DC-060: kept only when it is a uuid, so a replay after binding can still confirm the redemption.
      ...(event.redemption && UUID.test(event.redemption.id) ? [event.redemption.id, event.redemption.offerRef.slice(0, 200)] : [null, null])]);
    if (inserted.rowCount === 0) return 'duplicate';
    const outcome = await this.#applyToSubscription(client, event);
    if (outcome !== 'ignored') {
      await client.query('UPDATE store_events SET outcome = $3 WHERE platform = $1 AND event_id = $2', [event.platform, event.eventId, outcome]);
    }
    // A redemption is a fact about the purchase, whatever the ordering of the lifecycle event. Only a bound subscription has an owner to confirm for;
    // an unbound one is confirmed when #replayUnbound runs after the purchase is bound.
    await this.#confirmRedemption(client, event);
    return outcome;
  }

  async #confirmRedemption(client: Client, event: StoreEvent) {
    if (!event.redemption || !this.#onOfferRedeemed) return;
    const owner = (await client.query<{ owner_id: string }>('SELECT owner_id FROM store_subscriptions WHERE platform = $1 AND subscription_ref = $2', [event.platform, event.subscriptionRef])).rows[0]?.owner_id;
    if (owner) await this.#onOfferRedeemed(client, owner, event);
  }

  async #applyToSubscription(client: Client, event: StoreEvent): Promise<Exclude<EventOutcome, 'duplicate'>> {
    const { rows } = await client.query<SubscriptionRow & { newer: boolean; owner_id: string }>(`
      SELECT owner_id, state, product_id, tier, auto_renew, period_end, grace_end,
        ($3::timestamptz > last_event_at OR ($3::timestamptz = last_event_at AND $4::text COLLATE "C" > last_event_id COLLATE "C")) AS newer
      FROM store_subscriptions WHERE platform = $1 AND subscription_ref = $2 FOR UPDATE`,
    [event.platform, event.subscriptionRef, event.eventTime, event.eventId]);
    const current = rows[0];
    if (!current) return 'unbound';
    if (event.state === null) return 'ignored';
    if (!current.newer) return 'stale';
    const next = nextRow(current, event, this.#tierOf(event.platform));
    // DC-066: the billing period follows a listed product. anchor_at is set once, from the first observation that carries a
    // paid period end, as that period's start; it never moves again, so renewals, upgrades and downgrades keep the windows.
    const period = event.productId && this.#tierOf(event.platform)(event.productId)
      ? this.#periods.get(productKey(event.platform, event.productId)) ?? 'monthly' : null;
    await client.query(`
      UPDATE store_subscriptions SET state = $3, product_id = $4, tier = $5, auto_renew = $6, period_end = $7, grace_end = $8,
        last_event_at = $9, last_event_id = $10, updated_at = now(), billing_period = coalesce($11::text, billing_period),
        anchor_at = coalesce(anchor_at, CASE WHEN $3 IN ('active','canceled','grace') AND $7::timestamptz IS NOT NULL
          THEN (($7::timestamptz AT TIME ZONE 'UTC') - (CASE coalesce($11::text, billing_period, 'monthly') WHEN 'annual' THEN interval '1 year' ELSE interval '1 month' END)) AT TIME ZONE 'UTC' END)
      WHERE platform = $1 AND subscription_ref = $2`,
    [event.platform, event.subscriptionRef, next.state, next.product_id, next.tier, next.auto_renew, next.period_end, next.grace_end, event.eventTime, event.eventId, period]);
    const kind = classifyTransition(current, next);
    if (kind) {
      // One row per store event (same key as store_events): a replayed or duplicated callback can never record it twice.
      await client.query(`
        INSERT INTO entitlement_transitions(platform, event_id, subscription_ref, owner_id, kind, from_tier, to_tier, from_state, to_state, occurred_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (platform, event_id) DO NOTHING`,
      [event.platform, event.eventId, event.subscriptionRef, current.owner_id, kind, current.tier, next.tier, current.state, next.state, event.eventTime]);
    }
    return 'applied';
  }

  /** After a proof binds a subscription: apply, in store-time order, the notifications that arrived before it. */
  async #replayUnbound(client: Client, platform: Platform, subscriptionRef: string) {
    const { rows } = await client.query<{
      event_id: string; event_type: string; event_time: Date; mapped_state: Lifecycle | null; product_id: string | null;
      auto_renew: boolean | null; period_end: Date | null; grace_end: Date | null; payload_sha256: string;
      redemption_id: string | null; redemption_offer: string | null;
    }>(`
      SELECT event_id, event_type, event_time, mapped_state, product_id, auto_renew, period_end, grace_end, payload_sha256, redemption_id, redemption_offer
      FROM store_events WHERE platform = $1 AND subscription_ref = $2 AND outcome = 'unbound'
      ORDER BY event_time, event_id COLLATE "C"`, [platform, subscriptionRef]);
    for (const row of rows) {
      const event: StoreEvent = {
        platform, eventId: row.event_id, eventType: row.event_type, eventTime: row.event_time, subscriptionRef, state: row.mapped_state,
        productId: row.product_id ?? undefined, autoRenew: row.auto_renew ?? undefined, periodEnd: row.period_end ?? undefined, graceEnd: row.grace_end ?? undefined,
        payloadSha256: row.payload_sha256,
        ...(row.redemption_id && row.redemption_offer ? { redemption: { id: row.redemption_id, offerRef: row.redemption_offer } } : {}),
      };
      const outcome = await this.#applyToSubscription(client, event);
      await client.query('UPDATE store_events SET outcome = $3 WHERE platform = $1 AND event_id = $2', [platform, row.event_id, outcome]);
      await this.#confirmRedemption(client, event); // DC-060: the redemption that waited for the binding
    }
  }

  /**
   * Reconciliation: re-reads the store's truth for subscriptions that nothing has touched for `staleAfterSeconds`,
   * repairing a lost or late notification (including a missed expiry, refund or recovery from a store hold). Run it from a scheduler
   * (`npm run jobs:entitlements:reconcile`). A store that cannot be reached leaves the stored state as it is.
   */
  async reconcile(options: { limit?: number; staleAfterSeconds?: number } = {}) {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const staleAfter = Math.max(options.staleAfterSeconds ?? 6 * 3600, 0);
    const due = await this.#tx(async (client) => (await client.query<{ platform: Platform; subscription_ref: string }>(`
      SELECT platform, subscription_ref FROM store_subscriptions
      WHERE state IN ('pending','active','grace','canceled','on_hold') AND updated_at < now() - make_interval(secs => $1::int)
      ORDER BY updated_at LIMIT $2`, [staleAfter, limit])).rows);
    const result = { checked: due.length, changed: 0, unchanged: 0, unknownToStore: 0, unreachable: 0 };
    for (const item of due) {
      const adapter = this.#adapters.get(item.platform);
      if (!adapter) { result.unreachable += 1; continue; }
      let snapshot: StoreSnapshot | null;
      try { snapshot = await adapter.fetchSubscription(item.subscription_ref); }
      catch (error) {
        if (!(error instanceof StoreUnavailableError)) logError('entitlement_reconcile_failed', error, { platform: item.platform });
        result.unreachable += 1; continue;
      }
      if (!snapshot || snapshot.subscriptionRef !== item.subscription_ref) { result.unknownToStore += 1; continue; }
      const outcome = await this.#tx(async (client) => {
        const applied = await this.applyEvent(client, snapshotEvent(snapshot, 'reconcile'));
        await client.query('UPDATE store_subscriptions SET updated_at = now() WHERE platform = $1 AND subscription_ref = $2', [item.platform, item.subscription_ref]);
        return applied;
      });
      if (outcome === 'applied') result.changed += 1; else result.unchanged += 1;
    }
    return result;
  }

  /** Notifications for subscriptions no account claimed: dropped after `days`. They hold only store ids and times. */
  async purgeUnboundEvents(days = 30): Promise<number> {
    return this.#tx(async (client) => (await client.query(
      "DELETE FROM store_events WHERE outcome = 'unbound' AND received_at < now() - make_interval(days => $1::int)", [days])).rowCount ?? 0);
  }
}

function accessEnd(row: SubscriptionRow): Date {
  return (row.state === 'grace' ? row.grace_end : row.period_end) ?? new Date(0);
}
