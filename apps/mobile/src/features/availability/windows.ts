import { ApiError } from '../identity/session';
import { describeError } from '../api/errors';
import type { AvailabilityWindow } from '../api/types';

/**
 * Pure helpers for the availability screen. Stored instants are UTC; every form value and label is
 * read and written in the profile time zone, like the web planner (DC-002 local wall times).
 */

const DAY = 86_400_000;

/** Days shown, counting today: the current day and the next 14. */
export const AVAILABILITY_DAYS = 15;

function wallClock(timezone: string) {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return (instant: number) => {
    const parts = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, part.value]));
    return Date.parse(`${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}Z`);
  };
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The profile zone when it is usable, otherwise UTC (the web planner does the same). */
export function effectiveTimezone(timezone: string | null | undefined): string {
  return timezone && isValidTimezone(timezone) ? timezone : 'UTC';
}

export type LocalTimeError = 'invalid' | 'nonexistent' | 'ambiguous';

// Every instant whose local wall time is `local` (none in a clock gap, two in a repeated hour), oldest first.
function instantsFor(local: string, timezone: string): number[] | null {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)$/.exec(local);
  if (!match) return null;
  const stamp = `${match[1]}:00`;
  const wall = Date.parse(`${stamp}Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== stamp) return null;
  const clock = wallClock(timezone);
  const offsets = new Set([wall - DAY, wall, wall + DAY].map((t) => clock(t) - t));
  return [...offsets].map((offset) => wall - offset).filter((t) => clock(t) === wall).sort((a, b) => a - b);
}

const iso = (instant: number) => `${new Date(instant).toISOString().slice(0, 19)}.000Z`;

/** Local wall time (YYYY-MM-DDTHH:MM) in `timezone` to a UTC instant string, or the reason it cannot be one. */
export function localToUtc(local: string, timezone: string): { ok: true; value: string } | { ok: false; error: LocalTimeError } {
  const found = instantsFor(local, timezone);
  if (!found) return { ok: false, error: 'invalid' };
  if (found.length === 0) return { ok: false, error: 'nonexistent' };
  if (found.length > 1) return { ok: false, error: 'ambiguous' };
  return { ok: true, value: iso(found[0] as number) };
}

/** Local calendar date (YYYY-MM-DD) of an instant in `timezone`. */
export function localDate(instant: string | number, timezone: string): string {
  return new Date(wallClock(timezone)(typeof instant === 'number' ? instant : Date.parse(instant))).toISOString().slice(0, 10);
}

/** Local clock time (HH:MM, 24 hour) of an instant in `timezone`. */
export function localClock(instant: string | number, timezone: string): string {
  return new Date(wallClock(timezone)(typeof instant === 'number' ? instant : Date.parse(instant))).toISOString().slice(11, 16);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** The first instant at or after local midnight of `date`. */
export function startOfLocalDay(date: string, timezone: string): string {
  const found = instantsFor(`${date}T00:00`, timezone);
  if (found && found.length > 0) return iso(found[0] as number);
  // Midnight is skipped by a clock change: take the first instant whose local date is `date`.
  const clock = wallClock(timezone);
  let lo = Date.parse(`${date}T00:00:00Z`) - 15 * 3_600_000;
  let hi = lo + 40 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (new Date(clock(mid)).toISOString().slice(0, 10) >= date) hi = mid;
    else lo = mid;
  }
  return iso(hi);
}

/** UTC range covering today and the next 14 local days. Both ends are UTC instants, as the API expects. */
export function availabilityRange(now: Date, timezone: string): { from: string; to: string } {
  const today = localDate(now.getTime(), timezone);
  return { from: startOfLocalDay(today, timezone), to: startOfLocalDay(addDays(today, AVAILABILITY_DAYS), timezone) };
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'short' });

/** "Monday 14 Dec" for a local calendar date (a date has no zone of its own). */
export function dayLabel(date: string): string {
  return dayFormat.format(Date.parse(`${date}T12:00:00Z`));
}

/** "Europe/Istanbul (UTC+03:00)" style label shown next to the times. */
export function zoneLabel(timezone: string, at: number = Date.now()): string {
  const part =
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeZoneName: 'longOffset' }).formatToParts(at).find((item) => item.type === 'timeZoneName')?.value ?? '';
  const offset = part === 'GMT' || part === '' ? 'UTC+00:00' : part.replace('GMT', 'UTC');
  return `${timezone} (${offset})`;
}

export interface WindowDay {
  date: string;
  label: string;
  windows: AvailabilityWindow[];
}

/** Windows sorted by start and grouped by the local day they start on. */
export function groupWindowsByDay(windows: AvailabilityWindow[], timezone: string): WindowDay[] {
  const sorted = [...windows].sort((a, b) => Date.parse(a.start_at) - Date.parse(b.start_at));
  const days: WindowDay[] = [];
  for (const item of sorted) {
    const date = localDate(item.start_at, timezone);
    const last = days[days.length - 1];
    if (last && last.date === date) last.windows.push(item);
    else days.push({ date, label: dayLabel(date), windows: [item] });
  }
  return days;
}

/** "09:00 to 17:00". A window that crosses local midnight shows the end date too. */
export function windowRange(item: AvailabilityWindow, timezone: string): string {
  const end = localDate(item.end_at, timezone) === localDate(item.start_at, timezone) ? '' : `${dayLabel(localDate(item.end_at, timezone))} `;
  return `${localClock(item.start_at, timezone)} to ${end}${localClock(item.end_at, timezone)}`;
}

const CLOCK_GAP = 'That time does not exist on this date because the clock changes. Choose another time.';
const CLOCK_REPEAT = 'That time happens twice on this date because the clock changes. Choose a time outside the repeated hour.';

type Built = { ok: true; start_at: string; end_at: string } | { ok: false; message: string };

/** Accepts "9:00" and "09:00"; returns "09:00" or null. */
export function normalizeTime(text: string): string | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${match[2]}`;
}

/** Accepts YYYY-MM-DD for a real calendar date; returns it or null. */
export function normalizeDate(text: string): string | null {
  const value = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

function instantOf(date: string, time: string, timezone: string): { ok: true; value: string } | { ok: false; message: string } {
  const result = localToUtc(`${date}T${time}`, timezone);
  if (result.ok) return result;
  return { ok: false, message: result.error === 'nonexistent' ? CLOCK_GAP : result.error === 'ambiguous' ? CLOCK_REPEAT : 'Choose a valid date and time.' };
}

/**
 * One window on one local date. The checks the server also makes: both times are valid instants and the end
 * is after the start. The window must not be over already (the server accepts that, but it could never be used).
 */
export function buildWindow(input: { date: string; start: string; end: string; timezone: string; now: Date }): Built {
  const date = normalizeDate(input.date);
  if (!date) return { ok: false, message: 'Enter the date as YYYY-MM-DD, for example 2026-12-21.' };
  const start = normalizeTime(input.start);
  const end = normalizeTime(input.end);
  if (!start || !end) return { ok: false, message: 'Enter times as HH:MM, for example 09:00.' };
  const from = instantOf(date, start, input.timezone);
  if (!from.ok) return from;
  const to = instantOf(date, end, input.timezone);
  if (!to.ok) return to;
  if (Date.parse(to.value) <= Date.parse(from.value)) return { ok: false, message: 'The end time must be after the start time.' };
  if (Date.parse(to.value) <= input.now.getTime()) return { ok: false, message: 'That window is already over. Choose a time that has not passed.' };
  return { ok: true, start_at: from.value, end_at: to.value };
}

/** Weekday windows (Monday to Friday) 09:00 to 17:00 for the next `days` local days, starting today. Windows already over are left out. */
export function weekdayWindows(now: Date, timezone: string, days = 7, start = '09:00', end = '17:00'): Array<{ date: string; start_at: string; end_at: string }> {
  const today = localDate(now.getTime(), timezone);
  const out: Array<{ date: string; start_at: string; end_at: string }> = [];
  for (let offset = 0; offset < days; offset += 1) {
    const date = addDays(today, offset);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const built = buildWindow({ date, start, end, timezone, now });
    if (built.ok) out.push({ date, start_at: built.start_at, end_at: built.end_at });
  }
  return out;
}

/** Plain-language text for a failed availability call. Server 422 text is shown as it is. */
export function describeAvailabilityError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'TIME_CONFLICT':
        return 'This overlaps another availability window or a task already scheduled in it. Remove or move the task first.';
      case 'NOT_FOUND':
        return 'This window no longer exists. The list was refreshed.';
      case 'VERSION_CONFLICT':
        return 'This window changed somewhere else. The list was refreshed. Try again.';
      default:
        break;
    }
  }
  return describeError(error);
}
