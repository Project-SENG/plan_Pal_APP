import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { BackHandler, Linking, Platform } from 'react-native';

import RootLayout from '../../app/_layout';
import TabsLayout from '../../app/(tabs)/_layout';
import TodayScreen from '../../app/(tabs)/index';
import MatrixScreen from '../../app/(tabs)/matrix';
import PlanScreen from '../../app/(tabs)/plan';
import TasksScreen from '../../app/(tabs)/tasks';
import SettingsScreen from '../../app/settings';
import SignInScreen from '../../app/sign-in';
import SubscriptionRoute from '../../app/subscription';
import WelcomeScreen from '../../app/welcome';
import type { NativeIdentity } from '../features/identity/identity';
import { createTestIdentity, OWNER_A, session } from '../features/identity/__tests__/fakes';
import type { StoreProduct } from '../features/subscription/model';
import { setChoiceStore } from '../features/subscription/planChoice';
import { registerPurchaseProvider, type PurchaseProvider, type PurchaseProof } from '../features/subscription/purchases';

let mockIdentity: NativeIdentity | null = null;
const PRO_PLUS_LIMITS = '500 AI requests and 120 voice minutes a month';
const mockStore: { products: string; proPlusLimits: string | null } = { products: 'pro_monthly=pro.m,pro_annual=pro.y,pro_plus_monthly=plus.m,pro_plus_annual=plus.y', proPlusLimits: PRO_PLUS_LIMITS };
jest.mock('../features/identity/runtime', () => ({ getIdentity: () => mockIdentity }));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    expoConfig: { version: '1.0.0', sdkVersion: '58', extra: { get store() { return mockStore; } } },
    nativeBuildVersion: '1',
  },
}));

const routes = {
  _layout: RootLayout, '(tabs)/_layout': TabsLayout, '(tabs)/index': TodayScreen, '(tabs)/tasks': TasksScreen,
  '(tabs)/matrix': MatrixScreen, '(tabs)/plan': PlanScreen, settings: SettingsScreen, 'sign-in': SignInScreen,
  subscription: SubscriptionRoute, welcome: WelcomeScreen,
};

const BINDING = '10000000-0000-4000-8000-0000000000b1';
const entitlement = (over: Record<string, unknown> = {}) => ({
  tier: 'free', entitlements: [], state: 'none', access_until: null, auto_renew: false, store: null,
  account_binding_token: BINDING, deletion_notice: null, checked_at: '2026-12-18T10:00:00Z', ...over,
});
const priced = (productKey: StoreProduct['productKey'], productId: string, priceText: string, priceMicros: number): StoreProduct =>
  ({ productKey, productId, priceText, priceMicros, currency: 'EUR', offerText: null });
const PRODUCTS = [
  priced('pro_monthly', 'pro.m', '€13,99', 13_990_000), priced('pro_annual', 'pro.y', '€129,99', 129_990_000),
  priced('pro_plus_monthly', 'plus.m', '€27,99', 27_990_000), priced('pro_plus_annual', 'plus.y', '€259,99', 259_990_000),
];

/** A server that answers like DC-056: the plan comes from the store proof only. */
function setup(initial: Record<string, unknown> = {}) {
  const test = createTestIdentity({ stored: session(OWNER_A) });
  mockIdentity = test.identity;
  const server = { ent: entitlement(initial), calls: [] as string[], bodies: [] as unknown[], verifyStatus: 200, verifyGrants: true };
  test.api.fetchImpl.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'https://x.invalid').pathname;
    if (path.startsWith('/api/v1/entitlements')) {
      server.calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (init?.body) server.bodies.push(JSON.parse(String(init.body)));
      if (path.endsWith('/verify') || path.endsWith('/restore')) {
        if (server.verifyStatus !== 200) return new Response(JSON.stringify({ error: { code: 'PROVIDER_UNAVAILABLE', message: 'x' } }), { status: server.verifyStatus });
        if (server.verifyGrants) server.ent = entitlement({ tier: 'pro', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', access_until: '2027-01-18T00:00:00Z', store: Platform.OS === 'ios' ? 'apple' : 'google', auto_renew: true });
      }
      return new Response(JSON.stringify(server.ent), { status: 200 });
    }
    if (path.includes('/consents')) return new Response(JSON.stringify({ owner_id: OWNER_A, version: 1, ai_sharing: false, document_version: 'x', granted_at: null, revoked_at: null }), { status: 200 });
    if (path.includes('/schedule')) return new Response(JSON.stringify({ items: [], schedule_version: 1 }), { status: 200 });
    if (path.includes('/tasks')) return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    return new Response('{}', { status: 200 });
  });
  return { ...test, server };
}

function provider(over: Partial<PurchaseProvider> = {}) {
  const platform = Platform.OS === 'ios' ? 'apple' : 'google';
  const proof: PurchaseProof = { platform, token: 'signed-proof' };
  const calls = { purchase: [] as Array<[string, string]>, finish: 0, restore: 0 };
  const value: PurchaseProvider = {
    platform,
    getProducts: async () => PRODUCTS,
    purchase: async (id, binding) => { calls.purchase.push([id, binding]); return proof; },
    restore: async () => { calls.restore += 1; return [proof]; },
    finish: async () => { calls.finish += 1; },
    ...over,
  };
  registerPurchaseProvider(value);
  return { value, calls };
}

/** A signed-in launch opens Today; the person goes to Settings, and from there to the plan screen. */
async function open(path: '/subscription' | '/settings') {
  await renderRouter(routes, { initialUrl: '/' });
  await screen.findByTestId('screen-today');
  await fireEvent.press(screen.getAllByLabelText('Settings')[0]!);
  await screen.findByTestId('screen-settings');
  if (path === '/subscription') await fireEvent.press(screen.getByRole('button', { name: 'Plan and subscription' }));
}

afterEach(() => { mockStore.proPlusLimits = PRO_PLUS_LIMITS; registerPurchaseProvider(null); setChoiceStore({ get: async () => 'seen', set: async () => undefined }); jest.restoreAllMocks(); });

describe(`subscription screens (${Platform.OS})`, () => {
  it('shows store-localized prices, benefits and renewal terms, and buys with the account binding token', async () => {
    const s = setup();
    const p = provider();
    await open('/subscription');
    expect(await screen.findByText('Monthly: €13,99')).toBeTruthy();
    expect(screen.getByText('Yearly: €129,99')).toBeTruthy();
    expect(screen.getAllByText(/Renews automatically every month until you cancel/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Speak a task instead of typing it/).length).toBe(2);
    expect(screen.getAllByText(/Paying yearly costs about 23% less/)).toHaveLength(2); // one per plan, from the two store prices
    expect(screen.queryByText(/14\.99|139\.99|29\.99|279\.99/)).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Choose Pro monthly' }));
    await screen.findByText('Thank you. Your plan is active on all your devices.');
    expect(p.calls.purchase).toEqual([['pro.m', BINDING]]);
    expect(p.calls.finish).toBe(1);
    expect(s.server.calls).toContain('POST /api/v1/entitlements/verify');
    // The proof is the only thing sent: no plan, tier or price comes from the app.
    expect(s.server.bodies).toEqual([{ platform: Platform.OS === 'ios' ? 'apple' : 'google', token: 'signed-proof' }]);
    // A subscriber is not offered a second purchase.
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Choose / })).toBeNull());
    expect(screen.getByText(/You have Pro, renewing on/)).toBeTruthy();
  });

  it('DC-066: offers Pro Plus monthly and yearly at the store prices, and a Pro Plus yearly purchase sends only its product and the proof', async () => {
    const s = setup();
    const p = provider();
    await open('/subscription');
    expect(await screen.findByText('Monthly: €27,99')).toBeTruthy(); // Pro Plus monthly, from the store, in the person's currency
    expect(screen.getByText('Yearly: €259,99')).toBeTruthy();
    for (const name of ['Choose Pro monthly', 'Choose Pro yearly', 'Choose Pro Plus monthly', 'Choose Pro Plus yearly']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.queryByText(/14\.99|139\.99|29\.99|279\.99/)).toBeNull(); // the USD reference prices are never shown
    await fireEvent.press(screen.getByRole('button', { name: 'Choose Pro Plus yearly' }));
    await screen.findByText('Thank you. Your plan is active on all your devices.');
    expect(p.calls.purchase).toEqual([['plus.y', BINDING]]);
    expect(s.server.bodies).toEqual([{ platform: Platform.OS === 'ios' ? 'apple' : 'google', token: 'signed-proof' }]); // no tier, no price
  });

  it('DC-066: shows a Pro Plus yearly subscriber their plan with the billing period and offers no second purchase', async () => {
    setup({ tier: 'pro_plus', billing_period: 'annual', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', access_until: '2027-12-18T00:00:00Z', auto_renew: true, store: Platform.OS === 'ios' ? 'apple' : 'google' });
    provider();
    await open('/subscription');
    expect(await screen.findByText(/You have Pro Plus \(yearly\), renewing on/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Choose / })).toBeNull();
  });

  it('does not show buy buttons to an existing subscriber, and points a store mismatch to the right store', async () => {
    setup({ tier: 'pro', entitlements: ['ai', 'voice', 'ad_free'], state: 'active', access_until: '2027-01-18T00:00:00Z', auto_renew: true, store: Platform.OS === 'ios' ? 'google' : 'apple' });
    provider();
    await open('/subscription');
    expect(await screen.findByText(/You have Pro, renewing on/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Choose / })).toBeNull();
    expect(screen.getByText(/It works on all your devices/)).toBeTruthy();
  });

  it('opens the store subscription page to manage or cancel', async () => {
    setup({ tier: 'pro', entitlements: ['ai'], state: 'active', access_until: '2027-01-18T00:00:00Z', store: Platform.OS === 'ios' ? 'apple' : 'google' });
    provider();
    const openUrl = jest.spyOn(Linking, 'openURL') as unknown as jest.Mock;
    openUrl.mockResolvedValue(undefined);
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: /^Manage in / }));
    expect(openUrl).toHaveBeenCalledWith(Platform.OS === 'ios' ? 'https://apps.apple.com/account/subscriptions' : 'https://play.google.com/store/account/subscriptions');
  });

  it('restores purchases through the server and says so when nothing is found', async () => {
    const s = setup();
    provider();
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Restore purchases' }));
    await screen.findByText('Your plan is restored.');
    expect(s.server.calls).toContain('POST /api/v1/entitlements/restore');

    const empty = setup();
    provider({ restore: async () => [] });
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Restore purchases' }));
    await screen.findByText('No earlier purchase was found for this store account.');
    expect(empty.server.calls).not.toContain('POST /api/v1/entitlements/restore');
  });

  it('a cancelled purchase sheet changes nothing; a server outage keeps the person from being told they are paid', async () => {
    const s = setup();
    provider({ purchase: async () => 'cancelled' });
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Choose Pro monthly' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose Pro monthly' })).toBeTruthy());
    expect(s.server.calls).toEqual(['GET /api/v1/entitlements']);

    const down = setup();
    down.server.verifyStatus = 503;
    provider();
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Choose Pro monthly' }));
    await screen.findByText(/We cannot check your purchase right now/);
    expect(screen.queryByText(/Thank you/)).toBeNull();
  });

  it('without a purchase library the screen says so and Free is untouched', async () => {
    setup();
    registerPurchaseProvider(null);
    await open('/subscription');
    expect(await screen.findByText(/Paid plans are not available in this build yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Choose / })).toBeNull();
    expect(screen.getByText(/Your tasks, plans and schedule stay exactly as they are/)).toBeTruthy();
  });

  it('an ended subscription reads as Free with the data kept, and may subscribe again', async () => {
    setup({ tier: 'free', state: 'expired', store: Platform.OS === 'ios' ? 'apple' : 'google' });
    provider();
    await open('/subscription');
    expect(await screen.findByText('Your subscription has ended. You are on Free.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose Pro monthly' })).toBeTruthy();
  });

  it('onboarding offers Free first once, then never again', async () => {
    const saved = new Map<string, string>();
    setChoiceStore({ get: async (key) => saved.get(key) ?? null, set: async (key, value) => void saved.set(key, value) });
    setup();
    provider();
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByTestId('screen-welcome')).toBeTruthy();
    expect(screen.getAllByRole('button')[0]).toHaveTextContent?.('Continue with Free');
    expect(await screen.findByText(/Paid plans/)).toBeTruthy();
    expect(await screen.findByText(/€13,99 monthly/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Continue with Free' }));
    expect(await screen.findByTestId('screen-today')).toBeTruthy();
    expect([...saved.values()]).toEqual(['seen']);
    // The next launch goes straight to Today.
    setup();
    await renderRouter(routes, { initialUrl: '/' });
    expect(await screen.findByTestId('screen-today')).toBeTruthy();
    expect(screen.queryByTestId('screen-welcome')).toBeNull();
  });

  it('says what Pro Plus adds, and does not offer Pro Plus when its limits are not configured', async () => {
    setup();
    provider();
    await open('/subscription');
    expect(await screen.findByText(`Everything in Pro, with higher limits: ${PRO_PLUS_LIMITS}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose Pro Plus monthly' })).toBeTruthy();

    mockStore.proPlusLimits = null;
    setup();
    provider();
    await open('/subscription');
    expect(await screen.findByRole('button', { name: 'Choose Pro monthly' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Choose Pro Plus/ })).toBeNull();
    expect(screen.queryByText(/Pro Plus/)).toBeNull();
  });

  it('does not finish a purchase the server did not grant, so the store can still refund it', async () => {
    const s = setup();
    s.server.verifyGrants = false;
    const p = provider();
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Choose Pro monthly' }));
    await screen.findByText(/We could not verify this purchase/);
    expect(p.calls.finish).toBe(0);
    expect(screen.queryByText(/Thank you/)).toBeNull();
  });

  it('verifies and finishes a purchase the store completes later (a pending purchase approved)', async () => {
    const s = setup();
    let deliver: ((proof: PurchaseProof) => void) | null = null;
    const p = provider({ purchase: async () => 'pending', onPurchaseUpdate: (listener) => { deliver = listener; return () => { deliver = null; }; } });
    await open('/subscription');
    await fireEvent.press(await screen.findByRole('button', { name: 'Choose Pro monthly' }));
    await screen.findByText(/waiting for approval from the store/);
    expect(p.calls.finish).toBe(0);
    await waitFor(() => expect(deliver).not.toBeNull());
    deliver!({ platform: p.value.platform, token: 'approved-later' });
    await screen.findByText('Thank you. Your plan is active on all your devices.');
    expect(s.server.bodies).toContainEqual({ platform: p.value.platform, token: 'approved-later' });
    expect(p.calls.finish).toBe(1);
  });

  it('does not finish a purchase the store completes later when the server does not grant it', async () => {
    const s = setup();
    s.server.verifyGrants = false;
    let deliver: ((proof: PurchaseProof) => void) | null = null;
    const p = provider({ onPurchaseUpdate: (listener) => { deliver = listener; return () => { deliver = null; }; } });
    await open('/subscription');
    await screen.findByRole('button', { name: 'Choose Pro monthly' });
    await waitFor(() => expect(deliver).not.toBeNull());
    deliver!({ platform: p.value.platform, token: 'approved-later' });
    await screen.findByText(/We could not verify this purchase/);
    expect(s.server.bodies).toContainEqual({ platform: p.value.platform, token: 'approved-later' }); // it was sent to the server
    expect(p.calls.finish).toBe(0); // and not finished, so the store can still refund it
    expect(screen.queryByText(/Thank you/)).toBeNull();
  });

  it('Back on the plan choice means Continue with Free, and the choice is not shown again', async () => {
    const saved = new Map<string, string>();
    setChoiceStore({ get: async (key) => saved.get(key) ?? null, set: async (key, value) => void saved.set(key, value) });
    let back: (() => boolean | null | undefined) | null = null;
    // The handler takes no arguments here; the cast only satisfies the event-typed signature.
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, handler) => { back = handler as unknown as () => boolean; return { remove: () => { back = null; } }; });
    setup();
    provider();
    await renderRouter(routes, { initialUrl: '/' });
    await screen.findByTestId('screen-welcome');
    await waitFor(() => expect(back).not.toBeNull());
    expect(back!()).toBe(true);
    expect(await screen.findByTestId('screen-today')).toBeTruthy();
    expect([...saved.values()]).toEqual(['seen']);
  });

  it('settings has an entry to the plan screen', async () => {
    setup();
    provider();
    await open('/subscription');
    expect(await screen.findByTestId('screen-subscription')).toBeTruthy();
  });
});
