import { Slot } from 'expo-router';
import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import AvailabilityScreen from '../../app/availability';
import { ApiError } from '../features/identity/session';

const mockApi = {
  getTimezone: jest.fn(),
  listAvailability: jest.fn(),
  createAvailability: jest.fn(),
  deleteAvailability: jest.fn(),
};
jest.mock('../features/api/useApi', () => ({ useApi: () => mockApi }));

const metrics = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 47, left: 0, right: 0, bottom: 34 } };

function Shell() {
  return (
    <SafeAreaProvider initialMetrics={metrics}>
      <Slot />
    </SafeAreaProvider>
  );
}

const renderScreen = () => renderRouter({ _layout: Shell, index: AvailabilityScreen });

// Always in the future, so the window is not "over" whenever the test runs.
const FUTURE = '2099-01-05';
const existing = { id: 'w1', owner_id: 'o', version: 3, start_at: '2099-01-05T09:00:00.000Z', end_at: '2099-01-05T17:00:00.000Z' };

async function fill(label: string, value: string) {
  await fireEvent.changeText(screen.getByLabelText(label), value);
}

beforeEach(() => {
  Object.values(mockApi).forEach((fn) => fn.mockReset());
  mockApi.getTimezone.mockResolvedValue('UTC');
  mockApi.listAvailability.mockResolvedValue([]);
});

describe('availability screen', () => {
  it('says so when there is no availability and shows the zone', async () => {
    await renderScreen();
    expect(await screen.findByText('No availability in the next 15 days.')).toBeTruthy();
    expect(screen.getByText('Time zone: UTC (UTC+00:00)')).toBeTruthy();
    expect(mockApi.listAvailability).toHaveBeenCalledWith(expect.objectContaining({ from: expect.stringMatching(/Z$/), to: expect.stringMatching(/Z$/) }));
  });

  it('adds a window in the profile zone and reloads', async () => {
    mockApi.createAvailability.mockResolvedValue(existing);
    await renderScreen();
    await screen.findByText('No availability in the next 15 days.');
    await fill('Date (YYYY-MM-DD)', FUTURE);
    await fireEvent.press(screen.getByRole('button', { name: 'Add availability' }));
    await waitFor(() => expect(mockApi.createAvailability).toHaveBeenCalledWith({ start_at: '2099-01-05T09:00:00.000Z', end_at: '2099-01-05T17:00:00.000Z' }));
    expect(await screen.findByText('Availability added.')).toBeTruthy();
    await waitFor(() => expect(mockApi.listAvailability).toHaveBeenCalledTimes(2));
  });

  it('does not call the API for an end before the start', async () => {
    await renderScreen();
    await screen.findByText('No availability in the next 15 days.');
    await fill('Date (YYYY-MM-DD)', FUTURE);
    await fill('End time (HH:MM)', '08:00');
    await fireEvent.press(screen.getByRole('button', { name: 'Add availability' }));
    expect(await screen.findByText('The end time must be after the start time.')).toBeTruthy();
    expect(mockApi.createAvailability).not.toHaveBeenCalled();
  });

  it('does not call the API for a window in the past', async () => {
    await renderScreen();
    await screen.findByText('No availability in the next 15 days.');
    await fill('Date (YYYY-MM-DD)', '2020-01-01');
    await fireEvent.press(screen.getByRole('button', { name: 'Add availability' }));
    expect(await screen.findByText(/already over/)).toBeTruthy();
    expect(mockApi.createAvailability).not.toHaveBeenCalled();
  });

  it('shows the server validation message', async () => {
    mockApi.createAvailability.mockRejectedValue(new ApiError('bad', 422, 'VALIDATION_ERROR', 'end_at must be after start_at'));
    await renderScreen();
    await screen.findByText('No availability in the next 15 days.');
    await fill('Date (YYYY-MM-DD)', FUTURE);
    await fireEvent.press(screen.getByRole('button', { name: 'Add availability' }));
    expect(await screen.findByText('end_at must be after start_at')).toBeTruthy();
  });

  it('asks before removing, then removes with the window version', async () => {
    mockApi.listAvailability.mockResolvedValue([existing]);
    mockApi.deleteAvailability.mockResolvedValue(undefined);
    await renderScreen();
    await fireEvent.press(await screen.findByRole('button', { name: /^Remove / }));
    expect(mockApi.deleteAvailability).not.toHaveBeenCalled();
    await fireEvent.press(await screen.findByRole('button', { name: /^Yes, remove / }));
    await waitFor(() => expect(mockApi.deleteAvailability).toHaveBeenCalledWith('w1', 3));
    expect(await screen.findByText('Availability removed.')).toBeTruthy();
  });

  it('keeping the window cancels the removal', async () => {
    mockApi.listAvailability.mockResolvedValue([existing]);
    await renderScreen();
    await fireEvent.press(await screen.findByRole('button', { name: /^Remove / }));
    await fireEvent.press(screen.getByRole('button', { name: 'Keep it' }));
    expect(mockApi.deleteAvailability).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: /^Remove / })).toBeTruthy();
  });

  it('adds weekdays one call each and reports a partial failure', async () => {
    mockApi.createAvailability
      .mockResolvedValueOnce(existing)
      .mockRejectedValueOnce(new ApiError('conflict', 409, 'TIME_CONFLICT', null))
      .mockResolvedValue(existing);
    await renderScreen();
    await screen.findByText('No availability in the next 15 days.');
    await fireEvent.press(screen.getByRole('button', { name: /^Add weekdays 09:00-17:00/ }));
    await waitFor(() => expect(screen.getByText(/^Added \d of \d windows\.$/)).toBeTruthy());
    const calls = mockApi.createAvailability.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(5);
    if (calls > 1) expect(screen.getByText(/1 could not be added/)).toBeTruthy();
  });
});
