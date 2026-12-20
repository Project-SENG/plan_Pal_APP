/**
 * DC-066 without a database: transition naming, the ad rule, billing-period configuration, and a cross-check that the
 * product catalog is the same in the DC-055 plan file, the API configuration and the mobile paywall.
 * Prices in config/store-offer-plan.v1.json are USD REFERENCE prices (owner-approved headline prices); the app never shows them.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../apps/api/src/config.js';
import { catalogGaps, readProductMap, readProductPeriods } from '../../apps/api/src/modules/entitlements/config.js';
import { classifyTransition, mayRequestAds, TIER_CAPABILITIES, type SubscriptionRow } from '../../apps/api/src/modules/entitlements/lifecycle.js';
import { DEFAULT_PLAN_POLICY } from '../../apps/api/src/modules/usage/plan.js';

const row = (over: Partial<SubscriptionRow> = {}): SubscriptionRow => ({
  state: 'active', product_id: 'p', tier: 'pro', auto_renew: true, period_end: new Date('2027-01-01T00:00:00Z'), grace_end: null, ...over,
});

describe('classifyTransition', () => {
  const cases: Array<[string, Partial<SubscriptionRow>, Partial<SubscriptionRow>, string | null]> = [
    ['first paid period', { state: 'expired', period_end: null }, {}, 'start'],
    ['pending becomes active', { state: 'pending', period_end: null }, {}, 'start'],
    ['renewal moves the period end', {}, { period_end: new Date('2027-02-01T00:00:00Z') }, 'renewal'],
    ['same state, same end: nothing to record', {}, {}, null],
    ['upgrade', {}, { tier: 'pro_plus' }, 'upgrade'],
    ['downgrade', { tier: 'pro_plus' }, { tier: 'pro' }, 'downgrade'],
    ['cancel (auto-renew off)', {}, { state: 'canceled' }, 'cancel'],
    ['resume', { state: 'canceled' }, {}, 'resume'],
    ['grace', {}, { state: 'grace', grace_end: new Date('2027-01-10T00:00:00Z') }, 'grace'],
    ['recovery from grace', { state: 'grace', grace_end: new Date('2027-01-10T00:00:00Z') }, {}, 'recover'],
    ['billing hold', {}, { state: 'on_hold' }, 'hold'],
    ['refund', {}, { state: 'refunded' }, 'refund'],
    ['refund of an already refunded row is not a new transition', { state: 'refunded' }, { state: 'refunded' }, null],
    ['expiry', {}, { state: 'expired' }, 'expire'],
    ['tier change while no access is a start, not an upgrade', { state: 'expired' }, { tier: 'pro_plus' }, 'start'],
  ];
  for (const [name, from, to, expected] of cases) {
    it(name, () => expect(classifyTransition(row(from), row(to))).toBe(expected));
  }
});

describe('ads', () => {
  it('both paid tiers carry ad_free and neither requests ads; only a verified Free view may', () => {
    expect(TIER_CAPABILITIES.pro).toContain('ad_free');
    expect(TIER_CAPABILITIES.pro_plus).toContain('ad_free');
    expect(mayRequestAds({ tier: 'pro', entitlements: ['ad_free'] })).toBe(false);
    expect(mayRequestAds({ tier: 'pro_plus', entitlements: ['ad_free'] })).toBe(false);
    expect(mayRequestAds({ tier: 'free', entitlements: [] })).toBe(true);
    expect(mayRequestAds(null)).toBe(false);
  });
});

describe('STORE_PRODUCTS with billing periods', () => {
  const env = {
    STORE_PRODUCTS: 'apple:a.pro.m=pro,apple:a.pro.y=pro/annual,apple:a.plus.m=pro_plus/monthly,apple:a.plus.y=pro_plus/annual,google:g.pro.y=pro/annual',
  };
  it('reads tier and period; an entry with no period is monthly (the pre-DC-066 format still works)', () => {
    const products = readProductMap(env);
    const periods = readProductPeriods(env);
    expect([...products]).toEqual([
      ['apple:a.pro.m', 'pro'], ['apple:a.pro.y', 'pro'], ['apple:a.plus.m', 'pro_plus'], ['apple:a.plus.y', 'pro_plus'], ['google:g.pro.y', 'pro'],
    ]);
    expect([...periods]).toEqual([
      ['apple:a.pro.m', 'monthly'], ['apple:a.pro.y', 'annual'], ['apple:a.plus.m', 'monthly'], ['apple:a.plus.y', 'annual'], ['google:g.pro.y', 'annual'],
    ]);
  });
  it('reports which of the four products a platform lacks', () => {
    const products = readProductMap(env);
    const periods = readProductPeriods(env);
    expect(catalogGaps(products, periods, 'apple')).toEqual([]);
    expect(catalogGaps(products, periods, 'google')).toEqual(['pro/monthly', 'pro_plus/monthly', 'pro_plus/annual']);
    expect(catalogGaps(new Map(), new Map(), 'apple')).toHaveLength(4);
  });
  it('rejects an unknown period or tier at startup and names only the variable', () => {
    for (const bad of ['apple:x=pro/weekly', 'apple:x=gold/annual', 'apple:x=pro/', 'apple:x=pro/annual/x']) {
      expect(() => readProductPeriods({ STORE_PRODUCTS: bad })).toThrow(ConfigurationError);
      try { readProductPeriods({ STORE_PRODUCTS: bad }); } catch (error) { expect(String((error as Error).message)).not.toContain(bad); }
    }
  });
});

describe('one catalog: DC-055 plan file, API configuration and mobile paywall', () => {
  const plan = JSON.parse(readFileSync(new URL('../../config/store-offer-plan.v1.json', import.meta.url), 'utf8')) as {
    subscriptionProducts: { productKey: string; tier: string; billingPeriod: string; referencePriceMinor: number }[];
  };
  it('lists exactly the four approved products with the approved USD reference prices', () => {
    expect(Object.fromEntries(plan.subscriptionProducts.map((p) => [p.productKey, p.referencePriceMinor]))).toEqual({
      pro_monthly: 1499, pro_annual: 13999, pro_plus_monthly: 2999, pro_plus_annual: 27999,
    });
  });
  it('Pro Plus never allows less than Pro (ASSUMED starting allowances, owner approval open)', () => {
    expect(DEFAULT_PLAN_POLICY.pro_plus.ai_job).toBeGreaterThanOrEqual(DEFAULT_PLAN_POLICY.pro.ai_job);
    expect(DEFAULT_PLAN_POLICY.pro_plus.audio_second).toBeGreaterThanOrEqual(DEFAULT_PLAN_POLICY.pro.audio_second);
  });
  it('the mobile model builds prices only from store text: no USD reference amount appears in it', () => {
    const source = readFileSync(new URL('../../apps/mobile/src/features/subscription/model.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/14\.99|139\.99|29\.99|279\.99|1499|13999|2999|27999/);
  });
});
