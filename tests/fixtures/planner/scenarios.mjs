// DC-026: seeded, reproducible planner scenarios shared by the pure property
// suite and the PostgreSQL invariant suite. A failing case names its seed;
// rerun it with generateScenario(seed) to obtain identical input.

const MINUTE = 60_000;
export const BASE = Date.parse('2099-03-02T00:00:00.000Z');

// mulberry32: a small deterministic PRNG. Math.random is never used.
export function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  return {
    next, int,
    chance: p => next() < p,
    pick: list => list[int(0, list.length - 1)],
    shuffle: list => {
      const copy = list.slice();
      for (let i = copy.length - 1; i > 0; i--) {
        const j = int(0, i);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
  };
}

// Deterministic UUID-shaped IDs; real UUIDs replace them in the database suite.
export function uuid(rng) {
  const hex = () => rng.int(0, 15).toString(16);
  const part = n => Array.from({ length: n }, hex).join('');
  return `${part(8)}-${part(4)}-4${part(3)}-8${part(3)}-${part(12)}`;
}

// Microsecond offsets keep PostgreSQL precision in play, as the DC-002 contract allows.
export const iso = (ms, micros = 0) => new Date(ms).toISOString().slice(0, 19)
  + '.' + String(Math.floor(ms % 1000) * 1000 + micros).padStart(6, '0') + 'Z';

const DURATIONS = [15, 20, 25, 30, 45, 60, 75, 90, 120, 180, 240, 480];
const QUADRANTS = ['Q1', 'Q1', 'Q2', 'Q2', 'Q3', 'Q4', null];

/**
 * Build one planner scenario. Options:
 * - days: planning range length (default 1-3 random)
 * - maxTasks: upper bound on open tasks
 * - windowsOutsideBlocks: allow saved blocks outside availability (pure planner only;
 *   the database rejects those on every write path)
 */
export function generateScenario(seed, { maxTasks = 14, days, windowsOutsideBlocks = true } = {}) {
  const rng = random(seed);
  const micros = rng.chance(0.3) ? rng.int(1, 999_999) : 0;
  const from = BASE + rng.int(0, 6) * 24 * 60 * MINUTE + rng.int(0, 16) * 30 * MINUTE;
  const length = (days ?? rng.int(1, 3)) * 24 * 60 * MINUTE;
  const to = from + length;
  const gapMinutes = rng.pick([0, 5, 10, 10, 10, 15, 30, 60]);

  // Non-overlapping windows that may touch (adjacent) and may cross the range edges.
  const availability = [];
  let cursor = from - rng.int(0, 4) * 30 * MINUTE;
  while (cursor < to + 2 * 60 * MINUTE) {
    cursor += rng.chance(0.2) ? 0 : rng.int(1, 40) * 15 * MINUTE;
    const end = cursor + rng.int(2, 32) * 15 * MINUTE;
    availability.push({ start: cursor, end });
    cursor = end;
    if (availability.length > 24) break;
  }
  if (rng.chance(0.05)) availability.length = 0;

  // "now" is usually before the range, sometimes inside it (plan-now case).
  const now = rng.chance(0.75) ? from - rng.int(1, 600) * MINUTE : from + rng.int(0, length / MINUTE - 1) * MINUTE;

  const count = rng.int(0, maxTasks);
  const tasks = [];
  const tieCreated = BASE - 7 * 24 * 60 * MINUTE;
  for (let i = 0; i < count; i++) {
    const due = rng.chance(0.4) ? null
      : from + rng.int(-120, length / MINUTE + 240) * MINUTE;
    tasks.push({
      id: uuid(rng),
      quadrant: rng.pick(QUADRANTS),
      duration_minutes: rng.chance(0.08) ? null : rng.pick(DURATIONS),
      due,
      // Ties on created_at exercise the ID tie-break.
      created: rng.chance(0.25) ? tieCreated : tieCreated - rng.int(1, 10_000) * MINUTE,
    });
  }

  // Saved blocks: some for open tasks, some for other (e.g. completed) tasks.
  const blocks = [];
  const occupied = [];
  const free = (start, end) => occupied.every(o => o.end <= start || end <= o.start);
  const candidates = tasks.filter(t => t.duration_minutes && rng.chance(0.35))
    .map(t => ({ task: t, duration: t.duration_minutes }));
  for (let i = rng.int(0, 3); i > 0; i--) {
    candidates.push({ task: { id: uuid(rng), external: true }, duration: rng.pick(DURATIONS.slice(0, 8)) });
  }
  for (const { task, duration } of candidates) {
    let placed = null;
    for (let attempt = 0; attempt < 6 && !placed; attempt++) {
      const outside = windowsOutsideBlocks && rng.chance(0.1);
      const window = availability.length && !outside ? rng.pick(availability) : null;
      const start = window
        ? window.start + rng.int(0, Math.max(0, (window.end - window.start) / MINUTE - duration) / 5) * 5 * MINUTE
        : from + rng.int(-60, length / MINUTE) * MINUTE;
      const end = start + duration * MINUTE;
      if (window && end > window.end) continue;
      if (free(start, end)) placed = { start, end };
    }
    if (!placed) continue;
    occupied.push(placed);
    const manual = rng.chance(0.3);
    blocks.push({
      id: uuid(rng), task_id: task.id, external: Boolean(task.external), ...placed,
      source: manual ? 'manual' : 'auto', locked: manual ? true : rng.chance(0.2),
    });
  }

  const withBlocks = blocks.filter(b => !b.external).map(b => b.task_id);
  const replan = rng.shuffle(withBlocks).filter(() => rng.chance(0.5));
  if (tasks.length && rng.chance(0.2)) replan.push(rng.pick(tasks).id);

  return {
    seed, micros, from, to, now, gapMinutes, availability, tasks, blocks,
    include_Q3: rng.chance(0.5), include_Q4: rng.chance(0.4),
    replan_task_ids: [...new Set(replan)],
  };
}

// Convert a scenario into the pure plan() input.
export function plannerInput(s, rng = null) {
  const order = list => (rng ? rng.shuffle(list) : list);
  return {
    from: iso(s.from, s.micros), to: iso(s.to, s.micros), now: iso(s.now, s.micros), gapMinutes: s.gapMinutes,
    include_Q3: s.include_Q3, include_Q4: s.include_Q4, replan_task_ids: order(s.replan_task_ids),
    tasks: order(s.tasks.map(t => ({ id: t.id, quadrant: t.quadrant, duration_minutes: t.duration_minutes,
      due_at: t.due === null ? null : iso(t.due, s.micros), created_at: iso(t.created, s.micros) }))),
    availability: order(s.availability.map(w => ({ start_at: iso(w.start, s.micros), end_at: iso(w.end, s.micros) }))),
    blocks: order(s.blocks.map(b => ({ id: b.id, owner_id: 'owner', version: 1, task_id: b.task_id,
      source: b.source, locked: b.locked, start_at: iso(b.start, s.micros), end_at: iso(b.end, s.micros) }))),
  };
}

// UTC string with zero to six fractional digits -> integer microseconds.
export function micros(value) {
  const [second, fraction = ''] = value.slice(0, -1).split('.');
  return BigInt(Date.parse(second + 'Z')) * 1000n + BigInt(fraction.padEnd(6, '0'));
}
