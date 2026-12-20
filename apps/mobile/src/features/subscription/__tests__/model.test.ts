import {
  buildPlans, canBuy, deviceStore, mayRequestAds, offeredKey, otherStoreNotice, parseEntitlement, parseProductIds, parseTierNote, planLabel, PRODUCT_INFO, PRODUCT_KEYS, renewalTerms, screenKind, yearlySaving,
  type Entitlement, type StoreProduct,
} from '../model';
// The server rule and the plan file live outside the mobile app; the root test run cannot load mobile source in CI, so the parity checks run here.
import { mayRequestAds as apiMayRequestAds } from '../../../../../api/src/modules/entitlements/lifecycle';

const base: Entitlement = {
  tier: 'free', entitlements: [], state: 'none', access_until: null, auto_renew: false, store: null,
  account_binding_token: '10000000-0000-4000-8000-000000000001', deletion_notice: null, checked_at: '2026-12-18T10:00:00Z',
};
const paid = (over: Partial<Entitlement>): Entitlement => ({ ...base, tier: 'pro', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', access_until: '2027-01-18T00:00:00Z', store: 'apple', ...over });
const product = (productKey: StoreProduct['productKey'], priceText: string, priceMicros: number | null, currency: string | null = 'EUR'): StoreProduct =>
  ({ productKey, productId: `id.${productKey}`, priceText, priceMicros, currency, offerText: null });

describe('DC-066: Pro Plus, annual billing and ads', () => {
  it('the mobile rule and the API rule agree on every case', () => {
    const views = [null, undefined, { tier: 'free', entitlements: [] }, { tier: 'free', entitlements: ['ad_free'] },
      { tier: 'pro', entitlements: ['ad_free'] }, { tier: 'pro_plus', entitlements: ['ad_free'] }, { tier: 'pro_plus', entitlements: [] }] as const;
    for (const view of views) {
      const wire = view ? { ...view, entitlements: [...view.entitlements] } : view;
      expect(mayRequestAds(wire as never)).toBe(apiMayRequestAds(wire as never));
    }
  });
  it('the mobile product keys, tiers and periods are the plan file ones', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const plan = require('../../../../../../config/store-offer-plan.v1.json') as { subscriptionProducts: { productKey: string; tier: string; billingPeriod: string }[] };
    expect([...PRODUCT_KEYS].sort()).toEqual(plan.subscriptionProducts.map((p) => p.productKey).sort());
    for (const product of plan.subscriptionProducts) {
      const info = PRODUCT_INFO[product.productKey as keyof typeof PRODUCT_INFO];
      expect(info.tier).toBe(product.tier === 'Pro' ? 'pro' : 'pro_plus');
      expect(info.period).toBe(product.billingPeriod === 'P1M' ? 'month' : 'year');
    }
  });
  it('both paid tiers, monthly or annual, in any paid state that keeps access, request zero ads', () => {
    for (const tier of ['pro', 'pro_plus'] as const) {
      for (const state of ['active', 'canceled', 'grace'] as const) {
        expect(mayRequestAds(paid({ tier, state }))).toBe(false);
      }
    }
  });
  it('only a verified Free account may be shown ads; an unknown entitlement requests none', () => {
    expect(mayRequestAds(base)).toBe(true);
    expect(mayRequestAds({ ...base, state: 'expired' })).toBe(true);
    expect(mayRequestAds({ ...base, state: 'refunded' })).toBe(true);
    expect(mayRequestAds(null)).toBe(false);
    expect(mayRequestAds(undefined)).toBe(false);
    // A server that says paid but sends no ad_free capability is still not Free.
    expect(mayRequestAds(paid({ entitlements: [] }))).toBe(false);
  });
  it('labels the plan with its billing period when the server reports one', () => {
    expect(planLabel({ tier: 'pro_plus', billing_period: 'annual' })).toBe('Pro Plus (yearly)');
    expect(planLabel({ tier: 'pro', billing_period: 'monthly' })).toBe('Pro (monthly)');
    expect(planLabel({ tier: 'pro_plus', billing_period: null })).toBe('Pro Plus');
    expect(planLabel({ tier: 'pro' })).toBe('Pro');
  });
  it('reads billing_period from the server and ignores a value outside the contract', () => {
    const wire = { ...base, tier: 'pro_plus', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', billing_period: 'annual' };
    expect(parseEntitlement(wire)?.billing_period).toBe('annual');
    expect(parseEntitlement({ ...wire, billing_period: 'weekly' })?.billing_period).toBeUndefined();
    expect(parseEntitlement({ ...wire, billing_period: undefined })?.billing_period).toBeUndefined();
    expect(parseEntitlement({ ...wire, billing_period: null })?.billing_period).toBeNull();
  });
  it('builds both tiers with both periods from store products and never from reference prices', () => {
    const plans = buildPlans([
      product('pro_monthly', '€13,99', 13_990_000), product('pro_annual', '€129,99', 129_990_000),
      product('pro_plus_monthly', '€27,99', 27_990_000), product('pro_plus_annual', '€259,99', 259_990_000),
    ], '500 AI requests a month'); // Pro Plus is shown only when its limits are known (DC-057 follow-up)
    expect(plans.map((plan) => [plan.tier, plan.month?.priceText, plan.year?.priceText])).toEqual([
      ['pro', '€13,99', '€129,99'], ['pro_plus', '€27,99', '€259,99'],
    ]);
  });
});

describe('subscription rules (DC-057)', () => {
  it('a Free account may buy; a subscriber, a billing issue and a pending purchase may not buy again', () => {
    expect(canBuy(base)).toBe(true);
    expect(canBuy(paid({}))).toBe(false);
    expect(canBuy(paid({ state: 'canceled' }))).toBe(false); // paid until the end date
    expect(canBuy(paid({ state: 'grace' }))).toBe(false);
    expect(canBuy({ ...base, state: 'pending' })).toBe(false);
    expect(canBuy({ ...base, state: 'expired' })).toBe(true); // ended: may subscribe again
    expect(canBuy({ ...base, state: 'refunded' })).toBe(true);
  });

  it('names the state for the screen', () => {
    expect(screenKind(base)).toBe('free');
    expect(screenKind(paid({}))).toBe('subscribed');
    expect(screenKind(paid({ state: 'grace' }))).toBe('billing_issue');
    expect(screenKind({ ...base, state: 'pending' })).toBe('pending');
    expect(screenKind({ ...base, state: 'expired' })).toBe('ended');
  });

  it('shows the price text from the store and never a reference price', () => {
    const plans = buildPlans([product('pro_monthly', '€13,99', 13_990_000), product('pro_annual', '€129,99', 129_990_000)]);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.month!.priceText).toBe('€13,99');
    expect(JSON.stringify(plans)).not.toMatch(/14\.99|139\.99|29\.99|279\.99/);
    expect(buildPlans([])).toEqual([]); // no store answer: no plan card, no invented price
  });

  it('states a yearly saving only for two prices in the same currency, and only when it is real', () => {
    expect(yearlySaving(product('pro_monthly', 'm', 10_000_000), product('pro_annual', 'y', 100_000_000))).toBe(17);
    expect(yearlySaving(product('pro_monthly', 'm', 10_000_000), product('pro_annual', 'y', 100_000_000, 'USD'))).toBeNull();
    expect(yearlySaving(product('pro_monthly', 'm', 10_000_000), product('pro_annual', 'y', 125_000_000))).toBeNull(); // dearer than 12 months
    expect(yearlySaving(product('pro_monthly', 'm', null), product('pro_annual', 'y', 100_000_000))).toBeNull();
    expect(yearlySaving(null, product('pro_annual', 'y', 100_000_000))).toBeNull();
  });

  it('renewal terms say it renews, how to cancel and where', () => {
    expect(renewalTerms('month', 'apple')).toMatch(/Renews automatically every month until you cancel/);
    expect(renewalTerms('year', 'google')).toMatch(/Google Play subscriptions/);
    expect(renewalTerms('year', 'apple')).toMatch(/24 hours/);
  });

  it('tells a person whose subscription is in the other store where to manage it', () => {
    expect(otherStoreNotice(paid({ store: 'apple' }), 'google')).toMatch(/App Store/);
    expect(otherStoreNotice(paid({ store: 'apple' }), 'apple')).toBeNull();
    expect(otherStoreNotice(base, 'google')).toBeNull();
    expect(deviceStore('ios')).toBe('apple');
    expect(deviceStore('android')).toBe('google');
    expect(deviceStore('web')).toBeNull();
  });

  it('reads product ids from configuration and ignores anything else', () => {
    expect(parseProductIds('pro_monthly=planpal.pro.monthly, pro_annual=planpal.pro.annual,bogus=x,pro_plus_monthly=bad id')).toEqual({
      pro_monthly: 'planpal.pro.monthly', pro_annual: 'planpal.pro.annual',
    });
    expect(parseProductIds(undefined)).toEqual({});
  });

  it('accepts only a well-formed server answer', () => {
    expect(parseEntitlement(base)).toEqual(base);
    expect(parseEntitlement({ ...base, tier: 'gold' })).toBeNull();
    expect(parseEntitlement({ ...base, entitlements: ['root'] })).toBeNull();
    expect(parseEntitlement({ ...base, state: 'weird' })).toBeNull();
    expect(parseEntitlement(null)).toBeNull();
  });

  it('offers Pro Plus only with a stated difference, and only offered products can be bought', () => {
    const all = [product('pro_monthly', '€13,99', 13_990_000), product('pro_plus_monthly', '€27,99', 27_990_000)];
    const proOnly = buildPlans(all, null);
    expect(proOnly.map((plan) => plan.tier)).toEqual(['pro']);
    expect(offeredKey(proOnly, 'pro_plus_monthly')).toBe(false);
    expect(offeredKey(proOnly, 'pro_monthly')).toBe(true);
    const both = buildPlans(all, '500 AI requests a month');
    expect(both.map((plan) => [plan.tier, plan.difference])).toEqual([['pro', null], ['pro_plus', 'Everything in Pro, with higher limits: 500 AI requests a month']]);
    expect(offeredKey(both, 'pro_plus_monthly')).toBe(true);
    expect(offeredKey(both, 'pro_plus_annual')).toBe(false); // the store did not return it
  });

  it('accepts one short limits sentence and nothing else', () => {
    expect(parseTierNote('  500 AI requests\n and 120 voice minutes a month ')).toBe('500 AI requests and 120 voice minutes a month');
    expect(parseTierNote('')).toBeNull();
    expect(parseTierNote(undefined)).toBeNull();
    expect(parseTierNote('x'.repeat(161))).toBeNull();
  });
});
