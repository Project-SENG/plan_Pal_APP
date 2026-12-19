import { formatMinor, friendLines, groupCode, normalizeCode, offerLines, parseReferralStatus, rewardLines, shareMessage, type Redemption, type ReferralStatus } from '../model';

const status = (over: Partial<ReferralStatus> = {}): ReferralStatus => ({
  code: 'ABCDEFGH23', share_url: null, friends: { joined: 0, waiting: 0, qualified: 0, under_review: 0 }, rewards_redeemed: 0,
  discount_percent: 0, next_discount_percent: 10, qualification_days: 14, reward: 'none', campaign: 'unknown', redemption: null, used_code: false, ...over,
});
const offer = (over: Partial<Redemption> = {}): Redemption => ({
  id: '10000000-0000-4000-8000-000000000001', state: 'reserved', platform: 'google', product_key: 'pro_monthly', earned_percent: 12, effective_percent: 12,
  regular_price_minor: 1499, offer_price_minor: 1319, currency: 'USD', duration: 'P1M', expires_at: '2026-12-19T12:00:00Z', store_product_id: 'p', offer_ref: 'o', ...over,
});

describe('referral model', () => {
  it('parses only what the contract allows', () => {
    expect(parseReferralStatus(status())).toEqual(status());
    expect(parseReferralStatus({ ...status(), code: 'abc' })).toBeNull();
    expect(parseReferralStatus({ ...status(), share_url: 'http://insecure.example/r/x' })).toBeNull();
    expect(parseReferralStatus({ ...status(), friends: { joined: -1, waiting: 0, qualified: 0, under_review: 0 } })).toBeNull();
    expect(parseReferralStatus({ ...status(), redemption: { ...offer(), offer_price_minor: 1499 } })).toBeNull(); // not a discount
    expect(parseReferralStatus({ ...status(), redemption: { ...offer(), duration: 'P1Y' } })).toBeNull();
  });

  it('never calls a free sign-up a reward', () => {
    const lines = friendLines(status({ friends: { joined: 2, waiting: 0, qualified: 0, under_review: 0 } }));
    expect(lines).toEqual(['2 friends have signed up but not subscribed. A free sign-up does not earn a reward.']);
    expect(rewardLines(status())[0]).toBe('You earn a reward when a friend you invited subscribes and keeps their plan.');
  });

  it('describes every group with the server counts', () => {
    const lines = friendLines(status({ friends: { joined: 1, waiting: 2, qualified: 3, under_review: 1 }, qualification_days: 14 }));
    expect(lines).toEqual([
      '1 friend has signed up but not subscribed. A free sign-up does not earn a reward.',
      '2 friends have subscribed. Each one counts after 14 days if they keep their plan.',
      '1 sign-up is being checked. It does not count until approved.',
      '3 friends have qualified.',
    ]);
    expect(rewardLines(status({ discount_percent: 14, next_discount_percent: 16, rewards_redeemed: 1 }))).toEqual([
      'Your reward: 14% off one month of Pro or Pro Plus (monthly plans only).', 'With one more qualified friend: 16% off one month.', '1 reward redeemed so far.',
    ]);
    expect(rewardLines(status({ discount_percent: 30, next_discount_percent: null }))[1]).toBe('You have reached the largest reward.');
  });

  it('shows the stored store price, the effective discount when it differs, and makes no automatic-renewal promise', () => {
    const lines = offerLines(offer({ effective_percent: 11, offer_price_minor: 1334 }), new Date('2026-12-19T11:00:00Z'), 'en-US');
    expect(lines[0]).toBe('Pro (monthly): $13.34 for one month instead of $14.99 (11% off).');
    expect(lines[1]).toBe('You earned 12% off. Google Play only offers 11% at this price, so that is what you get.');
    expect(lines.join(' ')).toMatch(/renews at the regular price, \$14\.99 a month, unless you cancel/);
    expect(lines.join(' ')).toMatch(/not applied to a renewal automatically/);
    expect(lines.join(' ')).not.toMatch(/automatically (applied|added|discount)/i);
    expect(offerLines(offer(), new Date('2026-12-19T13:00:00Z'), 'en-US').join(' ')).toMatch(/This offer has expired/);
  });

  it('formats prices with the currency\'s own decimals', () => {
    expect(formatMinor(1499, 'USD', 'en-US')).toBe('$14.99');
    expect(formatMinor(1500, 'JPY', 'en-US')).toBe('¥1,500');
  });

  it('accepts a code typed with spaces, dashes or lower case, and groups it for reading', () => {
    expect(normalizeCode(' abcd-efgh 23 ')).toBe('ABCDEFGH23');
    expect(normalizeCode('ABCDEFGH2O')).toBeNull(); // O is never in a code
    expect(groupCode('ABCDEFGH23')).toBe('ABCD EFGH 23');
  });

  it('shares a code, and a link only when the server has one', () => {
    expect(shareMessage(status())).toBe('Try Plan Pal. After you sign up, enter my invite code ABCD EFGH 23 in Settings.');
    expect(shareMessage(status({ share_url: 'https://planpal.example/r/ABCDEFGH23' }))).toMatch(/^Try Plan Pal with my invite: https:\/\/planpal\.example\/r\/ABCDEFGH23 /);
  });
});
