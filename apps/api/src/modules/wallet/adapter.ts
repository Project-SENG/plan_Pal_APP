/**
 * DC-067: the boundary to the app stores for consumable top-up purchases.
 *
 * Same rule as DC-056: everything that talks to Apple or Google, or checks a store signature, sits behind this interface, and the
 * service sees only normalised, authenticated observations. A forged or unsigned input makes the adapter return null; a store that
 * cannot be reached throws StoreUnavailableError so the caller answers 503 and the app tries again.
 *
 * Real adapters (Apple App Store Server API for consumables, Google Play Developer API purchases.products) need the owner's store
 * credentials and sandbox accounts, which do not exist yet (docs/evidence/dc067/handoff.md). Only the signed test double exists.
 */
import type { Platform } from '../entitlements/lifecycle.js';
export { StoreUnavailableError } from '../entitlements/adapter.js';

/** What the store itself says about one consumable purchase. */
export type TopUpSnapshot = Readonly<{
  platform: Platform;
  /** Store-stable id of this one purchase (Apple transactionId, Google orderId). Hashed before it is stored, never kept. */
  purchaseRef: string;
  productId: string;
  /** pending: not paid yet (Google PENDING). canceled: never paid. refunded: the store already refunded or voided it. */
  state: 'purchased' | 'pending' | 'canceled' | 'refunded';
  purchasedAt: Date;
  /** The account-binding token the app gave the store at purchase time (Apple appAccountToken, Google obfuscatedAccountId). */
  bindingToken: string | null;
  /** SHA-256 of the signed proof, hex. The proof itself is never stored. */
  proofSha256: string;
}>;

/** A store notification that a purchase was refunded or voided. */
export type TopUpRefundEvent = Readonly<{
  platform: Platform;
  /** Store-unique id of the notification, used for deduplication. */
  eventId: string;
  /** The store's own time. */
  eventTime: Date;
  purchaseRef: string;
}>;

export interface TopUpAdapter {
  readonly platform: Platform;
  /**
   * true: the server tells the store the purchase was delivered (Google: consume). false: only the device can (Apple finishTransaction),
   * and the app does it after the server answers; the server then cannot retry it.
   */
  readonly finishesOnServer: boolean;
  /** Verifies a purchase token from the app. null when it is forged, malformed or not ours. */
  verifyPurchase(token: string): Promise<TopUpSnapshot | null>;
  /**
   * Authenticates a store notification. A valid notification that is not about a consumable (a subscription event, a test ping) answers
   * 'not_topup' so the caller can pass it on; null when authentication fails.
   * A real adapter MUST answer 'not_topup' (never null, never throw) for an authenticated notification that is not about a consumable:
   * the webhook offers every store notification to this adapter first, and a null here is a 401 that loses subscription events.
   */
  verifyNotification(rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<TopUpRefundEvent | 'not_topup' | null>;
  /** Refunds and voids the store reports since `since`. For reconciliation when a notification was lost. Needs no stored purchase reference. */
  refundsSince(since: Date): Promise<readonly TopUpRefundEvent[]>;
  /** Tells the store the purchase was delivered (consume or acknowledge). Idempotent. Only called when `finishesOnServer`. */
  finish(purchaseRef: string): Promise<void>;
}
