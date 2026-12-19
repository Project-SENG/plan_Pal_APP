/**
 * DC-061: the rules of the referral screen. Every number comes from the server (GET /api/v1/referrals); this file only
 * checks the shape and turns it into plain sentences. It never counts friends or computes a price itself.
 *
 * Wording rules (acceptance):
 *  - a free sign-up is never called a reward: "joined" friends earn nothing until they subscribe and qualify;
 *  - the price shown is the store offer stored with the reservation, and the store shows the final price before payment;
 *  - nothing promises that a reward is applied to a renewal automatically: the person applies it in the store.
 */
export type Platform = 'apple' | 'google';
export type RewardState = 'none' | 'available' | 'in_progress' | 'redeemed';
export type RedemptionState = 'reserved' | 'consumed' | 'failed' | 'released';

export type Redemption = Readonly<{
  id: string; state: RedemptionState; platform: Platform; product_key: 'pro_monthly' | 'pro_plus_monthly';
  earned_percent: number; effective_percent: number; regular_price_minor: number; offer_price_minor: number;
  currency: string; duration: 'P1M'; expires_at: string; store_product_id: string; offer_ref: string;
}>;

export type ReferralStatus = Readonly<{
  code: string;
  share_url: string | null;
  friends: Readonly<{ joined: number; waiting: number; qualified: number; under_review: number }>;
  rewards_redeemed: number;
  discount_percent: number;
  next_discount_percent: number | null;
  qualification_days: number;
  reward: RewardState;
  campaign: 'open' | 'blocked' | 'unknown';
  redemption: Redemption | null;
  used_code: boolean;
}>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);

export function parseRedemption(value: unknown): Redemption | null {
  if (!isObject(value)) return null;
  const v = value;
  if (typeof v.id !== 'string' || !oneOf(v.state, ['reserved', 'consumed', 'failed', 'released'] as const) || !oneOf(v.platform, ['apple', 'google'] as const)) return null;
  if (!oneOf(v.product_key, ['pro_monthly', 'pro_plus_monthly'] as const) || v.duration !== 'P1M') return null;
  if (![v.earned_percent, v.effective_percent, v.regular_price_minor, v.offer_price_minor].every(count)) return null;
  if ((v.offer_price_minor as number) >= (v.regular_price_minor as number)) return null;
  if (typeof v.currency !== 'string' || !/^[A-Z]{3}$/.test(v.currency) || typeof v.expires_at !== 'string' || Number.isNaN(Date.parse(v.expires_at))) return null;
  if (typeof v.store_product_id !== 'string' || typeof v.offer_ref !== 'string') return null;
  return v as unknown as Redemption;
}

/** The server's answer, or null when it does not match the contract (the screen then shows an error, not guesses). */
export function parseReferralStatus(value: unknown): ReferralStatus | null {
  if (!isObject(value) || !isObject(value.friends)) return null;
  const v = value; const f = value.friends;
  if (typeof v.code !== 'string' || !/^[A-HJKMNP-Z2-9]{10}$/.test(v.code)) return null;
  if (v.share_url !== null && (typeof v.share_url !== 'string' || !v.share_url.startsWith('https://'))) return null;
  if (![f.joined, f.waiting, f.qualified, f.under_review, v.rewards_redeemed, v.discount_percent, v.qualification_days].every(count)) return null;
  if (v.next_discount_percent !== null && !count(v.next_discount_percent)) return null;
  if (!oneOf(v.reward, ['none', 'available', 'in_progress', 'redeemed'] as const) || !oneOf(v.campaign, ['open', 'blocked', 'unknown'] as const)) return null;
  if (typeof v.used_code !== 'boolean') return null;
  const redemption = v.redemption === null ? null : parseRedemption(v.redemption);
  if (v.redemption !== null && !redemption) return null;
  return { ...(v as unknown as ReferralStatus), redemption };
}

/** What the person types: spaces and dashes are allowed, letters are case-insensitive. Null when it cannot be a code. */
export function normalizeCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-HJKMNP-Z2-9]{10}$/.test(code) ? code : null;
}

/** "ABCD EFGH 23": easier to read aloud and to type. */
export const groupCode = (code: string) => `${code.slice(0, 4)} ${code.slice(4, 8)} ${code.slice(8)}`;

/** A price in minor units, formatted with the currency's own decimals (JPY has none, EUR has two). */
export function formatMinor(minor: number, currency: string, locale?: string): string {
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency });
  const decimals = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(minor / 10 ** decimals);
}

export const PRODUCT_NAME: Readonly<Record<Redemption['product_key'], string>> = { pro_monthly: 'Pro (monthly)', pro_plus_monthly: 'Pro Plus (monthly)' };
export const STORE_NAME: Readonly<Record<Platform, string>> = { apple: 'the App Store', google: 'Google Play' };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One sentence per non-empty group of friends, in the order a friend moves through them. */
export function friendLines(status: ReferralStatus): string[] {
  const { joined, waiting, qualified, under_review } = status.friends;
  const lines: string[] = [];
  if (joined > 0) lines.push(`${plural(joined, 'friend has', 'friends have')} signed up but not subscribed. A free sign-up does not earn a reward.`);
  if (waiting > 0) lines.push(`${plural(waiting, 'friend has', 'friends have')} subscribed. Each one counts after ${status.qualification_days} days if they keep their plan.`);
  if (under_review > 0) lines.push(`${plural(under_review, 'sign-up is', 'sign-ups are')} being checked. ${under_review === 1 ? 'It does' : 'They do'} not count until approved.`);
  if (qualified > 0) lines.push(`${plural(qualified, 'friend has', 'friends have')} qualified.`);
  if (lines.length === 0) lines.push('No friends have used your code yet.');
  return lines;
}

/** What the person has earned and what the next qualified friend would add. */
export function rewardLines(status: ReferralStatus): string[] {
  const lines: string[] = [];
  if (status.discount_percent > 0) {
    lines.push(`Your reward: ${status.discount_percent}% off one month of Pro or Pro Plus (monthly plans only).`);
  } else {
    lines.push('You earn a reward when a friend you invited subscribes and keeps their plan.');
  }
  if (status.next_discount_percent !== null) {
    lines.push(`With one more qualified friend: ${status.next_discount_percent}% off one month.`);
  } else {
    lines.push('You have reached the largest reward.');
  }
  if (status.rewards_redeemed > 0) lines.push(`${plural(status.rewards_redeemed, 'reward', 'rewards')} redeemed so far.`);
  return lines;
}

/** The store offer that was reserved, in words. Never a promise about later renewals. */
export function offerLines(r: Redemption, now: Date, locale?: string): string[] {
  const offer = formatMinor(r.offer_price_minor, r.currency, locale);
  const regular = formatMinor(r.regular_price_minor, r.currency, locale);
  const lines = [
    `${PRODUCT_NAME[r.product_key]}: ${offer} for one month instead of ${regular} (${r.effective_percent}% off).`,
  ];
  if (r.effective_percent !== r.earned_percent) {
    lines.push(`You earned ${r.earned_percent}% off. ${STORE_NAME[r.platform][0]!.toUpperCase()}${STORE_NAME[r.platform].slice(1)} only offers ${r.effective_percent}% at this price, so that is what you get.`);
  }
  lines.push(`After that month the plan renews at the regular price, ${regular} a month, unless you cancel in ${STORE_NAME[r.platform]}.`);
  lines.push(`${STORE_NAME[r.platform][0]!.toUpperCase()}${STORE_NAME[r.platform].slice(1)} shows the final price before you confirm. The reward is not applied to a renewal automatically.`);
  if (r.state === 'reserved') {
    const expires = new Date(r.expires_at);
    lines.push(expires.getTime() > now.getTime()
      ? `This offer is held for you until ${expires.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}.`
      : 'This offer has expired. If you did not finish in the store, your reward comes back once the store confirms it.');
  }
  if (r.state === 'failed') lines.push('The purchase did not go through. Your reward comes back once the store confirms nothing was redeemed.');
  if (r.state === 'consumed') lines.push('Redeemed.');
  return lines;
}

/** The share-sheet text. A code always; a link only when the server configured one. No contacts are read. */
export function shareMessage(status: ReferralStatus): string {
  const code = groupCode(status.code);
  return status.share_url
    ? `Try Plan Pal with my invite: ${status.share_url} (or enter code ${code} after you sign up).`
    : `Try Plan Pal. After you sign up, enter my invite code ${code} in Settings.`;
}
