import { createApi } from '../client';
import { UnexpectedResponseError } from '../errors';

const window = { id: 'w1', owner_id: 'o1', version: 2, start_at: '2026-12-22T06:00:00.000Z', end_at: '2026-12-22T14:00:00.000Z' };

function recorder(answer: unknown) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const request = async (path: string, init?: RequestInit) => {
    calls.push(init === undefined ? { path } : { path, init });
    return answer;
  };
  return { calls, api: createApi(request) };
}

describe('availability API calls', () => {
  it('lists windows for a UTC range', async () => {
    const { calls, api } = recorder({ items: [window] });
    const items = await api.listAvailability({ from: '2026-12-21T00:00:00.000Z', to: '2027-01-05T00:00:00.000Z' });
    expect(items).toEqual([window]);
    expect(calls[0]?.init?.method).toBe('GET');
    const url = new URL(`https://x${calls[0]?.path}`);
    expect(url.pathname).toBe('/api/v1/availability');
    expect(url.searchParams.get('from')).toBe('2026-12-21T00:00:00.000Z');
    expect(url.searchParams.get('to')).toBe('2027-01-05T00:00:00.000Z');
  });

  it('rejects a list or window that does not match the contract', async () => {
    await expect(recorder({ ok: true }).api.listAvailability({ from: 'a', to: 'b' })).rejects.toBeInstanceOf(UnexpectedResponseError);
    await expect(recorder({ items: [{ id: 'w1' }] }).api.listAvailability({ from: 'a', to: 'b' })).rejects.toBeInstanceOf(UnexpectedResponseError);
    await expect(recorder({ id: 'w1' }).api.createAvailability({ start_at: 'a', end_at: 'b' })).rejects.toBeInstanceOf(UnexpectedResponseError);
  });

  it('creates a window with only the interval in the body (the contract takes no other field)', async () => {
    const { calls, api } = recorder(window);
    expect(await api.createAvailability({ start_at: window.start_at, end_at: window.end_at })).toEqual(window);
    expect(calls[0]?.path).toBe('/api/v1/availability');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ start_at: window.start_at, end_at: window.end_at });
  });

  it('deletes with the expected version in the query', async () => {
    const { calls, api } = recorder(undefined);
    await api.deleteAvailability('w 1', 2);
    expect(calls[0]?.path).toBe('/api/v1/availability/w%201?expected_version=2');
    expect(calls[0]?.init?.method).toBe('DELETE');
  });

  it('reads the profile time zone', async () => {
    expect(await recorder({ timezone: 'Europe/Istanbul', version: 1 }).api.getTimezone()).toBe('Europe/Istanbul');
    await expect(recorder({ version: 1 }).api.getTimezone()).rejects.toBeInstanceOf(UnexpectedResponseError);
  });
});
