import { fireEvent, render } from '@testing-library/react-native';

import { DEFAULT_CHOICE } from '../../../../../web/src/features/ads/core';
import { AdsSettingsSection } from '../AdsSettingsSection';

const mockState: { entitlement: { status: string; capabilities: string[] }; choice: unknown; save: jest.Mock } = { entitlement: { status: 'ready', capabilities: ['ai'] }, choice: DEFAULT_CHOICE, save: jest.fn(async () => true) };
jest.mock('../useAds', () => ({ useEntitlementInput: () => mockState.entitlement, useAdsChoice: () => ({ choice: mockState.choice, save: mockState.save }) }));
const mockConfig = { mode: 'test', audience: 'general', unitId: null };
jest.mock('../config', () => ({ readNativeAdsConfig: () => mockConfig }));

beforeEach(() => {
  Object.assign(mockConfig, { mode: 'test', audience: 'general' }); mockState.entitlement = { status: 'ready', capabilities: ['ai'] }; mockState.choice = DEFAULT_CHOICE; mockState.save = jest.fn(async () => true); });

describe('ads settings section (PRV-02, PRV-04)', () => {
  it('renders nothing and looks up nothing in a build with ads off or the audience undeclared', async () => {
    const lookups = jest.fn();
    mockState.entitlement = new Proxy({ status: 'ready', capabilities: ['ai'] }, { get: (target, key) => { lookups(); return Reflect.get(target, key); } });
    for (const patch of [{ mode: 'off' }, { audience: 'unknown' }, { audience: 'child_directed' }]) {
      Object.assign(mockConfig, { mode: 'test', audience: 'general' }, patch);
      const view = await render(<AdsSettingsSection />);
      expect(view.toJSON()).toBeNull();
      await view.unmount();
    }
    expect(lookups).not.toHaveBeenCalled();
  });
  it('defaults to ads off and personalisation off for a free account', async () => {
    const view = await render(<AdsSettingsSection />);
    expect(view.getByText('Ads: off. Turn on')).toBeTruthy();
    expect(view.getByText('Ads personalisation: off. Turn on')).toBeTruthy();
  });
  it('turning ads on saves an unpersonalised choice', async () => {
    const view = await render(<AdsSettingsSection />);
    await fireEvent.press(view.getByText('Ads: off. Turn on'));
    expect(mockState.save).toHaveBeenCalledWith({ version: 1, ads: 'allowed', personalized: false });
  });
  it('a paid account is told it is ad-free and sees no controls', async () => {
    mockState.entitlement = { status: 'ready', capabilities: ['ai', 'ad_free'] };
    const view = await render(<AdsSettingsSection />);
    expect(view.getByText(/ad-free/)).toBeTruthy();
    expect(view.queryByText(/Turn on/)).toBeNull();
  });
  it('while the plan is unknown no controls are offered', async () => {
    mockState.entitlement = { status: 'loading', capabilities: [] };
    const view = await render(<AdsSettingsSection />);
    expect(view.queryByText(/Turn on/)).toBeNull();
  });
  it('a failed save keeps the previous value and says so', async () => {
    mockState.save = jest.fn(async () => false);
    const view = await render(<AdsSettingsSection />);
    await fireEvent.press(view.getByText('Ads: off. Turn on'));
    expect(await view.findByText(/could not be saved/)).toBeTruthy();
    expect(view.getByText('Ads: off. Turn on')).toBeTruthy();
  });
});
