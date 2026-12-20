/**
 * DC-073 TEST DOUBLE. Not a store integration.
 *
 * Stands in for Apple and Google non-consumable purchases so every server rule can be tested without a network or a store account.
 * Proofs and notifications are JSON signed with HMAC-SHA256 under a shared secret. It proves the server's behavior when an adapter
 * answers as specified, and nothing about Apple's or Google's real formats, certificates or sandbox. server.ts starts it only where
 * assertTestAdapterAllowed allows (PLANPAL_ENV local or test, never production), and nothing here holds a store credential.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Platform } from '../entitlements/lifecycle.js';
import { StoreUnavailableError, type PackAdapter, type PackRefundEvent, type PackSnapshot } from './adapter.js';

export const TEST_PACK_SIGNATURE_HEADER = 'x-test-signature';

export type TestPackClaims = {
  kind?: 'template_pack'; ref: string; product: string; state?: PackSnapshot['state']; purchasedAt: string; binding?: string | null;
};
export type TestPackNotification = { id: string; type: 'PACK_REFUND' | 'TOPUP_REFUND' | 'SUBSCRIPTION'; time: string; ref: string };

const sign = (secret: string, text: string) => createHmac('sha256', secret).update(text).digest('hex');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const same = (a: string, b: string) => a.length === b.length && /^[0-9a-f]+$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function signTestPack(secret: string, claims: TestPackClaims): string {
  const body = Buffer.from(JSON.stringify({ kind: 'template_pack', ...claims })).toString('base64url');
  return `${body}.${sign(secret, body)}`;
}
export function signTestPackNotification(secret: string, claims: TestPackNotification) {
  const rawBody = JSON.stringify(claims);
  return { rawBody, headers: { [TEST_PACK_SIGNATURE_HEADER]: sign(secret, rawBody) } };
}

export class TestPackAdapter implements PackAdapter {
  /** What `refundsSince` answers. A test fills it to model "the store's refund report". */
  readonly refunds: PackRefundEvent[] = [];
  /** Purchase refs the server has told the store about, in order. */
  readonly finished: string[] = [];
  down = false;
  /** Set to make `finish` throw, as a store that cannot be reached for the acknowledge call would. */
  finishFails = false;
  constructor(readonly platform: Platform, private readonly secret: string, readonly finishesOnServer = platform === 'google') {
    if (!secret) throw new Error('A signing secret is required.');
  }

  async verifyPurchase(token: string): Promise<PackSnapshot | null> {
    if (this.down) throw new StoreUnavailableError();
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra !== undefined || !same(signature, sign(this.secret, body))) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TestPackClaims;
      const purchasedAt = new Date(claims.purchasedAt);
      if (claims.kind !== 'template_pack' || typeof claims.ref !== 'string' || typeof claims.product !== 'string' || Number.isNaN(purchasedAt.getTime())) return null;
      const state = claims.state ?? 'purchased';
      if (!['purchased', 'pending', 'canceled', 'refunded'].includes(state)) return null;
      return { platform: this.platform, purchaseRef: claims.ref, productId: claims.product, state, purchasedAt, bindingToken: claims.binding ?? null, proofSha256: sha256(token) };
    } catch { return null; }
  }

  async verifyNotification(rawBody: string, headers: Readonly<Record<string, string | undefined>>): Promise<PackRefundEvent | 'not_pack' | null> {
    if (this.down) throw new StoreUnavailableError();
    const signature = headers[TEST_PACK_SIGNATURE_HEADER];
    if (!signature || !same(signature, sign(this.secret, rawBody))) return null;
    try {
      const claims = JSON.parse(rawBody) as TestPackNotification;
      if (claims.type !== 'PACK_REFUND') return 'not_pack';
      const eventTime = new Date(claims.time);
      if (typeof claims.id !== 'string' || typeof claims.ref !== 'string' || Number.isNaN(eventTime.getTime())) return null;
      return { platform: this.platform, eventId: claims.id, eventTime, purchaseRef: claims.ref };
    } catch { return null; }
  }

  async refundsSince(since: Date): Promise<readonly PackRefundEvent[]> {
    if (this.down) throw new StoreUnavailableError();
    return this.refunds.filter((event) => event.eventTime.getTime() >= since.getTime());
  }

  async finish(purchaseRef: string): Promise<void> {
    if (this.down || this.finishFails) throw new StoreUnavailableError();
    this.finished.push(purchaseRef);
  }
}
