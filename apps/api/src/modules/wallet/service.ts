/**
 * DC-067: the verified top-up wallet.
 *
 * Bought units exist only as rows written from authenticated store input: a purchase proof checked by a TopUpAdapter, or a signed refund
 * notification checked by one. No route accepts a claim of units. The balance belongs to the account (owner_id), so a reinstall or a new
 * device reads the same balance.
 *
 * Rules, each covered by tests/wallet-db:
 *  - Binding: a purchase is granted only when it carries THIS account's own binding token (the one DC-056 hands out). It is never moved
 *    to another account.
 *  - Once: one purchase grants once, however many times the app or the store repeats the call, on any replica (unique digest in PostgreSQL).
 *  - Catalog: only products listed in STORE_TOPUPS grant anything, and only the units the catalog says, never a number from the client.
 *  - Refund: unused units are revoked at once; used units stay used. A refund that arrives before the purchase is remembered and applied
 *    when the purchase is bound. A repeated notification changes nothing.
 *  - Delivery: after the grant is committed the store is told the purchase was delivered (consume / acknowledge). If that fails the grant
 *    stands and the app resends the proof, which retries it. The purchase reference is never stored, so nothing else could retry it.
 *  - Spending (usage/plan.ts; this ticket only split grantWallet/refundWallet into transaction-level grantWalletIn/refundWalletIn and
 *    documented the order, the spend rules are unchanged): plan allowance first, then bought units, soonest expiry first, then oldest
 *    purchase; background work never spends them; the daily and monthly budget ceilings (DC-065) still apply before any unit is taken.
 */
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { DomainError, lockProfile, type Client } from '../domain/http.js';
import { StoreUnavailableError } from '../entitlements/adapter.js';
import type { Platform } from '../entitlements/lifecycle.js';
import { PlanMeter, walletDigest, type PlanUnit } from '../usage/plan.js';
import type { TopUpAdapter, TopUpRefundEvent, TopUpSnapshot } from './adapter.js';
import { topUpKey, type TopUpCatalog } from './config.js';

const MAX_FUTURE_MS = 15 * 60_000;
const ENTRY_LIMIT = 50;
export const EVENT_RETENTION_DAYS = 180;

export const cannotLink = () => new DomainError(422, 'VALIDATION_ERROR', 'This purchase could not be verified for this account.');
const unavailable = () => new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Purchase verification is unavailable right now. Your balance has not changed. Try again later.');

export type WalletEntry = Readonly<{ kind: 'grant' | 'debit' | 'revoke'; unit: PlanUnit; units: number; at: string }>;
export type WalletView = Readonly<{ balances: Readonly<Record<PlanUnit, number>>; entries: readonly WalletEntry[] }>;
export type PurchaseOutcome = 'granted' | 'duplicate' | 'pending' | 'refunded';
/** done: the store was told. on_device: the app must finish the transaction (Apple). retrying: the server could not reach the store; resend the proof. not_needed: nothing was granted. */
export type StoreFinish = 'done' | 'on_device' | 'retrying' | 'not_needed';
export type PurchaseResult = Readonly<{ outcome: PurchaseOutcome; store_finish: StoreFinish; wallet: WalletView }>;
export type NotificationOutcome = 'refunded' | 'duplicate' | 'noticed' | 'not_topup';


export class TopUpService {
  readonly #adapters: ReadonlyMap<Platform, TopUpAdapter>;

  constructor(private readonly database: DatabaseDependency, private readonly plan: PlanMeter,
    options: { adapters?: readonly TopUpAdapter[]; catalog?: TopUpCatalog } = {}) {
    this.#adapters = new Map((options.adapters ?? []).map((adapter) => [adapter.platform, adapter]));
    this.#catalog = options.catalog ?? new Map();
  }
  readonly #catalog: TopUpCatalog;

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }
  #adapter(platform: Platform): TopUpAdapter {
    const adapter = this.#adapters.get(platform);
    if (!adapter) throw unavailable();
    return adapter;
  }
  get configured() { return this.#adapters.size > 0 && this.#catalog.size > 0; }

  /** The balance per unit (units still usable now) and the latest ledger entries. */
  async read(owner: string): Promise<WalletView> {
    return this.#tx((client) => this.#view(client, owner.toLowerCase()));
  }

  /** DC-068: the configured top-up products. Catalogue data only: no price, receipt or purchase state. */
  packs(): ReadonlyArray<{ platform: Platform; product_id: string; unit: PlanUnit; units: number }> {
    return [...this.#catalog].map(([key, product]) => {
      const split = key.indexOf(':'); // the platform name never contains a colon; the product id may
      return { platform: key.slice(0, split) as Platform, product_id: key.slice(split + 1), unit: product.unit, units: product.units };
    });
  }

  async #view(client: Client, owner: string): Promise<WalletView> {
    const balances = await client.query<{ unit: PlanUnit; left: string }>(`
      SELECT unit, sum(granted - consumed - revoked)::text AS left FROM usage_wallets
      WHERE owner_id = $1 AND state = 'active' AND (expires_at IS NULL OR expires_at > now()) GROUP BY unit`, [owner]);
    const entries = await client.query<{ kind: WalletEntry['kind']; unit: PlanUnit; units: string; at: Date }>(
      'SELECT kind, unit, units::text, at FROM wallet_ledger WHERE owner_id = $1 ORDER BY at DESC, kind, entry_id LIMIT $2', [owner, ENTRY_LIMIT]);
    const left = (unit: PlanUnit) => Number(balances.rows.find((row) => row.unit === unit)?.left ?? 0);
    return {
      balances: { ai_job: left('ai_job'), audio_second: left('audio_second') },
      entries: entries.rows.map((row) => ({ kind: row.kind, unit: row.unit, units: Number(row.units), at: row.at.toISOString() })),
    };
  }

  /**
   * Verifies one purchase with the store, binds it to `owner`, grants its units once, then tells the store it was delivered. The store
   * call happens before any transaction. The app calls this when the purchase completes and again for any purchase the store still lists
   * as unfinished after a restart; every repeat is safe.
   */
  async purchase(owner: string, platform: Platform, token: string): Promise<PurchaseResult> {
    owner = owner.toLowerCase();
    const adapter = this.#adapter(platform);
    let snapshot: TopUpSnapshot | null;
    try { snapshot = await adapter.verifyPurchase(token); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (!snapshot || snapshot.platform !== platform) throw cannotLink();
    const product = this.#catalog.get(topUpKey(platform, snapshot.productId));
    if (!product) throw cannotLink(); // not a Plan Pal top-up
    if (snapshot.purchasedAt.getTime() > Date.now() + MAX_FUTURE_MS) throw cannotLink();
    if (snapshot.state === 'canceled') throw cannotLink();

    const digest = walletDigest(platform, snapshot.purchaseRef);
    const done = await this.#tx(async (client) => {
      await lockProfile(client, owner);
      await client.query('INSERT INTO store_account_bindings(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
      const binding = (await client.query<{ binding_token: string }>('SELECT binding_token FROM store_account_bindings WHERE owner_id = $1', [owner])).rows[0]!.binding_token;
      // The purchase must carry THIS account's token. A purchase made without one, or for another account, is refused.
      if (!snapshot.bindingToken || snapshot.bindingToken.toLowerCase() !== binding.toLowerCase()) throw cannotLink();

      const known = (await client.query<{ owner_id: string; state: string; finished: boolean }>(
        'SELECT owner_id, state, store_finished_at IS NOT NULL AS finished FROM wallet_purchases WHERE purchase_digest = $1', [digest])).rows[0];
      if (known) {
        if (known.owner_id.toLowerCase() !== owner) throw cannotLink(); // bound to another account: never transferred
        return { outcome: (known.state === 'refunded' ? 'refunded' : 'duplicate') as PurchaseOutcome, finished: known.finished, wallet: await this.#view(client, owner) };
      }
      if (snapshot.state === 'pending') return { outcome: 'pending' as const, finished: false, wallet: await this.#view(client, owner) };
      // A purchase the store already reports as refunded grants nothing and is remembered, so a later proof of it is not granted either.
      if (snapshot.state === 'refunded') {
        await client.query('INSERT INTO wallet_refund_notices(purchase_digest, event_time) VALUES ($1, $2) ON CONFLICT DO NOTHING', [digest, snapshot.purchasedAt]);
        return { outcome: 'refunded' as const, finished: true, wallet: await this.#view(client, owner) };
      }
      const granted = await this.plan.grantWalletIn(client, { owner, platform, purchaseRef: snapshot.purchaseRef, unit: product.unit, units: product.units });
      await client.query(`
        INSERT INTO wallet_purchases(purchase_digest, owner_id, wallet_id, platform, product_id, unit, units) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (purchase_digest) DO NOTHING`, [digest, owner, granted.walletId, platform, snapshot.productId, product.unit, product.units]);
      let outcome: PurchaseOutcome = granted.outcome === 'granted' ? 'granted' : 'duplicate';
      // A refund that arrived before this purchase was bound is applied now: the units are revoked in the same commit.
      const notice = await client.query('SELECT 1 FROM wallet_refund_notices WHERE purchase_digest = $1', [digest]);
      if (notice.rowCount) {
        await this.plan.refundWalletIn(client, digest);
        await client.query("UPDATE wallet_purchases SET state = 'refunded', refunded_at = now() WHERE purchase_digest = $1 AND state = 'granted'", [digest]);
        outcome = 'refunded';
      }
      return { outcome, finished: false, wallet: await this.#view(client, owner) };
    });

    if (done.outcome === 'pending') return { outcome: 'pending', store_finish: 'not_needed', wallet: done.wallet };
    if (done.outcome === 'refunded') return { outcome: 'refunded', store_finish: 'not_needed', wallet: done.wallet };
    let storeFinish: StoreFinish = done.finished ? 'done' : 'retrying';
    if (!done.finished) {
      if (!adapter.finishesOnServer) storeFinish = 'on_device';
      else {
        try { await adapter.finish(snapshot.purchaseRef); storeFinish = 'done'; }
        catch (error) { if (!(error instanceof StoreUnavailableError)) logError('topup_finish_failed', error, { platform }); storeFinish = 'retrying'; }
      }
      if (storeFinish === 'done') await this.#tx((client) => client.query('UPDATE wallet_purchases SET store_finished_at = now() WHERE purchase_digest = $1 AND store_finished_at IS NULL', [digest]));
    } else if (!adapter.finishesOnServer) storeFinish = 'done';
    logEvent('topup_purchase', { platform, outcome: done.outcome, store_finish: storeFinish });
    return { outcome: done.outcome, store_finish: storeFinish, wallet: done.wallet };
  }

  /** Authenticates and applies one store notification. Anything that is not a top-up refund answers 'not_topup' so the caller can pass it on. */
  async handleNotification(platform: Platform, rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<NotificationOutcome> {
    const adapter = this.#adapters.get(platform);
    if (!adapter) return 'not_topup';
    let event: TopUpRefundEvent | 'not_topup' | null;
    try { event = await adapter.verifyNotification(rawBody, headers); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (event === 'not_topup') return 'not_topup';
    if (!event || event.platform !== platform) throw new DomainError(401, 'UNAUTHENTICATED', 'Notification rejected.');
    if (event.eventTime.getTime() > Date.now() + MAX_FUTURE_MS) throw new DomainError(422, 'VALIDATION_ERROR', 'Notification rejected.');
    const outcome = await this.#tx((client) => this.#applyRefund(client, event));
    logEvent('topup_event', { platform, outcome });
    return outcome === 'duplicate_refund' ? 'duplicate' : outcome;
  }

  async #applyRefund(client: Client, event: TopUpRefundEvent): Promise<'refunded' | 'duplicate_refund' | 'noticed'> {
    const digest = walletDigest(event.platform, event.purchaseRef);
    const seen = await client.query(`
      INSERT INTO wallet_events(platform, event_id, purchase_digest, event_time, outcome) VALUES ($1, $2, $3, $4, 'noticed')
      ON CONFLICT (platform, event_id) DO NOTHING`, [event.platform, event.eventId, digest, event.eventTime]);
    if (seen.rowCount === 0) return 'duplicate_refund';
    const purchase = (await client.query<{ state: string }>('SELECT state FROM wallet_purchases WHERE purchase_digest = $1 FOR UPDATE', [digest])).rows[0];
    let outcome: 'refunded' | 'duplicate_refund' | 'noticed';
    if (!purchase) {
      await client.query('INSERT INTO wallet_refund_notices(purchase_digest, event_time) VALUES ($1, $2) ON CONFLICT DO NOTHING', [digest, event.eventTime]);
      outcome = 'noticed';
    } else {
      const refunded = await this.plan.refundWalletIn(client, digest);
      await client.query("UPDATE wallet_purchases SET state = 'refunded', refunded_at = coalesce(refunded_at, now()) WHERE purchase_digest = $1", [digest]);
      outcome = refunded.outcome === 'refunded' ? 'refunded' : 'duplicate_refund';
    }
    await client.query('UPDATE wallet_events SET outcome = $3 WHERE platform = $1 AND event_id = $2', [event.platform, event.eventId, outcome]);
    return outcome;
  }

  /**
   * Reconciliation: asks each store for the refunds and voids it reports for the last `lookbackHours` and applies those it has not seen.
   * Repairs a lost notification. Safe to run often: every event is applied once. Also drops old event records. A store that cannot be
   * reached is skipped and counted.
   */
  async reconcile(options: { lookbackHours?: number } = {}) {
    const since = new Date(Date.now() - Math.min(Math.max(options.lookbackHours ?? 72, 1), 24 * 60) * 3_600_000);
    const result = { stores: 0, events: 0, refunded: 0, unreachable: 0, purged: 0 };
    for (const adapter of this.#adapters.values()) {
      let events: readonly TopUpRefundEvent[];
      try { events = await adapter.refundsSince(since); }
      catch (error) {
        if (!(error instanceof StoreUnavailableError)) logError('topup_reconcile_failed', error, { platform: adapter.platform });
        result.unreachable += 1; continue;
      }
      result.stores += 1;
      for (const event of events) {
        if (event.platform !== adapter.platform) continue;
        result.events += 1;
        if (await this.#tx((client) => this.#applyRefund(client, event)) === 'refunded') result.refunded += 1;
      }
    }
    result.purged = await this.purge();
    return result;
  }

  /** Notification records and unclaimed refund notices older than the refund window (EVENT_RETENTION_DAYS). They hold digests and times only. */
  async purge(days = EVENT_RETENTION_DAYS): Promise<number> {
    return this.#tx(async (client) => {
      const events = await client.query('DELETE FROM wallet_events WHERE received_at < now() - make_interval(days => $1::int)', [days]);
      const notices = await client.query('DELETE FROM wallet_refund_notices WHERE received_at < now() - make_interval(days => $1::int)', [days]);
      return (events.rowCount ?? 0) + (notices.rowCount ?? 0);
    });
  }
}
