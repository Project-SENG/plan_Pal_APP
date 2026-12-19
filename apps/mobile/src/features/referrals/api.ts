import { UnexpectedResponseError } from '../api/errors';
import { parseRedemption, parseReferralStatus, type Platform, type Redemption, type ReferralStatus } from './model';

export type Requester = (path: string, init?: RequestInit) => Promise<unknown>;

export type ReservedOffer = Readonly<{
  outcome: 'reserved' | 'replayed' | 'in_progress' | 'already_redeemed';
  redemption: Redemption;
  authorization: Readonly<{ keyId: string; signature: string; issuedAt: string }> | null;
}>;

const post = (body: unknown): RequestInit => ({
  method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

/** DC-061 endpoints. The app sends a code, a store and a product; never a count, a discount or a price. */
export function createReferralApi(request: Requester) {
  return {
    async status(store?: { platform: Platform; territory: string } | null): Promise<ReferralStatus> {
      const query = store ? `?platform=${store.platform}&territory=${encodeURIComponent(store.territory)}` : '';
      const parsed = parseReferralStatus(await request(`/api/v1/referrals${query}`, { method: 'GET', headers: { Accept: 'application/json' } }));
      if (!parsed) throw new UnexpectedResponseError();
      return parsed;
    },
    async enterCode(code: string): Promise<void> {
      const body = await request('/api/v1/referrals/code', post({ code }));
      if (!body || typeof body !== 'object' || (body as { accepted?: unknown }).accepted !== true) throw new UnexpectedResponseError();
    },
    async redeem(input: { platform: Platform; productKey: Redemption['product_key']; territory: string; idempotencyKey: string }): Promise<ReservedOffer> {
      const body = await request('/api/v1/referrals/redemptions', post({
        platform: input.platform, product_key: input.productKey, territory: input.territory, idempotency_key: input.idempotencyKey,
      }));
      const v = body as { outcome?: unknown; redemption?: unknown; authorization?: unknown } | null;
      const redemption = parseRedemption(v?.redemption);
      const outcome = v?.outcome;
      if (!redemption || !['reserved', 'replayed', 'in_progress', 'already_redeemed'].includes(String(outcome))) throw new UnexpectedResponseError();
      const a = v!.authorization as { key_id?: unknown; signature?: unknown; issued_at?: unknown } | null;
      if (a !== null && (typeof a?.key_id !== 'string' || typeof a.signature !== 'string' || typeof a.issued_at !== 'string')) throw new UnexpectedResponseError();
      return {
        outcome: outcome as ReservedOffer['outcome'], redemption,
        authorization: a ? { keyId: a.key_id as string, signature: a.signature as string, issuedAt: a.issued_at as string } : null,
      };
    },
  };
}
export type ReferralApi = ReturnType<typeof createReferralApi>;
