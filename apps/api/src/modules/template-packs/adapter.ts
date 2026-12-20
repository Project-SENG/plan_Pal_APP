/**
 * DC-073: the boundary to the app stores for NON-CONSUMABLE template-pack purchases.
 *
 * Same rule as DC-056 and DC-067: everything that talks to Apple or Google, or checks a store signature, sits behind this interface,
 * and the service sees only normalised, authenticated observations. A forged or unsigned input makes the adapter return null; a store
 * that cannot be reached throws StoreUnavailableError so the caller answers 503 and the app tries again.
 *
 * Real adapters (Apple App Store Server API for non-consumables, Google Play Developer API purchases.products) need the owner's store
 * credentials and sandbox accounts, which do not exist yet (docs/evidence/dc073/handoff.md). Only the signed test double exists.
 */
import type { Platform } from '../entitlements/lifecycle.js';
export { StoreUnavailableError } from '../entitlements/adapter.js';

/** What the store itself says about one pack purchase. */
export type PackSnapshot = Readonly<{
  platform: Platform;
  /** Store-stable id of this one purchase (Apple transactionId, Google orderId). Hashed before it is stored, never kept. */
  purchaseRef: string;
  productId: string;
  /** pending: not paid yet (Google PENDING). canceled: never paid. refunded: the store already refunded or revoked it. */
  state: 'purchased' | 'pending' | 'canceled' | 'refunded';
  purchasedAt: Date;
  /** The account-binding token the app gave the store at purchase time (Apple appAccountToken, Google obfuscatedAccountId). */
  bindingToken: string | null;
  /** SHA-256 of the signed proof, hex. The proof itself is never stored. */
  proofSha256: string;
}>;

/** A store notification that a pack purchase was refunded or revoked. */
export type PackRefundEvent = Readonly<{
  platform: Platform;
  /** Store-unique id of the notification, used for deduplication. */
  eventId: string;
  /** The store's own time. */
  eventTime: Date;
  purchaseRef: string;
}>;

export interface PackAdapter {
  readonly platform: Platform;
  /**
   * true: the server tells the store the purchase was delivered (Google: acknowledge, due within three days or the store refunds it).
   * false: only the device can (Apple finishTransaction), and the app does it after the server answers.
   */
  readonly finishesOnServer: boolean;
  /** Verifies a purchase proof from the app. null when it is forged, malformed or not ours. */
  verifyPurchase(token: string): Promise<PackSnapshot | null>;
  /**
   * Authenticates a store notification. An authenticated notification that is not about a template pack (a subscription event, a
   * top-up refund, a test ping) answers 'not_pack' so the caller can pass it on; null when authentication fails.
   * A real adapter MUST answer 'not_pack' (never null, never throw) for those: the webhook offers every store notification to this
   * adapter, and a null here is a 401 that loses subscription and top-up events.
   */
  verifyNotification(rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<PackRefundEvent | 'not_pack' | null>;
  /** Refunds and revocations the store reports since `since`. For reconciliation when a notification was lost. */
  refundsSince(since: Date): Promise<readonly PackRefundEvent[]>;
  /** Tells the store the purchase was delivered (acknowledge). Idempotent. Only called when `finishesOnServer`. */
  finish(purchaseRef: string): Promise<void>;
}
