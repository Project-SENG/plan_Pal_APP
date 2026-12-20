/**
 * DC-073: verified, persistent ownership of paid template packs.
 *
 * A paid pack is a NON-CONSUMABLE store product. Ownership exists only as rows written from authenticated store input: a purchase proof
 * checked by a PackAdapter, or a signed refund notification checked by one. No route accepts a claim of ownership. Ownership belongs to
 * the account (owner_id), so a reinstall or a second device reads the same list. It has nothing to do with the AI allowance (DC-058).
 *
 * Rules, each covered by tests/templates-ownership-db:
 *  - Binding: a purchase is accepted only when it carries THIS account's own binding token (the one DC-056 hands out). A purchase already
 *    bound to another account is refused, never moved.
 *  - Once: one purchase unlocks once, however many times the app or the store repeats the call, on any replica (unique digest in PostgreSQL).
 *  - Catalog: only products listed in STORE_TEMPLATE_PACKS unlock anything, and only the pack the catalog names, never an id from the client.
 *  - Refund: the purchase is marked refunded and the pack is revoked, unless another granted purchase of the same pack still backs it.
 *    Revoking blocks NEW imports (templates/route.ts). Tasks already imported are never touched. A refund that arrives before the purchase
 *    is bound is remembered and applied when the purchase is bound. A repeated notification changes nothing.
 *  - Re-purchase: a new purchase of a revoked pack unlocks it again. A replay of the refunded purchase does not.
 *  - Delivery: after the unlock is committed the store is told the purchase was delivered (acknowledge). If that fails the unlock stands
 *    and the app resends the proof, which retries it.
 */
import { createHash } from 'node:crypto';
import type { DatabaseDependency } from '../../database.js';
import { logError, logEvent } from '../../observability/log.js';
import { DomainError, lockProfile, type Client } from '../domain/http.js';
import type { Platform } from '../entitlements/lifecycle.js';
import { StoreUnavailableError, type PackAdapter, type PackRefundEvent, type PackSnapshot } from './adapter.js';
import { packProductKey, type PackProducts } from './config.js';
import { AI_ALLOWANCE_NOTICE } from './disclosure.js';

const MAX_FUTURE_MS = 15 * 60_000;
export const MAX_RESTORE_PROOFS = 10; // the RestoreRequest contract allows at most ten proofs
export const EVENT_RETENTION_DAYS = 180;

export const cannotLink = () => new DomainError(422, 'VALIDATION_ERROR', 'This purchase could not be verified for this account.');
const unavailable = () => new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Purchase verification is unavailable right now. Your packs have not changed. Try again later.');

export const packDigest = (platform: string, purchaseRef: string) => createHash('sha256').update(`${platform}:${purchaseRef}`).digest('hex');

export type OwnedPack = Readonly<{ pack_id: string; status: 'owned' | 'revoked'; platform: Platform; acquired_at: string; revoked_at: string | null }>;
export type PackList = Readonly<{ items: readonly OwnedPack[]; ai_allowance_notice: string }>;
export type PurchaseOutcome = 'granted' | 'duplicate' | 'pending' | 'refunded';
/** done: the store was told. on_device: the app must finish the transaction (Apple). retrying: the server could not reach the store; resend the proof. not_needed: nothing was unlocked. */
export type StoreFinish = 'done' | 'on_device' | 'retrying' | 'not_needed';
export type PackPurchaseResult = Readonly<{ outcome: PurchaseOutcome; store_finish: StoreFinish; pack_id: string; items: readonly OwnedPack[]; ai_allowance_notice: string }>;
export type PackRestoreResult = Readonly<{ restored: number; skipped: number; items: readonly OwnedPack[]; ai_allowance_notice: string }>;
export type NotificationOutcome = 'revoked' | 'duplicate' | 'noticed' | 'not_pack';

type Verified = Readonly<{ snapshot: PackSnapshot; packId: string }>;
type Bound = Readonly<{ outcome: PurchaseOutcome; digest: string; finished: boolean }>;

export class TemplatePackService {
  readonly #adapters: ReadonlyMap<Platform, PackAdapter>;
  readonly #products: PackProducts;

  constructor(private readonly database: DatabaseDependency, options: { adapters?: readonly PackAdapter[]; products?: PackProducts } = {}) {
    this.#adapters = new Map((options.adapters ?? []).map((adapter) => [adapter.platform, adapter]));
    this.#products = options.products ?? new Map();
  }

  get configured() { return this.#adapters.size > 0 && this.#products.size > 0; }

  #tx<T>(run: (client: Client) => Promise<T>): Promise<T> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    return this.database.transaction(run);
  }
  #adapter(platform: Platform): PackAdapter {
    const adapter = this.#adapters.get(platform);
    if (!adapter) throw unavailable();
    return adapter;
  }

  /** The packs this account owns (and the ones a refund revoked). Reads the account's rows, so every device sees the same list. */
  async list(owner: string): Promise<PackList> {
    return this.#tx(async (client) => ({ items: await this.#items(client, owner.toLowerCase()), ai_allowance_notice: AI_ALLOWANCE_NOTICE }));
  }

  async #items(client: Client, owner: string): Promise<OwnedPack[]> {
    const { rows } = await client.query<{ pack_id: string; status: OwnedPack['status']; platform: Platform; acquired_at: Date; revoked_at: Date | null }>(
      'SELECT pack_id, status, platform, acquired_at, revoked_at FROM template_pack_ownership WHERE owner_id = $1 ORDER BY acquired_at, pack_id', [owner]);
    return rows.map((row) => ({
      pack_id: row.pack_id, status: row.status, platform: row.platform, acquired_at: row.acquired_at.toISOString(), revoked_at: row.revoked_at?.toISOString() ?? null,
    }));
  }

  /** Verifies one proof with the store. null: forged, unreadable, not a listed pack product, never paid, or dated in the future. The network call happens before any transaction. */
  async #proof(platform: Platform, token: string): Promise<Verified | null> {
    const adapter = this.#adapter(platform);
    let snapshot: PackSnapshot | null;
    try { snapshot = await adapter.verifyPurchase(token); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (!snapshot || snapshot.platform !== platform) return null;
    const packId = this.#products.get(packProductKey(platform, snapshot.productId));
    if (!packId) return null; // not a Plan Pal pack product
    if (snapshot.purchasedAt.getTime() > Date.now() + MAX_FUTURE_MS) return null;
    if (snapshot.state === 'canceled') return null;
    return { snapshot, packId };
  }

  /**
   * Verifies one purchase with the store, binds it to `owner`, unlocks its pack once, then tells the store it was delivered. The app calls
   * this when the purchase completes and again for any purchase the store still lists as unfinished after a restart; every repeat is safe.
   */
  async purchase(owner: string, platform: Platform, token: string): Promise<PackPurchaseResult> {
    owner = owner.toLowerCase();
    const verified = await this.#proof(platform, token);
    if (!verified) throw cannotLink();
    const { bound, items } = await this.#tx(async (client) => ({ bound: await this.#bind(client, owner, verified), items: await this.#items(client, owner) }));
    const storeFinish = await this.#deliver(platform, verified.snapshot, bound);
    logEvent('template_pack_purchase', { platform, outcome: bound.outcome, store_finish: storeFinish });
    return { outcome: bound.outcome, store_finish: storeFinish, pack_id: verified.packId, items, ai_allowance_notice: AI_ALLOWANCE_NOTICE };
  }

  /**
   * Restore: the app sends the proofs the device's store account holds (a reinstall, a new phone). Each is verified with the store and bound
   * exactly like a purchase, so a forged proof, or one bound to another account, is skipped. At least one must link. The answer lists every pack
   * the account owns, including ones bought on other devices.
   */
  async restore(owner: string, proofs: ReadonlyArray<{ platform: Platform; token: string }>): Promise<PackRestoreResult> {
    owner = owner.toLowerCase();
    if (proofs.length === 0 || proofs.length > MAX_RESTORE_PROOFS) throw new DomainError(422, 'VALIDATION_ERROR', 'Invalid request.');
    const verified: Verified[] = [];
    for (const proof of proofs) {
      const found = await this.#proof(proof.platform, proof.token);
      if (found) verified.push(found);
    }
    const { linked, bounds, items } = await this.#tx(async (client) => {
      let count = 0;
      const done: Array<{ verified: Verified; bound: Bound }> = [];
      for (const item of verified) {
        await client.query('SAVEPOINT restore_one');
        try {
          const bound = await this.#bind(client, owner, item);
          if (bound.outcome === 'granted' || bound.outcome === 'duplicate') count += 1;
          done.push({ verified: item, bound });
          await client.query('RELEASE SAVEPOINT restore_one');
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT restore_one');
          if (!(error instanceof DomainError && error.code === 'VALIDATION_ERROR')) throw error;
        }
      }
      return { linked: count, bounds: done, items: await this.#items(client, owner) };
    });
    if (linked === 0) throw cannotLink();
    for (const { verified: item, bound } of bounds) await this.#deliver(item.snapshot.platform, item.snapshot, bound);
    logEvent('template_pack_restore', { restored: linked, skipped: proofs.length - linked });
    return { restored: linked, skipped: proofs.length - linked, items, ai_allowance_notice: AI_ALLOWANCE_NOTICE };
  }

  async #bind(client: Client, owner: string, { snapshot, packId }: Verified): Promise<Bound> {
    const digest = packDigest(snapshot.platform, snapshot.purchaseRef);
    await lockProfile(client, owner);
    // A refund notification for this purchase and this bind must not pass each other unseen.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`template-pack:${digest}`]);
    await client.query('INSERT INTO store_account_bindings(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
    const binding = (await client.query<{ binding_token: string }>('SELECT binding_token FROM store_account_bindings WHERE owner_id = $1', [owner])).rows[0]!.binding_token;
    // The purchase must carry THIS account's token. A purchase made without one, or for another account, is refused.
    if (!snapshot.bindingToken || snapshot.bindingToken.toLowerCase() !== binding.toLowerCase()) throw cannotLink();

    const known = (await client.query<{ owner_id: string; state: string; finished: boolean }>(
      'SELECT owner_id, state, store_finished_at IS NOT NULL AS finished FROM template_pack_purchases WHERE purchase_digest = $1 FOR UPDATE', [digest])).rows[0];
    if (known) {
      if (known.owner_id.toLowerCase() !== owner) throw cannotLink(); // bound to another account: never transferred
      // The store now says this purchase was refunded (a notification was lost): apply it.
      if (snapshot.state === 'refunded' && known.state === 'granted') await this.#revoke(client, digest);
      const refunded = known.state === 'refunded' || snapshot.state === 'refunded';
      return { outcome: refunded ? 'refunded' : 'duplicate', digest, finished: known.finished };
    }
    if (snapshot.state === 'pending') return { outcome: 'pending', digest, finished: false };
    // A purchase the store already reports as refunded unlocks nothing and is remembered, so a later proof of it is not honoured either.
    if (snapshot.state === 'refunded') {
      await client.query('INSERT INTO template_pack_refund_notices(purchase_digest, event_time) VALUES ($1, $2) ON CONFLICT DO NOTHING', [digest, snapshot.purchasedAt]);
      return { outcome: 'refunded', digest, finished: true };
    }
    // A refund that arrived before this purchase was bound: record the purchase as refunded and unlock nothing.
    const early = await client.query('SELECT 1 FROM template_pack_refund_notices WHERE purchase_digest = $1', [digest]);
    if (early.rowCount) {
      await client.query(`
        INSERT INTO template_pack_purchases(purchase_digest, owner_id, pack_id, platform, product_id, state, refunded_at) VALUES ($1, $2, $3, $4, $5, 'refunded', now())
        ON CONFLICT (purchase_digest) DO NOTHING`, [digest, owner, packId, snapshot.platform, snapshot.productId]);
      return { outcome: 'refunded', digest, finished: true };
    }
    await client.query(`
      INSERT INTO template_pack_purchases(purchase_digest, owner_id, pack_id, platform, product_id) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (purchase_digest) DO NOTHING`, [digest, owner, packId, snapshot.platform, snapshot.productId]);
    const unlocked = await client.query(`
      INSERT INTO template_pack_ownership(owner_id, pack_id, status, platform, product_id, purchase_digest) VALUES ($1, $2, 'owned', $3, $4, $5)
      ON CONFLICT (owner_id, pack_id) DO UPDATE SET status = 'owned', platform = EXCLUDED.platform, product_id = EXCLUDED.product_id,
        purchase_digest = EXCLUDED.purchase_digest, acquired_at = now(), revoked_at = NULL, updated_at = now()
        WHERE template_pack_ownership.status = 'revoked'`, [owner, packId, snapshot.platform, snapshot.productId, digest]);
    // Zero rows: the account already owned this pack through another purchase. This one is recorded and unlocks nothing new.
    return { outcome: unlocked.rowCount ? 'granted' : 'duplicate', digest, finished: false };
  }

  /** Tells the store the purchase was delivered and records it. Never fails the request: the unlock is already committed. */
  async #deliver(platform: Platform, snapshot: PackSnapshot, bound: Bound): Promise<StoreFinish> {
    if (bound.outcome === 'pending' || bound.outcome === 'refunded') return 'not_needed';
    const adapter = this.#adapter(platform);
    if (bound.finished) return 'done';
    if (!adapter.finishesOnServer) return 'on_device';
    let finish: StoreFinish;
    try { await adapter.finish(snapshot.purchaseRef); finish = 'done'; }
    catch (error) { if (!(error instanceof StoreUnavailableError)) logError('template_pack_finish_failed', error, { platform }); finish = 'retrying'; }
    if (finish === 'done') await this.#tx((client) => client.query('UPDATE template_pack_purchases SET store_finished_at = now() WHERE purchase_digest = $1 AND store_finished_at IS NULL', [bound.digest]));
    return finish;
  }

  /** Marks a granted purchase refunded and re-derives the pack's status. Only the ownership row changes: no task is read or touched. */
  async #revoke(client: Client, digest: string): Promise<boolean> {
    const refunded = await client.query<{ owner_id: string; pack_id: string }>(
      "UPDATE template_pack_purchases SET state = 'refunded', refunded_at = now() WHERE purchase_digest = $1 AND state = 'granted' RETURNING owner_id, pack_id", [digest]);
    const row = refunded.rows[0];
    if (!row) return false;
    const other = (await client.query<{ purchase_digest: string; platform: Platform; product_id: string }>(`
      SELECT purchase_digest, platform, product_id FROM template_pack_purchases WHERE owner_id = $1 AND pack_id = $2 AND state = 'granted'
      ORDER BY created_at DESC, purchase_digest LIMIT 1`, [row.owner_id, row.pack_id])).rows[0];
    if (other) {
      // Another granted purchase of the same pack still backs it: the account keeps the pack.
      await client.query(`UPDATE template_pack_ownership SET purchase_digest = $3, platform = $4, product_id = $5, updated_at = now()
        WHERE owner_id = $1 AND pack_id = $2 AND purchase_digest = $6`, [row.owner_id, row.pack_id, other.purchase_digest, other.platform, other.product_id, digest]);
    } else {
      await client.query(`UPDATE template_pack_ownership SET status = 'revoked', revoked_at = now(), updated_at = now()
        WHERE owner_id = $1 AND pack_id = $2 AND status = 'owned'`, [row.owner_id, row.pack_id]);
    }
    return true;
  }

  /** Authenticates and applies one store notification. Anything that is not a pack refund answers 'not_pack' so the caller can pass it on. */
  async handleNotification(platform: Platform, rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<NotificationOutcome> {
    const adapter = this.#adapters.get(platform);
    if (!adapter) return 'not_pack';
    let event: PackRefundEvent | 'not_pack' | null;
    try { event = await adapter.verifyNotification(rawBody, headers); }
    catch (error) { if (error instanceof StoreUnavailableError) throw unavailable(); throw error; }
    if (event === 'not_pack') return 'not_pack';
    if (!event || event.platform !== platform) throw new DomainError(401, 'UNAUTHENTICATED', 'Notification rejected.');
    if (event.eventTime.getTime() > Date.now() + MAX_FUTURE_MS) throw new DomainError(422, 'VALIDATION_ERROR', 'Notification rejected.');
    const outcome = await this.#tx((client) => this.#applyRefund(client, event));
    logEvent('template_pack_event', { platform, outcome });
    return outcome === 'duplicate_refund' ? 'duplicate' : outcome;
  }

  async #applyRefund(client: Client, event: PackRefundEvent): Promise<'revoked' | 'duplicate_refund' | 'noticed'> {
    const digest = packDigest(event.platform, event.purchaseRef);
    // Same lock order as purchase and restore (owner profile, then the purchase lock, then the ownership row). Without this a restore and a
    // refund of two purchases of one pack could deadlock.
    const holder = (await client.query<{ owner_id: string }>('SELECT owner_id FROM template_pack_purchases WHERE purchase_digest = $1', [digest])).rows[0];
    if (holder) await lockProfile(client, holder.owner_id);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`template-pack:${digest}`]);
    const seen = await client.query(`
      INSERT INTO template_pack_events(platform, event_id, purchase_digest, event_time, outcome) VALUES ($1, $2, $3, $4, 'noticed')
      ON CONFLICT (platform, event_id) DO NOTHING`, [event.platform, event.eventId, digest, event.eventTime]);
    if (seen.rowCount === 0) return 'duplicate_refund';
    const purchase = (await client.query<{ state: string }>('SELECT state FROM template_pack_purchases WHERE purchase_digest = $1 FOR UPDATE', [digest])).rows[0];
    let outcome: 'revoked' | 'duplicate_refund' | 'noticed';
    if (!purchase) {
      await client.query('INSERT INTO template_pack_refund_notices(purchase_digest, event_time) VALUES ($1, $2) ON CONFLICT DO NOTHING', [digest, event.eventTime]);
      outcome = 'noticed';
    } else {
      outcome = (await this.#revoke(client, digest)) ? 'revoked' : 'duplicate_refund';
    }
    await client.query('UPDATE template_pack_events SET outcome = $3 WHERE platform = $1 AND event_id = $2', [event.platform, event.eventId, outcome]);
    return outcome;
  }

  /**
   * Reconciliation: asks each store for the refunds and revocations it reports for the last `lookbackHours` and applies those it has not
   * seen. Repairs a lost notification. Safe to run often: every event is applied once. Also drops old event records. A store that cannot
   * be reached is skipped and counted.
   */
  async reconcile(options: { lookbackHours?: number } = {}) {
    const since = new Date(Date.now() - Math.min(Math.max(options.lookbackHours ?? 72, 1), 24 * 60) * 3_600_000);
    const result = { stores: 0, events: 0, revoked: 0, unreachable: 0, purged: 0 };
    for (const adapter of this.#adapters.values()) {
      let events: readonly PackRefundEvent[];
      try { events = await adapter.refundsSince(since); }
      catch (error) {
        if (!(error instanceof StoreUnavailableError)) logError('template_pack_reconcile_failed', error, { platform: adapter.platform });
        result.unreachable += 1; continue;
      }
      result.stores += 1;
      for (const event of events) {
        if (event.platform !== adapter.platform) continue;
        result.events += 1;
        if (await this.#tx((client) => this.#applyRefund(client, event)) === 'revoked') result.revoked += 1;
      }
    }
    result.purged = await this.purge();
    return result;
  }

  /** Notification records and unclaimed refund notices older than the refund window (EVENT_RETENTION_DAYS). They hold digests and times only. */
  async purge(days = EVENT_RETENTION_DAYS): Promise<number> {
    return this.#tx(async (client) => {
      const events = await client.query('DELETE FROM template_pack_events WHERE received_at < now() - make_interval(days => $1::int)', [days]);
      const notices = await client.query('DELETE FROM template_pack_refund_notices WHERE received_at < now() - make_interval(days => $1::int)', [days]);
      return (events.rowCount ?? 0) + (notices.rowCount ?? 0);
    });
  }
}
