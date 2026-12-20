import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { FIXTURE_FREE, FIXTURE_PACKS, FIXTURE_PRO_YEARLY } from '../fixtures';
import { UsageScreen } from '../UsageScreen';

const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };
const renderInApp = (ui: ReactElement) => render(<SafeAreaProvider initialMetrics={metrics}>{ui}</SafeAreaProvider>);
const base = { packs: FIXTURE_PACKS, locale: 'en-GB' } as const;

describe('UsageScreen', () => {
  it('shows balances with accessible progress labels', async () => {
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" />);
    expect(screen.getByLabelText('AI requests: 120 AI requests of 300 AI requests used this period')).toBeOnTheScreen();
    expect(screen.getByText('Today: 10 of 40 used')).toBeOnTheScreen();
  });

  it('keeps a blocked draft when the person sends it', async () => {
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_FREE} device="google" />);
    await fireEvent.changeText(screen.getByLabelText('Your request'), 'keep this text');
    await fireEvent.press(screen.getByRole('button', { name: 'Send AI request' }));
    expect(screen.getByText(/Your text is kept/)).toBeOnTheScreen();
    expect(screen.getByLabelText('Your request').props.value).toBe('keep this text');
  });

  it('does not show the Buy button when the purchase route is not connected', async () => {
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" />);
    expect(screen.getByText('Credit packs are not available on this device.')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Buy selected pack' })).toBeNull();
  });

  it('shows only the packs of this device store, and no wallet switch', async () => {
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="google" buyPack={jest.fn()} />);
    expect(screen.getByRole('radio', { name: /10 min/ })).toBeOnTheScreen();
    expect(screen.queryByRole('radio', { name: /50 AI requests/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /wallet/i })).toBeNull();
  });

  it('does not buy until a pack is chosen and the person presses Buy', async () => {
    const buyPack = jest.fn().mockResolvedValue('succeeded');
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" buyPack={buyPack} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    expect(buyPack).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByRole('radio', { name: /50 AI requests/ }));
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    });
    await waitFor(() => expect(buyPack).toHaveBeenCalledTimes(1));
    expect(buyPack).toHaveBeenCalledWith('apple:planpal.topup.ai50');
  });

  it('leaves the balance unchanged when the purchase is cancelled', async () => {
    const buyPack = jest.fn().mockResolvedValue('cancelled');
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" buyPack={buyPack} />);
    await fireEvent.press(screen.getByRole('radio', { name: /50 AI requests/ }));
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    });
    await waitFor(() => expect(screen.getByText('Purchase cancelled. Nothing was charged.')).toBeOnTheScreen());
    expect(screen.getByText('Purchased credits: 0 AI requests, 0 min')).toBeOnTheScreen();
  });

  it('lets a Free user buy a pack from their own store', async () => {
    const buyPack = jest.fn().mockResolvedValue('succeeded');
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_FREE} device="apple" buyPack={buyPack} />);
    await fireEvent.press(screen.getByRole('radio', { name: /50 AI requests/ }));
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    });
    await waitFor(() => expect(screen.getByText('Credits added to your wallet.')).toBeOnTheScreen());
    expect(screen.getByText('Purchased credits: 50 AI requests, 0 min')).toBeOnTheScreen();
  });

  it.each([
    ['pending', 'Your purchase is pending. Credits are added once the store confirms it.'],
    ['refunded', 'This purchase was refunded. No credits were added.'],
  ] as const)('adds nothing and explains a %s purchase', async (outcome, message) => {
    const buyPack = jest.fn().mockResolvedValue(outcome);
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" buyPack={buyPack} />);
    await fireEvent.press(screen.getByRole('radio', { name: /50 AI requests/ }));
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    });
    await waitFor(() => expect(screen.getByText(message)).toBeOnTheScreen());
    expect(screen.getByText('Purchased credits: 0 AI requests, 0 min')).toBeOnTheScreen();
  });

  it('shows a failure notice and adds nothing when the store call throws', async () => {
    const buyPack = jest.fn().mockRejectedValue(new Error('store offline'));
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_PRO_YEARLY} device="apple" buyPack={buyPack} />);
    await fireEvent.press(screen.getByRole('radio', { name: /50 AI requests/ }));
    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Buy selected pack' }));
    });
    await waitFor(() => expect(screen.getByText('The purchase did not go through. Nothing was charged.')).toBeOnTheScreen());
    expect(screen.getByText('Purchased credits: 0 AI requests, 0 min')).toBeOnTheScreen();
  });

  it('offers continue-without-AI on a blocked Free request and keeps the draft', async () => {
    await renderInApp(<UsageScreen {...base} snapshot={FIXTURE_FREE} device="google" />);
    await fireEvent.changeText(screen.getByLabelText('Your request'), 'write without AI');
    await fireEvent.press(screen.getByRole('button', { name: 'Send AI request' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Continue without AI' }));
    expect(screen.getByText('Keep writing without AI. Your text is kept.')).toBeOnTheScreen();
    expect(screen.getByLabelText('Your request').props.value).toBe('write without AI');
  });
});
