import { ApiError } from '../../identity/session';
import {
  availabilityRange,
  buildWindow,
  describeAvailabilityError,
  effectiveTimezone,
  groupWindowsByDay,
  localToUtc,
  normalizeDate,
  normalizeTime,
  weekdayWindows,
  windowRange,
} from '../windows';

const now = new Date('2026-12-21T08:00:00.000Z'); // Monday 11:00 in Istanbul
const win = (id: string, start_at: string, end_at: string) => ({ id, owner_id: 'o', version: 1, start_at, end_at });

describe('local time conversion', () => {
  it('converts a profile-zone wall time to a UTC instant', () => {
    expect(localToUtc('2026-12-22T09:00', 'Europe/Istanbul')).toEqual({ ok: true, value: '2026-12-22T06:00:00.000Z' });
    expect(localToUtc('2026-12-22T09:00', 'UTC')).toEqual({ ok: true, value: '2026-12-22T09:00:00.000Z' });
  });

  it('refuses a time skipped or repeated by a clock change', () => {
    expect(localToUtc('2026-03-08T02:30', 'America/New_York')).toEqual({ ok: false, error: 'nonexistent' });
    expect(localToUtc('2026-11-01T01:30', 'America/New_York')).toEqual({ ok: false, error: 'ambiguous' });
    expect(localToUtc('2026-02-30T09:00', 'UTC')).toEqual({ ok: false, error: 'invalid' });
  });

  it('falls back to UTC for a missing or unknown zone', () => {
    expect(effectiveTimezone(null)).toBe('UTC');
    expect(effectiveTimezone('Not/AZone')).toBe('UTC');
    expect(effectiveTimezone('Europe/Istanbul')).toBe('Europe/Istanbul');
  });

  it('asks for today and the next 14 local days as UTC instants', () => {
    expect(availabilityRange(now, 'Europe/Istanbul')).toEqual({ from: '2026-12-20T21:00:00.000Z', to: '2027-01-04T21:00:00.000Z' });
    expect(availabilityRange(now, 'UTC')).toEqual({ from: '2026-12-21T00:00:00.000Z', to: '2027-01-05T00:00:00.000Z' });
  });
});

describe('form fields', () => {
  it('normalises times and dates', () => {
    expect(normalizeTime('9:05')).toBe('09:05');
    expect(normalizeTime('24:00')).toBeNull();
    expect(normalizeTime('09:60')).toBeNull();
    expect(normalizeTime('nine')).toBeNull();
    expect(normalizeDate('2026-12-22')).toBe('2026-12-22');
    expect(normalizeDate('2026-13-01')).toBeNull();
    expect(normalizeDate('22/12/2026')).toBeNull();
  });
});

describe('buildWindow', () => {
  const base = { date: '2026-12-22', start: '09:00', end: '17:00', timezone: 'Europe/Istanbul', now };

  it('builds UTC instants from the profile zone', () => {
    expect(buildWindow(base)).toEqual({ ok: true, start_at: '2026-12-22T06:00:00.000Z', end_at: '2026-12-22T14:00:00.000Z' });
  });

  it('requires the end after the start', () => {
    expect(buildWindow({ ...base, end: '09:00' })).toEqual({ ok: false, message: 'The end time must be after the start time.' });
    expect(buildWindow({ ...base, start: '18:00' })).toMatchObject({ ok: false });
  });

  it('refuses a window that is over, but allows one still running', () => {
    expect(buildWindow({ ...base, date: '2026-12-20' })).toMatchObject({ ok: false, message: expect.stringContaining('already over') });
    expect(buildWindow({ ...base, date: '2026-12-21' })).toMatchObject({ ok: true });
    expect(buildWindow({ ...base, date: '2026-12-21', end: '11:00' })).toMatchObject({ ok: false });
  });

  it('explains bad text and clock changes', () => {
    expect(buildWindow({ ...base, date: 'tomorrow' })).toMatchObject({ ok: false, message: expect.stringContaining('YYYY-MM-DD') });
    expect(buildWindow({ ...base, start: '9am' })).toMatchObject({ ok: false, message: expect.stringContaining('HH:MM') });
    expect(buildWindow({ ...base, timezone: 'America/New_York', date: '2027-03-14', start: '02:30', end: '04:00' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('does not exist'),
    });
  });
});

describe('weekdayWindows', () => {
  it('lists Monday to Friday of the next 7 days, 09:00 to 17:00 in the zone', () => {
    const planned = weekdayWindows(now, 'Europe/Istanbul');
    expect(planned.map((item) => item.date)).toEqual(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
    expect(planned[0]).toEqual({ date: '2026-12-21', start_at: '2026-12-21T06:00:00.000Z', end_at: '2026-12-21T14:00:00.000Z' });
  });

  it('leaves out today when it is already over', () => {
    const evening = new Date('2026-12-21T15:00:00.000Z');
    expect(weekdayWindows(evening, 'Europe/Istanbul').map((item) => item.date)).toEqual(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
  });
});

describe('grouping and labels', () => {
  it('groups by the local day, sorted by start', () => {
    const days = groupWindowsByDay(
      [win('b', '2026-12-22T12:00:00.000Z', '2026-12-22T14:00:00.000Z'), win('a', '2026-12-22T06:00:00.000Z', '2026-12-22T09:00:00.000Z'), win('c', '2026-12-22T22:00:00.000Z', '2026-12-22T23:00:00.000Z')],
      'Europe/Istanbul',
    );
    expect(days.map((day) => [day.date, day.windows.map((item) => item.id)])).toEqual([
      ['2026-12-22', ['a', 'b']],
      ['2026-12-23', ['c']],
    ]);
    expect(days[0]?.label).toBe('Tuesday 22 Dec');
  });

  it('shows the window in the profile zone', () => {
    expect(windowRange(win('a', '2026-12-22T06:00:00.000Z', '2026-12-22T14:00:00.000Z'), 'Europe/Istanbul')).toBe('09:00 to 17:00');
    expect(windowRange(win('a', '2026-12-22T06:00:00.000Z', '2026-12-22T14:00:00.000Z'), 'UTC')).toBe('06:00 to 14:00');
  });
});

describe('describeAvailabilityError', () => {
  it('keeps the server validation text and explains conflicts for windows', () => {
    expect(describeAvailabilityError(new ApiError('x', 422, 'VALIDATION_ERROR', 'end_at must be after start_at'))).toBe('end_at must be after start_at');
    expect(describeAvailabilityError(new ApiError('x', 409, 'TIME_CONFLICT', null))).toContain('overlaps another availability window');
    expect(describeAvailabilityError(new ApiError('x', 404, 'NOT_FOUND', null))).toContain('window');
    expect(describeAvailabilityError(new TypeError('Network request failed'))).toContain('No connection');
  });
});
