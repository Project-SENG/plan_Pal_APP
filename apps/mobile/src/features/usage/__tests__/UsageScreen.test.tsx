import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { UsageApi } from '../api';
import { COPY } from '../copy';
import { formatAmount, type Pack } from '../model';
import type { PurchaseProvider } from '../../subscription/purchases';
import { UsageScreen, type UsageScreenProps } from '../UsageScreen';

const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } };

const balance = (aiJobs: number, seconds: number) =>
  COPY.walletBalances(formatAmount('ai_job', aiJobs, 'en-US'), formatAmount('audio_second', seconds, 'en-US'));

const wallet = {
  balances: { ai_job: 3, audio_second: 120 },
  entries: [{ kind: 'grant' as const, unit: 'ai_job' as const, units: 5, at: '2025-01-02T00:00:00Z' }],
};
const granted = { ...wallet, balances: { ai_job: 13, audio_second: 120 } };
const pack: Pack = { id: 'apple.ai.10', platform: 'apple', unit: 'ai_job', amount: 10 };
const proof = { platform: 'apple', token: 'tok' };

function fakeApi(overrides: Partial<UsageApi> = {}): UsageApi {
  return {
    readWallet: jest.fn(async () => wallet),
    submitPurchase: jest.fn(async () => ({ outcome: 'granted', store_finish: 'on_device', wallet: granted })),
    ...overrides,
  } as unknown as UsageApi;
}

function fakeProvider(purchase: () => Promise<unknown>): PurchaseProvider & { finish: jest.Mock } {
  return { purchase: jest.fn(purchase), finish: jest.fn(async () => {}) } as unknown as PurchaseProvider & { finish: jest.Mock };
}

function renderScreen(props: Partial<UsageScreenProps>) {
  const defaults: UsageScreenProps = {
    api: fakeApi(),
    provider: null,
    device: 'apple',
    packs: [],
    locale: 'en-US',
    bindingToken: async () => 'binding',
  };
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <UsageScreen {...defaults} {...props} />
    </SafeAreaProvider>,
  );
}

async function buyTenRequests() {
  await act(async () => { await fireEvent.press(screen.getByRole('radio', { name: /10 AI requests/ })); });
  await act(async () => { await fireEvent.press(screen.getByRole('button', { name: COPY.buySelected })); });
}

it('shows the balance the server returned, not a built-in fixture', async () => {
  const api = fakeApi();
  await renderScreen({ api });
  expect(await screen.findByText(balance(3, 120))).toBeTruthy();
  expect(api.readWallet).toHaveBeenCalledTimes(1);
});

it('asks the person to sign in when there is no session', async () => {
  await renderScreen({ api: null });
  expect(screen.getByText(COPY.signInToSee)).toBeTruthy();
});

it('shows the error and a retry control when the wallet cannot load', async () => {
  const api = fakeApi({ readWallet: jest.fn(async () => { throw new Error('unreachable'); }) } as Partial<UsageApi>);
  await renderScreen({ api });
  expect(await screen.findByRole('button', { name: COPY.tryAgain })).toBeTruthy();
});

it('does not offer a purchase when no store provider is registered', async () => {
  await renderScreen({ packs: [pack], provider: null });
  expect(await screen.findByText(COPY.noProvider)).toBeTruthy();
  expect(screen.queryByRole('radio')).toBeNull();
});

it('shows the wallet the server returns after a granted purchase, and finishes on the device', async () => {
  const api = fakeApi();
  const provider = fakeProvider(async () => proof);
  await renderScreen({ api, provider, packs: [pack] });
  await screen.findByText(balance(3, 120));

  await buyTenRequests();

  expect(provider.purchase).toHaveBeenCalledWith('apple.ai.10', 'binding');
  expect(api.submitPurchase).toHaveBeenCalledWith(proof);
  expect(await screen.findByText(balance(13, 120))).toBeTruthy();
  expect(provider.finish).toHaveBeenCalledWith(proof);
});

it('does not send a cancelled purchase to the server and leaves the balance unchanged', async () => {
  const api = fakeApi();
  const provider = fakeProvider(async () => 'cancelled');
  await renderScreen({ api, provider, packs: [pack] });
  await screen.findByText(balance(3, 120));

  await buyTenRequests();

  expect(api.submitPurchase).not.toHaveBeenCalled();
  expect(screen.getByText(COPY.cancelled)).toBeTruthy();
  expect(screen.getByText(balance(3, 120))).toBeTruthy();
});

it('keeps the balance and shows the error when the server rejects the purchase', async () => {
  const api = fakeApi({ submitPurchase: jest.fn(async () => { throw new Error('verification unavailable'); }) } as Partial<UsageApi>);
  const provider = fakeProvider(async () => proof);
  await renderScreen({ api, provider, packs: [pack] });
  await screen.findByText(balance(3, 120));

  await buyTenRequests();

  expect(await screen.findByText('Something went wrong. Try again.')).toBeTruthy();
  expect(screen.getByText(balance(3, 120))).toBeTruthy();
  expect(screen.queryByText(balance(13, 120))).toBeNull();
});
