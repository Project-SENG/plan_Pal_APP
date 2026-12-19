/**
 * DC-061: what the referral screen shows, read in one transaction from the DC-059 credit ledger and the DC-060
 * redemption ledger. The app shows these numbers as they are; it never counts or prices anything itself.
 *
 * Friends of this referrer, by where they are (each friend is in exactly one of the first three, or under review):
 *   joined        signed up with the code but has not subscribed: NO reward, and the screen must not say so
 *   waiting       subscribed; the reward is credited after the qualification window (DC-059, 14 days) if not refunded
 *   qualified     credited friends (grants minus reversals): this decides the discount
 *   under_review  held for review (burst or reciprocal pattern); counts for nothing until a person approves it
 * Reward (one per new qualified friend, DC-060):
 *   none          no qualified friend, or the discount is 0
 *   available     a reward can be redeemed now (if the campaign is open in this store)
 *   in_progress   a reservation exists (reserved, or failed and waiting for the store to confirm nothing was redeemed)
 *   redeemed      the latest reward was redeemed; the next one needs another qualified friend
 */
import { ConfigurationError } from '../../config.js';
import type { DatabaseDependency } from '../../database.js';
import { DomainError, type Client } from '../domain/http.js';
import { REFERRAL_CAP_PERCENT, REFERRAL_VEST_DAYS, referralDiscountPercent } from './policy.js';
import type { ReferralLedger } from './ledger.js';
import type { Platform, Redemption, ReferralRedemption } from './redemption.js';

export type RewardState = 'none' | 'available' | 'in_progress' | 'redeemed';

export type ReferralStatusView = {
  code: string;
  share_url: string | null;
  friends: { joined: number; waiting: number; qualified: number; under_review: number };
  rewards_redeemed: number;
  discount_percent: number;
  next_discount_percent: number | null;
  qualification_days: number;
  reward: RewardState;
  campaign: 'open' | 'blocked' | 'unknown';
  redemption: RedemptionView | null;
  used_code: boolean;
};

export type RedemptionView = {
  id: string; state: Redemption['state']; platform: Platform; product_key: Redemption['productKey'];
  earned_percent: number; effective_percent: number; regular_price_minor: number; offer_price_minor: number;
  currency: string; duration: string; expires_at: string; store_product_id: string; offer_ref: string;
};

export const redemptionView = (r: Redemption): RedemptionView => ({
  id: r.id, state: r.state, platform: r.platform, product_key: r.productKey,
  earned_percent: r.terms.earnedPercent, effective_percent: r.terms.effectivePercent,
  regular_price_minor: r.terms.regularPriceMinor, offer_price_minor: r.terms.offerPriceMinor,
  currency: r.terms.currency, duration: r.terms.duration, expires_at: r.expiresAt.toISOString(),
  store_product_id: r.storeProductId, offer_ref: r.offerRef,
});

/** `REFERRAL_SHARE_URL_BASE`, for example https://planpal.example/r/ : the code is appended. https only; unset means "share the code". */
export function readShareUrlBase(env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = env.REFERRAL_SHARE_URL_BASE?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConfigurationError(['REFERRAL_SHARE_URL_BASE']); }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) throw new ConfigurationError(['REFERRAL_SHARE_URL_BASE']);
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

type Counts = { joined: number; waiting: number; under_review: number; qualified: number; redeemed: number; used_code: boolean };

async function counts(client: Client, owner: string): Promise<Counts> {
  const { rows } = await client.query<Counts>(`
    WITH mine AS (
      SELECT x.state, x.held FROM referral_attributions x JOIN referral_codes c ON c.code = x.code WHERE c.owner_id = $1
    )
    SELECT
      (SELECT count(*)::int FROM mine WHERE state = 'attributed' AND NOT held) AS joined,
      (SELECT count(*)::int FROM mine WHERE state = 'pending' AND NOT held) AS waiting,
      (SELECT count(*)::int FROM mine WHERE held AND state IN ('attributed', 'pending')) AS under_review,
      referral_qualified_count($1) AS qualified,
      (SELECT count(*)::int FROM referral_redemptions WHERE owner_id = $1 AND state = 'consumed') AS redeemed,
      EXISTS (SELECT 1 FROM referral_attributions WHERE owner_id = $1) AS used_code`, [owner]);
  return rows[0]!;
}

/** The newest reward and its reservation, by the same watermark rule DC-060's reserve uses. */
async function reward(client: Client, owner: string, discount: number): Promise<{ state: RewardState; id: string | null }> {
  if (discount < 1) return { state: 'none', id: null };
  const { rows } = await client.query<{ id: string; state: string }>(`
    SELECT r.id, r.state FROM referral_redemptions r
    WHERE r.owner_id = $1 AND r.state IN ('reserved', 'failed', 'consumed')
      AND r.credit_watermark = (SELECT max(e.id) FROM referral_credit_events e WHERE e.owner_id = $1 AND e.kind = 'grant')`, [owner]);
  const row = rows[0];
  if (!row) return { state: 'available', id: null };
  return { state: row.state === 'consumed' ? 'redeemed' : 'in_progress', id: row.id };
}

export class ReferralStatusReader {
  constructor(
    private readonly database: DatabaseDependency,
    private readonly ledger: ReferralLedger,
    private readonly redemption: ReferralRedemption,
    private readonly shareUrlBase: string | null = null,
  ) {}

  async read(owner: string, store: { platform?: Platform; territory?: string } = {}): Promise<ReferralStatusView> {
    if (!this.database.transaction) throw new DomainError(503, 'PROVIDER_UNAVAILABLE', 'Data service is unavailable.');
    const code = await this.ledger.codeFor(owner);
    const read = await this.database.transaction(async (client) => {
      const c = await counts(client, owner);
      const discount = referralDiscountPercent(c.qualified);
      return { c, discount, reward: await reward(client, owner, discount) };
    });
    const campaign = store.platform && store.territory ? await this.redemption.campaignStatus(store.platform, store.territory) : 'unknown';
    const current = read.reward.id ? await this.redemption.get(owner, read.reward.id) : null;
    const next = referralDiscountPercent(read.c.qualified + 1);
    return {
      code,
      share_url: this.shareUrlBase ? `${this.shareUrlBase}${code}` : null,
      friends: { joined: read.c.joined, waiting: read.c.waiting, qualified: read.c.qualified, under_review: read.c.under_review },
      rewards_redeemed: read.c.redeemed,
      discount_percent: read.discount,
      next_discount_percent: read.discount >= REFERRAL_CAP_PERCENT ? null : next,
      qualification_days: REFERRAL_VEST_DAYS,
      reward: read.reward.state,
      campaign,
      redemption: current ? redemptionView(current) : null,
      used_code: read.c.used_code,
    };
  }
}
