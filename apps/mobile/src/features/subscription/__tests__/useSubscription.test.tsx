import { act, renderHook, waitFor } from '@testing-library/react-native';

import type { SubscriptionApi } from '../api';
import type { Entitlement, ProductKey, StoreProduct } from '../model';
import type { PurchaseProvider } from '../purchases';
import { useSubscription } from '../useSubscription';

const FREE: Entitlement = {
  tier: 'free', entitlements: [], state: 'none', access_until: null, auto_renew: false, store: null,
  account_binding_token: '10000000-0000-4000-8000-0000000000b1', deletion_notice: null, checked_at: '2026-12-18T10:00:00Z',
};
const product = (productKey: ProductKey, productId: string): StoreProduct =>
  ({ productKey, productId, priceText: '€1,00', priceMicros: 1_000_000, currency: 'EUR', offerText: null });
const PRODUCTS = [product('pro_monthly', 'pro.m'), product('pro_annual', 'pro.y'), product('pro_plus_monthly', 'plus.m'), product('pro_plus_annual', 'plus.y')];
const PRODUCT_IDS = { pro_monthly: 'pro.m', pro_annual: 'pro.y', pro_plus_monthly: 'plus.m', pro_plus_annual: 'plus.y' };

async function harness(proPlusLimits: string | null) {
  const purchases: string[] = [];
  const provider: PurchaseProvider = {
    platform: 'google',
    getProducts: async () => PRODUCTS,
    purchase: async (id) => { purchases.push(id); return 'cancelled'; },
    restore: async () => [],
    finish: async () => undefined,
  };
  const api = { read: async () => FREE, verify: async () => FREE, restore: async () => FREE } as unknown as SubscriptionApi;
  const hook = await renderHook(() => useSubscription({ api, provider, productIds: PRODUCT_IDS, device: 'google', proPlusLimits }));
  return { hook, purchases };
}

describe('useSubscription buy() (DC-057)', () => {
  it('never opens the store sheet for Pro Plus when Pro Plus is not offered, even though the store has the product', async () => {
    const { hook, purchases } = await harness(null);
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    expect(hook.result.current.plans.map((plan) => plan.tier)).toEqual(['pro']);
    await act(async () => { await hook.result.current.buy('pro_plus_monthly'); });
    expect(purchases).toEqual([]);
    expect(hook.result.current.message).toBe('Subscriptions are not available right now. Everything free still works.');
  });

  it('opens the store sheet for Pro Plus when it is offered (the control for the test above)', async () => {
    const { hook, purchases } = await harness('500 AI requests and 120 voice minutes a month');
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    await act(async () => { await hook.result.current.buy('pro_plus_monthly'); });
    expect(purchases).toEqual(['plus.m']);
  });
});
