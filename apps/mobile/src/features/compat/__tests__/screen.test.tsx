import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { Session } from '@supabase/supabase-js';
import type { ReactElement } from 'react';
import { AppState, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ApiError, AccountCache, AccountSession } from '../../identity/session';
import { describeError } from '../../api/errors';
import { CompatGate } from '../CompatGate';
import { nativeCompat } from '../native';
import { getCompatState, resetCompat, reportUpgradeRequired } from '../store';
import { UpdateRequiredScreen } from '../UpdateRequiredScreen';

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '0.1.0', extra: { compat: { storeUrlIos: 'https://store-link-not-set.invalid/plan-pal', storeUrlAndroid: 'https://play.example/plan-pal' } } }, nativeBuildVersion: '7' },
}));

const policy = (minimumIos: string, minimumAndroid = '0.1.0', client = 'unknown') => ({
  contract: { current: 1, minimum: 1 },
  platforms: {
    ios: { minimum_version: minimumIos, latest_version: minimumIos, update_url: 'https://apps.example/plan-pal' },
    android: { minimum_version: minimumAndroid, latest_version: minimumAndroid, update_url: 'https://play.example/plan-pal' },
  },
  flags: {},
  client: { status: client },
});
const reply = (body: unknown, status = 200) => jest.fn(async () => ({ ok: status < 300, status, json: async () => body }) as unknown as Response);
const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const renderInApp = (ui: ReactElement) => render(<SafeAreaProvider initialMetrics={metrics}>{ui}</SafeAreaProvider>);
const Child = () => <Text>app content</Text>;

afterEach(() => resetCompat());

describe('DC-051 update screen', () => {
  const detail = { minimumVersion: '0.2.0', updateUrl: 'https://apps.example/plan-pal', reason: 'below_minimum' };

  it('says what happened, which version is needed and that no data was lost', async () => {
    await renderInApp(<UpdateRequiredScreen detail={detail} currentVersion="0.1.0" configuredStoreUrl={null} />);
    expect(screen.getByText('Update Plan Pal to continue')).toBeTruthy();
    expect(screen.getByText(/This version of Plan Pal \(0\.1\.0\) is no longer supported/)).toBeTruthy();
    expect(screen.getByText(/Install version 0\.2\.0 or newer from/)).toBeTruthy();
    expect(screen.getByText(/Nothing was changed or deleted/)).toBeTruthy();
  });

  it('opens the store page from the server answer', async () => {
    const openUrl = jest.fn(async () => true);
    await renderInApp(<UpdateRequiredScreen detail={detail} currentVersion="0.1.0" configuredStoreUrl={null} openUrl={openUrl} />);
    await fireEvent.press(screen.getByRole('button', { name: /^Open (the App Store|Google Play)$/ }));
    expect(openUrl).toHaveBeenCalledWith('https://apps.example/plan-pal');
  });

  it('falls back to the link from the build configuration', async () => {
    const openUrl = jest.fn(async () => true);
    await renderInApp(<UpdateRequiredScreen detail={{ ...detail, updateUrl: null }} currentVersion="0.1.0" configuredStoreUrl="https://play.example/plan-pal" openUrl={openUrl} />);
    await fireEvent.press(screen.getByRole('button', { name: /^Open/ }));
    expect(openUrl).toHaveBeenCalledWith('https://play.example/plan-pal');
  });

  it('never opens the placeholder: the button is disabled and the screen says the link is not set', async () => {
    const openUrl = jest.fn(async () => true);
    await renderInApp(<UpdateRequiredScreen detail={{ ...detail, updateUrl: null }} currentVersion="0.1.0" configuredStoreUrl="https://store-link-not-set.invalid/plan-pal" openUrl={openUrl} />);
    const button = screen.getByRole('button', { name: /^Open/ });
    expect(button.props.accessibilityState?.disabled ?? button.props['aria-disabled']).toBeTruthy();
    await fireEvent.press(button);
    expect(openUrl).not.toHaveBeenCalled();
    expect(screen.getByText(/The store link is not set up in this build/)).toBeTruthy();
  });

  it('copes with an answer that has no version or link', async () => {
    await renderInApp(<UpdateRequiredScreen detail={{ minimumVersion: null, updateUrl: null, reason: null }} currentVersion={null} configuredStoreUrl={null} />);
    expect(screen.getByText(/Install the latest version from/)).toBeTruthy();
  });
});

describe('DC-051 launch gate', () => {
  it('shows the update screen and runs nothing below it when the policy says this build is too old', async () => {
    const fetchImpl = reply(policy('0.2.0', '0.2.0'));
    await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={fetchImpl}><Child /></CompatGate>);
    expect(await screen.findByText('Update Plan Pal to continue')).toBeTruthy();
    expect(screen.queryByText('app content')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('lets a supported build through', async () => {
    await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={reply(policy('0.1.0'))}><Child /></CompatGate>);
    expect(await screen.findByText('app content')).toBeTruthy();
    expect(screen.queryByText('Update Plan Pal to continue')).toBeNull();
  });

  it('never blocks the app when the network is down', async () => {
    await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={jest.fn(async () => { throw new TypeError('offline'); })}><Child /></CompatGate>);
    expect(await screen.findByText('app content')).toBeTruthy();
  });

  it('never blocks the app when the policy answer is an error', async () => {
    await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={reply({}, 500)}><Child /></CompatGate>);
    expect(await screen.findByText('app content')).toBeTruthy();
  });

  it('skips the check when the build has no API address', async () => {
    const fetchImpl = reply(policy('9.0.0', '9.0.0'));
    await renderInApp(<CompatGate apiUrl={null} fetchImpl={fetchImpl}><Child /></CompatGate>);
    expect(screen.getByText('app content')).toBeTruthy();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('swaps the app for the update screen when a later API call answers 426', async () => {
    await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={reply(policy('0.1.0'))}><Child /></CompatGate>);
    expect(await screen.findByText('app content')).toBeTruthy();
    await act(async () => { reportUpgradeRequired({ minimumVersion: '0.3.0', updateUrl: null, reason: 'below_minimum' }); });
    expect(await screen.findByText('Update Plan Pal to continue')).toBeTruthy();
    expect(screen.queryByText('app content')).toBeNull();
    expect(screen.getByText(/Install version 0\.3\.0 or newer/)).toBeTruthy();
  });

  describe('leaving the update screen in the same session', () => {
    const foreground = () => {
      const handlers: Array<(state: string) => void> = [];
      jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, handler: (state: string) => void) => {
        handlers.push(handler);
        return { remove: jest.fn() };
      }) as unknown as typeof AppState.addEventListener);
      return async () => { await act(async () => { for (const handler of handlers) handler('active'); }); };
    };
    afterEach(() => jest.restoreAllMocks());

    it('clears the screen when the next foreground check says this build is supported again', async () => {
      const returnToForeground = foreground();
      const answers = [policy('0.2.0', '0.2.0'), policy('0.1.0', '0.1.0')];
      const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => answers.shift() }) as unknown as Response);
      await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={fetchImpl}><Child /></CompatGate>);
      expect(await screen.findByText('Update Plan Pal to continue')).toBeTruthy();
      await returnToForeground();
      expect(await screen.findByText('app content')).toBeTruthy();
      expect(screen.queryByText('Update Plan Pal to continue')).toBeNull();
      expect(getCompatState()).toEqual({ status: 'ok' });
    });

    it('also clears a screen that a 426 answer showed', async () => {
      const returnToForeground = foreground();
      await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={reply(policy('0.1.0', '0.1.0'))}><Child /></CompatGate>);
      expect(await screen.findByText('app content')).toBeTruthy();
      await act(async () => { reportUpgradeRequired({ minimumVersion: '0.3.0', updateUrl: null, reason: 'below_minimum' }); });
      expect(await screen.findByText('Update Plan Pal to continue')).toBeTruthy();
      await returnToForeground();
      expect(await screen.findByText('app content')).toBeTruthy();
    });

    it('keeps the screen when the foreground check cannot reach the server or is still below the minimum', async () => {
      const returnToForeground = foreground();
      const answers: Array<() => Promise<Response>> = [
        async () => ({ ok: true, status: 200, json: async () => policy('0.2.0', '0.2.0') }) as unknown as Response,
        async () => { throw new TypeError('offline'); },
        async () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response,
        async () => ({ ok: true, status: 200, json: async () => policy('0.2.0', '0.2.0') }) as unknown as Response,
      ];
      const fetchImpl = jest.fn(async () => (answers.shift() as () => Promise<Response>)());
      await renderInApp(<CompatGate apiUrl="https://api.example" fetchImpl={fetchImpl}><Child /></CompatGate>);
      expect(await screen.findByText('Update Plan Pal to continue')).toBeTruthy();
      for (let round = 0; round < 3; round += 1) {
        await returnToForeground();
        expect(screen.getByText('Update Plan Pal to continue')).toBeTruthy();
        expect(screen.queryByText('app content')).toBeNull();
      }
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    });
  });
});

describe('DC-051 API session', () => {
  const session = { access_token: 'token-value', user: { id: 'user-1' } } as unknown as Session;
  const make = (fetchImpl: jest.Mock) => {
    const account = new AccountSession('https://api.example', new AccountCache(), () => undefined, () => undefined, fetchImpl, nativeCompat);
    account.accept(session);
    return account;
  };

  it('sends the build headers with every call', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as unknown as Response);
    await make(fetchImpl).request('/api/v1/tasks');
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    const headers = init.headers as Headers;
    expect(headers.get('X-Plan-Pal-Client')).toMatch(/^(ios|android)\/0\.1\.0\/7$/);
    expect(headers.get('X-Plan-Pal-Api-Contract')).toBe('1');
    expect(headers.get('Authorization')).toBe('Bearer token-value');
  });

  it('turns a 426 UPGRADE_REQUIRED answer into the update screen and a plain error', async () => {
    const body = { error: { code: 'UPGRADE_REQUIRED', message: 'This version of Plan Pal is no longer supported. Update the app to continue.', requestId: 'r', reason: 'blocked_build', platform: 'ios', minimum_version: '0.2.0', update_url: 'https://apps.example/plan-pal' } };
    const failure = await make(jest.fn(async () => ({ ok: false, status: 426, json: async () => body }) as unknown as Response)).request('/api/v1/tasks').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe('UPGRADE_REQUIRED');
    expect(describeError(failure)).toBe('This version of Plan Pal is no longer supported. Update the app to continue.');
    expect(getCompatState()).toEqual({ status: 'update_required', detail: { minimumVersion: '0.2.0', updateUrl: 'https://apps.example/plan-pal', reason: 'blocked_build' } });
  });

  it('does not show the update screen for other 4xx or 5xx answers', async () => {
    await make(jest.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: { code: 'PROVIDER_UNAVAILABLE' } }) }) as unknown as Response)).request('/api/v1/tasks').catch(() => undefined);
    await make(jest.fn(async () => ({ ok: false, status: 426, json: async () => ({ error: { code: 'SOMETHING_ELSE' } }) }) as unknown as Response)).request('/api/v1/tasks').catch(() => undefined);
    expect(getCompatState()).toEqual({ status: 'ok' });
  });
});
