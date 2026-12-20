/**
 * DC-057: the boundary to the store purchase library (StoreKit on iOS, Play Billing on Android).
 *
 * The screen and the rules never import a store SDK. They use a `PurchaseProvider`. This build ships NO real
 * provider: installing one (for example expo-iap or react-native-iap) needs a development build, the owner's
 * store accounts and sandbox testers, and an owner decision on the library. Until one is registered the screen
 * says purchases are not available in this build, and Free keeps working. See docs/runbooks/subscriptions.md.
 */
import type { Platform, ProductKey, StoreProduct } from './model';

export type PurchaseProof = Readonly<{ platform: Platform; token: string }>;

export class PurchasesUnavailableError extends Error {
  constructor() { super('Purchases are not available in this build.'); this.name = 'PurchasesUnavailableError'; }
}

export interface PurchaseProvider {
  readonly platform: Platform;
  /** Localized products for the given store ids. Returns only products the store knows. */
  getProducts(ids: Readonly<Partial<Record<ProductKey, string>>>): Promise<StoreProduct[]>;
  /**
   * Starts the store purchase sheet. `accountBindingToken` MUST be passed to the store (Apple appAccountToken,
   * Google obfuscatedExternalAccountId) so the server can tie the purchase to this account only.
   * Resolves with the proof to verify on the server, 'cancelled' when the person backed out, or 'pending' when
   * the store is waiting (for example parental approval).
   */
  purchase(productId: string, accountBindingToken: string): Promise<PurchaseProof | 'cancelled' | 'pending'>;
  /** Proofs of purchases that the device's store account already holds. */
  restore(): Promise<PurchaseProof[]>;
  /**
   * Tells the store a purchase is done (finishTransaction / acknowledge). Call it ONLY after the server granted
   * access for this proof: an unacknowledged Google purchase is refunded automatically after 3 days, which is the
   * person's protection when the server could not accept it.
   */
  finish(proof: PurchaseProof): Promise<void>;
  /**
   * Purchases the store completes later (a pending purchase approved by a parent, an interrupted purchase, a renewal
   * delivered at launch). Returns an unsubscribe function. A real provider must implement it.
   */
  onPurchaseUpdate?(listener: (proof: PurchaseProof) => void): () => void;
  /**
   * DC-061, optional: the store country of the signed-in store account (Apple storefront, Play billing country), as
   * 2 or 3 capital letters. Not the device region: prices and offers follow the store account.
   */
  storefront?(): Promise<string | null>;
  /**
   * DC-061, optional: buy `productId` with a referral store offer that the server reserved (Apple promotional offer
   * with the server's signature, or a Google Play offer). Same results as `purchase`.
   */
  purchaseWithOffer?(productId: string, accountBindingToken: string, offer: StoreOfferInput): Promise<PurchaseProof | 'cancelled' | 'pending'>;
}

/** What the server returned for a reserved referral offer. The reservation id is the Apple nonce. */
export type StoreOfferInput = Readonly<{ offerRef: string; reservationId: string; authorization: Readonly<{ keyId: string; signature: string; issuedAt: string }> | null }>;

let registered: PurchaseProvider | null = null;
export const registerPurchaseProvider = (provider: PurchaseProvider | null) => { registered = provider; };
export const getPurchaseProvider = (): PurchaseProvider | null => registered;
