import {
  buildPlans, canBuy, deviceStore, offeredKey, otherStoreNotice, parseEntitlement, parseProductIds, parseTierNote, renewalTerms, screenKind, yearlySaving,
  type Entitlement, type StoreProduct,
} from '../model';

const base: Entitlement = {
  tier: 'free', entitlements: [], state: 'none', access_until: null, auto_renew: false, store: null,
  account_binding_token: '10000000-0000-4000-8000-000000000001', deletion_notice: null, checked_at: '2026-12-18T10:00:00Z',
};
const paid = (over: Partial<Entitlement>): Entitlement => ({ ...base, tier: 'pro', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', access_until: '2027-01-18T00:00:00Z', store: 'apple', ...over });
const product = (productKey: StoreProduct['productKey'], priceText: string, priceMicros: number | null, currency: string | null = 'EUR'): StoreProduct =>
  ({ productKey, productId: `id.${productKey}`, priceText, priceMicros, currency, offerText: null });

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
