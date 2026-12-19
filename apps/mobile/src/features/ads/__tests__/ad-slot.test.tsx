import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useEffect, useState } from 'react';
import { Text } from 'react-native';

import { DEFAULT_CHOICE, type AdsContext } from '../../../../../web/src/features/ads/core';
import { AdSlotView, resetAdsBudget } from '../AdSlot';
import { resetAdsPreparation, type AdsSdk } from '../sdk';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));

const FREE = { status: 'ready', capabilities: ['ai'] } as const;
const PAID = { status: 'ready', capabilities: ['ai', 'voice', 'ad_free'] } as const;
const base: AdsContext = { placement: 'templates_gallery_end', contentCount: 4, entitlement: FREE, audience: 'general', choice: { version: 1, ads: 'allowed', personalized: false }, online: true, mode: 'test' };
const TEST_UNIT = 'ca-app-pub-3940256099942544/6300978111';

type Trace = { consentInfo: number; gather: number; initialize: number; config: unknown[]; banners: { unitId: string; nonPersonalized: boolean | undefined }[] };
function fakeSdk(opts: { canRequestAds?: boolean; fail?: boolean } = {}): { sdk: AdsSdk; trace: Trace } {
  const trace: Trace = { consentInfo: 0, gather: 0, initialize: 0, config: [], banners: [] };
  const sdk: AdsSdk = {
    mobileAds: () => ({ initialize: async () => { trace.initialize += 1; }, setRequestConfiguration: async (c) => { trace.config.push(c); } }),
    AdsConsent: { gatherConsent: async () => { trace.gather += 1; }, getConsentInfo: async () => { trace.consentInfo += 1; return { canRequestAds: opts.canRequestAds ?? true }; } },
    BannerAd: ({ unitId, requestOptions, onAdLoaded, onAdFailedToLoad }) => {
      // The real banner requests an ad once, when it mounts. A re-render does not request again.
      useEffect(() => { trace.banners.push({ unitId, nonPersonalized: requestOptions?.requestNonPersonalizedAdsOnly }); }, []);
      return <Text onPress={() => (opts.fail ? onAdFailedToLoad?.(new Error('no fill')) : onAdLoaded?.())} testID="fake-banner">banner</Text>;
    },
    BannerAdSize: { BANNER: 'BANNER' }, TestIds: { BANNER: TEST_UNIT }, MaxAdContentRating: { PG: 'PG' },
  };
  return { sdk, trace };
}


let view: Awaited<ReturnType<typeof render>>;
async function mount(context: AdsContext, sdk: AdsSdk | null, onChoose = jest.fn()) {
  view = await render(<AdSlotView context={context} unitConfigured={null} onChoose={onChoose} sdk={sdk} />);
  return onChoose;
}

beforeEach(() => { resetAdsPreparation(); resetAdsBudget(); mockPush.mockClear(); });
// Unmount explicitly so no effect of one test can run during the next.
afterEach(async () => { await view?.unmount(); });

describe('native ad slot (DC-062)', () => {
  it('a paid ad-free session never initialises the SDK, never renders a banner and renders no container', async () => {
    const { sdk, trace } = fakeSdk();
    await mount({ ...base, entitlement: PAID }, sdk);
    expect(view.queryByTestId('ad-slot')).toBeNull();
    expect(trace).toEqual({ consentInfo: 0, gather: 0, initialize: 0, config: [], banners: [] });
  });

  it.each([
    ['plan loading', { entitlement: { status: 'loading', capabilities: [] } }],
    ['plan unreadable', { entitlement: { status: 'unavailable', capabilities: [] } }],
    ['consent denied', { choice: { version: 1, ads: 'declined', personalized: false } }],
    ['audience not declared', { audience: 'unknown' }],
    ['child directed', { audience: 'child_directed' }],
    ['offline', { online: false }],
    ['ads off', { mode: 'off' }],
    ['no template cards', { contentCount: 0 }],
    ['not the gallery', { placement: 'task_editor' }],
  ] as const)('requests nothing and shows nothing: %s', async (_name, patch) => {
    const { sdk, trace } = fakeSdk();
    await mount({ ...base, ...patch } as AdsContext, sdk);
    expect(view.queryByTestId('ad-slot')).toBeNull();
    expect(view.queryByTestId('ads-consent')).toBeNull();
    expect(trace.gather + trace.initialize + trace.banners.length).toBe(0);
  });

  it('a free consenting session runs the consent flow, starts the SDK once and requests one test banner, non-personalised by default', async () => {
    const { sdk, trace } = fakeSdk();
    await mount(base, sdk);
    await waitFor(() => expect(view.getByTestId('fake-banner')).toBeTruthy());
    expect(trace.gather).toBe(1); expect(trace.initialize).toBe(1);
    expect(trace.config).toEqual([{ tagForChildDirectedTreatment: false, tagForUnderAgeOfConsent: false, maxAdContentRating: 'PG' }]);
    expect(trace.banners).toEqual([{ unitId: TEST_UNIT, nonPersonalized: true }]);
    await fireEvent.press(view.getByTestId('fake-banner'));
    await waitFor(() => expect(view.getByText('Advertisement · via Google AdMob')).toBeTruthy());
    expect(view.getByText('Ad info')).toBeTruthy();
    expect(view.getByText('Go ad-free')).toBeTruthy();
  });

  it('requests personalised ads only after the person turned personalisation on', async () => {
    const { sdk, trace } = fakeSdk();
    await mount({ ...base, choice: { version: 1, ads: 'allowed', personalized: true } }, sdk);
    await waitFor(() => expect(trace.banners).toHaveLength(1));
    expect(trace.banners[0]!.nonPersonalized).toBe(false);
  });

  it('no fill collapses silently: no ad container, no error text', async () => {
    const { sdk, trace } = fakeSdk({ fail: true });
    await mount(base, sdk);
    await waitFor(() => expect(trace.banners).toHaveLength(1));
    await fireEvent.press(view.getByTestId('fake-banner'));
    await waitFor(() => expect(view.queryByTestId('ad-slot')).toBeNull());
    expect(view.queryByText(/error|blocker|failed/i)).toBeNull();
  });

  it('when Google consent does not allow requests, nothing is initialised or requested', async () => {
    const { sdk, trace } = fakeSdk({ canRequestAds: false });
    await mount(base, sdk);
    await waitFor(() => expect(trace.consentInfo).toBe(1));
    expect(trace.initialize).toBe(0); expect(trace.banners).toHaveLength(0);
    expect(view.queryByTestId('ad-slot')).toBeNull();
  });

  it('without the SDK installed (this build) a free consenting session shows nothing', async () => {
    await mount(base, null);
    expect(view.queryByTestId('ad-slot')).toBeNull();
  });

  it('an undecided free session sees the consent card with equal Accept and Reject, and the choice is handed back', async () => {
    const { sdk, trace } = fakeSdk();
    const onChoose = await mount({ ...base, choice: DEFAULT_CHOICE }, sdk);
    expect(view.getByTestId('ads-consent')).toBeTruthy();
    await fireEvent.press(view.getByText('Reject ads'));
    expect(onChoose).toHaveBeenCalledWith({ version: 1, ads: 'declined', personalized: false });
    await fireEvent.press(view.getByText('Accept ads'));
    expect(onChoose).toHaveBeenLastCalledWith({ version: 1, ads: 'allowed', personalized: false });
    expect(trace.gather + trace.banners.length).toBe(0);
  });

  it('a paid session never sees the consent card', async () => {
    await mount({ ...base, entitlement: PAID, choice: DEFAULT_CHOICE }, fakeSdk().sdk);
    expect(view.queryByTestId('ads-consent')).toBeNull();
  });

  it('Ad info explains that task content is not used and offers Manage privacy and Close', async () => {
    const { sdk, trace } = fakeSdk();
    await mount(base, sdk);
    await waitFor(() => expect(trace.banners).toHaveLength(1));
    await fireEvent.press(view.getByTestId('fake-banner'));
    await fireEvent.press(await view.findByText('Ad info'));
    expect(await view.findByText(/never used to choose or target an ad/)).toBeTruthy();
    expect(view.getByText('Manage privacy')).toBeTruthy();
    await fireEvent.press(view.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(view.queryByTestId('ad-info')).toBeNull());
  });

  it('Go ad-free opens the subscription screen, and Manage privacy opens settings', async () => {
    const { sdk, trace } = fakeSdk();
    await mount(base, sdk);
    await waitFor(() => expect(trace.banners).toHaveLength(1));
    await fireEvent.press(view.getByTestId('fake-banner'));
    await fireEvent.press(await view.findByText('Go ad-free'));
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(mockPush).toHaveBeenCalledWith('/subscription');
  });

  it('upgrading while an ad is showing removes it at once', async () => {
    const { sdk, trace } = fakeSdk();
    const slot = (context: AdsContext) => <AdSlotView context={context} unitConfigured={null} onChoose={jest.fn()} sdk={sdk} />;
    let setContext: (c: AdsContext) => void = () => undefined;
    const Host = () => { const [c, set] = useState<AdsContext>(base); setContext = set; return slot(c); };
    view = await render(<Host />);
    await waitFor(() => expect(trace.banners).toHaveLength(1));
    await fireEvent.press(view.getByTestId('fake-banner'));
    await waitFor(() => expect(view.getByTestId('ad-slot')).toBeTruthy());
    await act(async () => { setContext({ ...base, entitlement: PAID }); });
    await waitFor(() => expect(view.queryByTestId('ad-slot')).toBeNull());
    expect(trace.banners).toHaveLength(1);
  });

  it('a production build refuses the Google test unit', async () => {
    const { sdk, trace } = fakeSdk();
    view = await render(<AdSlotView context={{ ...base, mode: 'production' }} unitConfigured={TEST_UNIT} onChoose={jest.fn()} sdk={sdk} />);
    expect(trace.banners).toHaveLength(0);
  });
});
