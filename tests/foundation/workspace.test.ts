import { describe, expect, it } from 'vitest';
import { loadWorkspace, overdue, summarize, type Entry } from '../../apps/web/src/features/tasks/workspace';

function item(start?: string, end?: string, important = true): Entry {
  return {
    classification: { state: important ? 'classified' : 'manual_required', important },
    block: start ? { start_at: start, end_at: end } : null,
  } as Entry;
}

describe('Today', () => {
  it('clips overnight work to the local day, excludes adjacent blocks and keeps future work scheduled', () => {
    const first = item('2026-11-01T20:45Z', '2026-11-01T21:15Z');
    const last = item('2026-11-02T20:30Z', '2026-11-02T21:30Z');
    const waiting = item();
    const unclear = item(undefined, undefined, false);
    const result = summarize([last, waiting, first, unclear,
      item('2026-11-01T20:30Z', '2026-11-01T21:00Z'),
      item('2026-11-02T21:00Z', '2026-11-02T21:30Z')],
    'Europe/Istanbul', Date.parse('2026-11-01T21:01Z'));
    expect(result).toEqual({ date: '2026-11-02', minutes: 45, scheduled: [first, last],
      important: [waiting], clarification: [unclear] });
  });

  it.each([['2026-03-08', '04:00'], ['2026-11-01', '05:00']])('uses the next local midnight on %s', (day, midnight) => {
    const end = Date.parse(day + 'T' + midnight + 'Z') + 86400000;
    const block = item(new Date(end - 900000).toISOString(), new Date(end + 900000).toISOString());
    expect(summarize([block], 'America/New_York', Date.parse(day + 'T12:00Z')).minutes).toBe(15);
  });

  it('marks only open tasks strictly past their deadline', () => {
    const due_at = '2026-01-01T12:00Z';
    const now = Date.parse(due_at);
    expect(overdue({ due_at, status: 'completed' }, now + 1)).toBe(false);
    expect(overdue({ due_at, status: 'open' }, now)).toBe(false);
    expect(overdue({ due_at, status: 'open' }, now + 1)).toBe(true);
    expect(overdue({ due_at: null, status: 'open' }, now)).toBe(false);
  });

  it('deduplicates page overlaps and carries filters through the opaque cursor', async () => {
    const result = await loadWorkspace(async path => {
      const url = new URL(path, 'https://example.test');
      if (!url.search) return url.pathname.split('/').pop();
      expect(url.searchParams.get('q')).toBe('a b');
      return url.searchParams.get('cursor') === 'x+y'
        ? { items: [{ id: 'b' }, { id: 'c' }], nextCursor: null }
        : { items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'x+y' };
    }, 'q=a+b');
    expect(result).toEqual(['a', 'b', 'c']);
  });

  it('rejects cursor loops instead of showing incomplete totals', async () => {
    await expect(loadWorkspace(async () => ({ items: [], nextCursor: 'same' }), '')).rejects.toThrow('cursor');
  });
});
