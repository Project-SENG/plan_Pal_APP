import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { Platform, Share } from 'react-native';

import RootLayout from '../../app/_layout';
import TabsLayout from '../../app/(tabs)/_layout';
import TodayScreen from '../../app/(tabs)/index';
import MatrixScreen from '../../app/(tabs)/matrix';
import PlanScreen from '../../app/(tabs)/plan';
import TasksScreen from '../../app/(tabs)/tasks';
import ReferralsRoute from '../../app/referrals';
import SettingsScreen from '../../app/settings';
import SignInScreen from '../../app/sign-in';
import SubscriptionRoute from '../../app/subscription';
import WelcomeScreen from '../../app/welcome';
import type { NativeIdentity } from '../features/identity/identity';
import { createTestIdentity, OWNER_A, session } from '../features/identity/__tests__/fakes';
import { setChoiceStore } from '../features/subscription/planChoice';
import { registerPurchaseProvider, type PurchaseProvider } from '../features/subscription/purchases';

let mockIdentity: NativeIdentity | null = null;
jest.mock('../features/identity/runtime', () => ({ getIdentity: () => mockIdentity }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { version: '1.0.0', sdkVersion: '58', extra: {} }, nativeBuildVersion: '1' } }));

const routes = {
  _layout: RootLayout, '(tabs)/_layout': TabsLayout, '(tabs)/index': TodayScreen, '(tabs)/tasks': TasksScreen,
  '(tabs)/matrix': MatrixScreen, '(tabs)/plan': PlanScreen, settings: SettingsScreen, 'sign-in': SignInScreen,
  subscription: SubscriptionRoute, welcome: WelcomeScreen, referrals: ReferralsRoute,
};
const STORE = Platform.OS === 'ios' ? 'apple' : 'google';
const STORE_NAME = Platform.OS === 'ios' ? 'the App Store' : 'Google Play';
const REDEMPTION = {
  id: '10000000-0000-4000-8000-0000000000r1'.replace('r', 'a'), state: 'reserved', platform: STORE, product_key: 'pro_monthly',
  earned_percent: 12, effective_percent: 12, regular_price_minor: 1499, offer_price_minor: 1319, currency: 'USD', duration: 'P1M',
  expires_at: new Date(Date.now() + 3_600_000).toISOString(), store_product_id: 'planpal.pro.monthly', offer_ref: 'offer-12',
};
const baseStatus = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  code: 'ABCDEFGH23', share_url: null, friends: { joined: 0, waiting: 0, qualified: 0, under_review: 0 }, rewards_redeemed: 0,
  discount_percent: 0, next_discount_percent: 10, qualification_days: 14, reward: 'none', campaign: 'unknown', redemption: null, used_code: false, ...over,
});

/** A server that answers like DC-061; it records every request so the test can check what the app sent. */
function setup(initial: Record<string, unknown> = {}, options: { referralsOff?: boolean; codeStatus?: number; codeMessage?: string } = {}) {
  const test = createTestIdentity({ stored: session(OWNER_A) });
  mockIdentity = test.identity;
  const server = { status: baseStatus(initial), requests: [] as Array<{ method: string; path: string; body: unknown }> };
  test.api.fetchImpl.mockImplementation(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, 'https://x.invalid');
    const path = parsed.pathname;
    if (path.startsWith('/api/v1/referrals')) {
      server.requests.push({ method: init?.method ?? 'GET', path: `${path}${parsed.search}`, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (options.referralsOff) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found.', requestId: 'r' } }), { status: 404 });
      if (path.endsWith('/code')) {
        if (options.codeStatus) return new Response(JSON.stringify({ error: { code: options.codeStatus === 404 ? 'NOT_FOUND' : 'VERSION_CONFLICT', message: options.codeMessage ?? 'x', requestId: 'r' } }), { status: options.codeStatus });
        server.status = { ...server.status, used_code: true };
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      if (path.endsWith('/redemptions')) {
        server.status = { ...server.status, reward: 'in_progress', redemption: REDEMPTION };
        return new Response(JSON.stringify({ outcome: 'reserved', redemption: REDEMPTION, authorization: null }), { status: 200 });
      }
      return new Response(JSON.stringify(server.status), { status: 200 });
    }
    if (path.startsWith('/api/v1/entitlements')) {
      return new Response(JSON.stringify({ tier: 'free', entitlements: [], state: 'none', access_until: null, auto_renew: false, store: null, account_binding_token: '10000000-0000-4000-8000-0000000000b1', deletion_notice: null, checked_at: '2026-12-18T10:00:00Z' }), { status: 200 });
    }
    if (path.includes('/consents')) return new Response(JSON.stringify({ owner_id: OWNER_A, version: 1, ai_sharing: false, document_version: 'x', granted_at: null, revoked_at: null }), { status: 200 });
    if (path.includes('/schedule')) return new Response(JSON.stringify({ items: [], schedule_version: 1 }), { status: 200 });
    if (path.includes('/tasks')) return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    return new Response('{}', { status: 200 });
  });
  return { ...test, server };
}

function provider(over: Partial<PurchaseProvider> = {}) {
  const value: PurchaseProvider = {
    platform: STORE, getProducts: async () => [], purchase: async () => 'cancelled', restore: async () => [], finish: async () => undefined,
    storefront: async () => 'US', purchaseWithOffer: async () => 'cancelled', ...over,
  };
  registerPurchaseProvider(value);
  return value;
}

async function openReferrals() {
  await renderRouter(routes, { initialUrl: '/' });
  await screen.findByTestId('screen-today');
  await fireEvent.press(screen.getAllByLabelText('Settings')[0]!);
  await screen.findByTestId('screen-settings');
  await fireEvent.press(screen.getByRole('button', { name: 'Invite friends' }));
  await screen.findByTestId('screen-referrals');
}

afterEach(() => { registerPurchaseProvider(null); setChoiceStore({ get: async () => 'seen', set: async () => undefined }); jest.restoreAllMocks(); });

describe(`referral screen (${Platform.OS})`, () => {
  it('shows the code and shares it through the share sheet, never the contacts list', async () => {
    setup({ share_url: 'https://planpal.example/r/ABCDEFGH23' });
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    await openReferrals();
    expect(await screen.findByText('ABCD EFGH 23')).toBeTruthy();
    expect(screen.getByText(/Plan Pal never reads your contacts/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Share invite' }));
    expect(share).toHaveBeenCalledWith({ message: expect.stringContaining('https://planpal.example/r/ABCDEFGH23') });
    expect(share.mock.calls[0]![0].message).toContain('ABCD EFGH 23');
  });

  it('shows the server counts exactly, and a free sign-up as no reward', async () => {
    setup({ friends: { joined: 3, waiting: 1, qualified: 2, under_review: 0 }, discount_percent: 12, next_discount_percent: 14, reward: 'available', campaign: 'blocked' });
    await openReferrals();
    expect(await screen.findByText('3 friends have signed up but not subscribed. A free sign-up does not earn a reward.')).toBeTruthy();
    expect(screen.getByText('1 friend has subscribed. Each one counts after 14 days if they keep their plan.')).toBeTruthy();
    expect(screen.getByText('2 friends have qualified.')).toBeTruthy();
    expect(screen.getByText('Your reward: 12% off one month of Pro or Pro Plus (monthly plans only).')).toBeTruthy();
    expect(screen.getByText('With one more qualified friend: 14% off one month.')).toBeTruthy();
    expect(screen.getByText('Rewards cannot be redeemed in your store yet. Your qualified friends still count.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Use reward/ })).toBeNull();
  });

  it('saves a typed code once and hides the field afterwards', async () => {
    const s = setup();
    await openReferrals();
    await fireEvent.changeText(await screen.findByLabelText('Invite code'), 'wxyz-2345 67');
    await fireEvent.press(screen.getByRole('button', { name: 'Save code' }));
    expect(await screen.findByText(/Invite code saved/)).toBeTruthy();
    expect(s.server.requests.find((r) => r.path.endsWith('/code'))?.body).toEqual({ code: 'WXYZ234567' });
    await waitFor(() => expect(screen.queryByLabelText('Invite code')).toBeNull());
  });

  it('checks the code format before sending, and shows the server refusal in plain words', async () => {
    const s = setup({}, { codeStatus: 404, codeMessage: 'This referral code is not valid.' });
    await openReferrals();
    await fireEvent.changeText(await screen.findByLabelText('Invite code'), 'abc');
    await fireEvent.press(screen.getByRole('button', { name: 'Save code' }));
    expect(await screen.findByText('An invite code has 10 letters and numbers.')).toBeTruthy();
    expect(s.server.requests.filter((r) => r.path.endsWith('/code'))).toHaveLength(0);
    await fireEvent.changeText(screen.getByLabelText('Invite code'), 'ZZZZZZZZZZ');
    await fireEvent.press(screen.getByRole('button', { name: 'Save code' }));
    expect(await screen.findByText('This referral code is not valid.')).toBeTruthy();
  });

  it('reserves a reward with the store country of the store account, then shows the stored store price and no automatic-renewal promise', async () => {
    const s = setup({ friends: { joined: 0, waiting: 0, qualified: 2, under_review: 0 }, discount_percent: 12, reward: 'available', campaign: 'open' });
    provider();
    await openReferrals();
    await waitFor(() => expect(s.server.requests.some((r) => r.path.includes(`platform=${STORE}&territory=US`))).toBe(true));
    await fireEvent.press(await screen.findByRole('button', { name: 'Use reward on Pro (monthly)' }));
    expect(await screen.findByText('Pro (monthly): $13.19 for one month instead of $14.99 (12% off).')).toBeTruthy();
    const body = s.server.requests.find((r) => r.path.endsWith('/redemptions'))?.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['idempotency_key', 'platform', 'product_key', 'territory']); // no price or percent from the app
    expect(body).toMatchObject({ platform: STORE, product_key: 'pro_monthly', territory: 'US' });
    expect(screen.getByText(/not applied to a renewal automatically/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`renews at the regular price, \\$14\\.99 a month, unless you cancel in ${STORE_NAME}`))).toBeTruthy();
    expect(screen.getByRole('button', { name: `Continue in ${STORE_NAME}` })).toBeTruthy();
  });

  it('without a store library it keeps the reward and says redeeming is not available yet', async () => {
    setup({ friends: { joined: 0, waiting: 0, qualified: 1, under_review: 0 }, discount_percent: 10, reward: 'available', campaign: 'unknown' });
    await openReferrals();
    expect(await screen.findByText('Redeeming rewards is not available in this version of the app yet. Your reward is kept.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Use reward/ })).toBeNull();
  });

  it('when the server has referrals switched off, the screen says so and everything else works', async () => {
    setup({}, { referralsOff: true });
    await openReferrals();
    expect(await screen.findByText('Invites are not available yet. Everything else works as usual.')).toBeTruthy();
  });
});
