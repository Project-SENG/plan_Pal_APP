// DC-021: local-date helpers for command drafts (same method as the web planner's time helpers).
// Kept inside the commands module so DC-021 changes no shared domain file; merging them into one
// shared helper is a follow-up. Clock-change behaviour is pinned by tests/foundation/command-resolve.test.ts.
const DAY = 86_400_000;

function wallClock(timezone: string) {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return (instant: number) => {
    const p = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, part.value]));
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
  };
}

export type LocalTimeError = 'invalid' | 'nonexistent' | 'ambiguous';

// Every instant whose local wall time is `local` (0 in a clock gap, 2 in a repeated hour), oldest first.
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

const iso = (instant: number) => new Date(instant).toISOString().slice(0, 19) + '.000Z';

/** Local wall time (YYYY-MM-DDTHH:MM) in `timezone` to a UTC instant string, or the reason it cannot be one. */
export function localToUtc(local: string, timezone: string): { ok: true; value: string } | { ok: false; error: LocalTimeError } {
  const found = instantsFor(local, timezone);
  if (!found) return { ok: false, error: 'invalid' };
  if (found.length === 0) return { ok: false, error: 'nonexistent' };
  if (found.length > 1) return { ok: false, error: 'ambiguous' };
  return { ok: true, value: iso(found[0]!) };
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

/** Monday of the local week containing `date` (YYYY-MM-DD). */
export function mondayOf(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

/** The seven local dates of the week that starts on `monday`. */
export function weekDates(monday: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/**
 * UTC bounds [from, to) of the local week that starts on `monday`. A skipped or repeated midnight
 * never fails: the first instant at or after local midnight is used.
 */
export function weekBounds(monday: string, timezone: string): { from: string; to: string } {
  return { from: startOfLocalDay(monday, timezone), to: startOfLocalDay(addDays(monday, 7), timezone) };
}

export function startOfLocalDay(date: string, timezone: string): string {
  const found = instantsFor(`${date}T00:00`, timezone);
  if (found && found.length > 0) return iso(found[0]!); // a repeated midnight uses its first occurrence
  // Midnight is skipped by a clock change: take the first instant whose local date is `date`.
  const clock = wallClock(timezone);
  let lo = Date.parse(`${date}T00:00:00Z`) - 15 * 3_600_000;
  let hi = lo + 40 * 3_600_000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (new Date(clock(mid)).toISOString().slice(0, 10) >= date) hi = mid; else lo = mid;
  }
  return new Date(hi).toISOString().slice(0, 19) + '.000Z';
}

