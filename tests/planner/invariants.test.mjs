// DC-026: property tests for the DC-016 deterministic planner over seeded,
// generated and adversarial schedules. Every case is reproducible from its seed.
import { describe, expect, it } from 'vitest';
import { plan } from '../../packages/domain/planner/index.ts';
import { generateScenario, micros, plannerInput, random } from '../fixtures/planner/scenarios.mjs';
import regressions from '../fixtures/planner/regressions.json' with { type: 'json' };

const SEED = 0xDC026;
const CASES = Number(process.env.PLANNER_PROPERTY_CASES ?? 600);
const seeds = Array.from({ length: CASES }, (_, i) => SEED + i);
const MINUTE = 60_000_000n;
const rank = q => q ?? 'Z';

// Independent reference model of Section 5.2. It enumerates candidate starts
// (window or floor start, or the end of a busy interval plus the gap) instead of
// sweeping like the production first-fit, then keeps the earliest feasible one.
function reference(input) {
  const floor = [micros(input.now), micros(input.from)].reduce((a, b) => (a > b ? a : b));
  const ceiling = micros(input.to);
  const gap = BigInt(input.gapMinutes) * MINUTE;
  const windows = input.availability.map(w => ({ start: micros(w.start_at), end: micros(w.end_at) }))
    .filter(w => w.end > floor && w.start < ceiling && floor < ceiling)
    .sort((a, b) => (a.start < b.start ? -1 : 1));
  const saved = new Map(input.blocks.map(b => [b.task_id, b]));
  const busy = input.blocks.map(b => ({ start: micros(b.start_at), end: micros(b.end_at), task: b.task_id }));
  const selected = new Set(input.replan_task_ids);
  const due = t => (t.due_at ? micros(t.due_at) : null);
  const tasks = input.tasks.slice().sort((a, b) => {
    if (rank(a.quadrant) !== rank(b.quadrant)) return rank(a.quadrant) < rank(b.quadrant) ? -1 : 1;
    const [x, y] = [due(a), due(b)];
    if (x !== y) return x === null ? 1 : y === null ? -1 : x < y ? -1 : 1;
    const [c, d] = [micros(a.created_at), micros(b.created_at)];
    if (c !== d) return c < d ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const placements = [], unplaced = [], warnings = [];
  for (const task of tasks) {
    const old = saved.get(task.id);
    if (old && !selected.has(task.id)) continue;
    if (old && (old.locked || old.source === 'manual')) {
      warnings.push('Kept locked or manual block ' + old.id + ' for task ' + task.id + '.');
      continue;
    }
    const skip = reason => unplaced.push({ task_id: task.id, reason });
    if (!task.quadrant) { skip('needs_clarification'); continue; }
    if (!task.duration_minutes) { skip('missing_duration'); continue; }
    if ((task.quadrant === 'Q3' && !input.include_Q3) || (task.quadrant === 'Q4' && !input.include_Q4)) {
      skip('excluded_quadrant'); continue;
    }
    if (!windows.length) { skip('no_availability'); continue; }
    const length = BigInt(task.duration_minutes) * MINUTE;
    let start = null;
    for (const w of windows) {
      const lo = floor > w.start ? floor : w.start;
      const hi = ceiling < w.end ? ceiling : w.end;
      const others = busy.filter(o => o.task !== task.id && o.start < w.end && o.end > w.start);
      const ok = s => s >= lo && s + length <= hi && others.every(o => o.end + gap <= s || s + length + gap <= o.start);
      const found = [lo, ...others.map(o => o.end + gap)].filter(ok).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
      if (found !== undefined) { start = found; break; }
    }
    if (start === null) { skip('insufficient_contiguous_time'); continue; }
    const end = start + length;
    if (due(task) !== null && end > due(task)) { skip('deadline_infeasible'); continue; }
    if (old && micros(old.start_at) === start && micros(old.end_at) === end) continue;
    placements.push({ task_id: task.id, start, end });
    if (old) warnings.push('Replace block ' + old.id + ' for task ' + task.id + ' only if selected.');
    busy.push({ start, end, task: task.id });
  }
  return { placements, unplaced, warnings };
}

// Section 5.1 / 12 invariants, checked directly against the planner output.
function assertInvariants(input, output) {
  const floor = [micros(input.now), micros(input.from)].reduce((a, b) => (a > b ? a : b));
  const ceiling = micros(input.to);
  const gap = BigInt(input.gapMinutes) * MINUTE;
  const tasks = new Map(input.tasks.map(t => [t.id, t]));
  const blocks = new Map(input.blocks.map(b => [b.task_id, b]));
  const windows = input.availability.map(w => ({ start: micros(w.start_at), end: micros(w.end_at) }));
  const placed = output.placements.map(p => ({ ...p, start: micros(p.start_at), end: micros(p.end_at) }));

  // Ownership: only supplied tasks, one placement per task, stable placement ID.
  expect(new Set(placed.map(p => p.task_id)).size).toBe(placed.length);
  for (const p of placed) {
    const task = tasks.get(p.task_id);
    expect(task, 'placement for an unknown task').toBeDefined();
    expect(p.id).toBe(p.task_id);
    // Classified, duration known, quadrant included.
    expect(task.quadrant).not.toBeNull();
    expect(['Q1', 'Q2', ...(input.include_Q3 ? ['Q3'] : []), ...(input.include_Q4 ? ['Q4'] : [])]).toContain(task.quadrant);
    expect(p.explanation.startsWith(task.quadrant + ':')).toBe(true);
    expect(p.end - p.start).toBe(BigInt(task.duration_minutes) * MINUTE);
    // Never move a locked or manual block, nor an unselected saved block.
    const old = blocks.get(p.task_id);
    if (old) {
      expect(input.replan_task_ids).toContain(p.task_id);
      expect(old.source === 'auto' && !old.locked).toBe(true);
    }
    // Within the requested range, not before now, inside exactly one window.
    expect(p.start >= floor && p.end <= ceiling).toBe(true);
    const home = windows.filter(w => w.start <= p.start && p.end <= w.end);
    expect(home.length, 'placement outside one availability window').toBe(1);
    // No automatic placement after the deadline.
    if (task.due_at) expect(p.end <= micros(task.due_at)).toBe(true);
    // No overlap and the configured gap inside the same window, against every
    // saved block of another task (deselected moves keep their original) and
    // every other placement.
    const others = [
      ...input.blocks.filter(b => b.task_id !== p.task_id).map(b => ({ start: micros(b.start_at), end: micros(b.end_at) })),
      ...placed.filter(q => q.task_id !== p.task_id),
    ];
    for (const o of others) {
      expect(o.end <= p.start || p.end <= o.start, 'overlap').toBe(true);
      const sameWindow = o.start < home[0].end && o.end > home[0].start;
      if (sameWindow) expect(o.end + gap <= p.start || p.end + gap <= o.start, 'gap').toBe(true);
    }
  }
  // Visibility: every open task is placed, listed as unplaced with a reason, or keeps its block.
  const unplaced = new Set(output.unplaced.map(u => u.task_id));
  expect(unplaced.size).toBe(output.unplaced.length);
  const unchanged = new Set(output.unchanged_blocks.map(b => b.task_id));
  for (const task of input.tasks) {
    const isPlaced = placed.some(p => p.task_id === task.id);
    expect(isPlaced || unplaced.has(task.id) || unchanged.has(task.id), 'task ' + task.id + ' hidden').toBe(true);
    expect(isPlaced && (unplaced.has(task.id) || unchanged.has(task.id)), 'task ' + task.id + ' placed twice').toBe(false);
    // A replan that finds no slot keeps the saved block and also explains why it could not move.
    if (unplaced.has(task.id) && unchanged.has(task.id)) expect(input.replan_task_ids).toContain(task.id);
  }
  for (const u of output.unplaced) {
    expect(tasks.has(u.task_id)).toBe(true);
    expect(u.explanation.length).toBeGreaterThan(10);
  }
  // unchanged_blocks are exactly the saved blocks that are not replaced.
  const moved = new Set(placed.map(p => p.task_id));
  expect(output.unchanged_blocks.map(b => b.id).sort())
    .toEqual(input.blocks.filter(b => !moved.has(b.task_id)).map(b => b.id).sort());
}

const summary = output => ({
  placements: output.placements.map(p => ({ task_id: p.task_id, start: micros(p.start_at), end: micros(p.end_at) })),
  unplaced: output.unplaced.map(({ task_id, reason }) => ({ task_id, reason })),
  warnings: output.warnings,
});

describe('generated schedules (seed ' + SEED.toString(16) + ', ' + CASES + ' cases)', () => {
  it('satisfy every planner invariant', () => {
    const totals = { placements: 0, unplaced: 0, gaps: 0, adjacent: 0 };
    for (const seed of seeds) {
      const input = plannerInput(generateScenario(seed));
      const output = plan(input);
      try {
        assertInvariants(input, output);
      } catch (error) {
        error.message = 'seed ' + seed + ': ' + error.message;
        throw error;
      }
      totals.placements += output.placements.length;
      totals.unplaced += output.unplaced.length;
    }
    // The generator must actually exercise placement and exclusion paths.
    expect(totals.placements).toBeGreaterThan(CASES);
    expect(totals.unplaced).toBeGreaterThan(CASES / 2);
  });

  it('match the independent reference model exactly', () => {
    for (const seed of seeds) {
      const input = plannerInput(generateScenario(seed));
      expect(summary(plan(input)), 'seed ' + seed).toEqual(reference(input));
    }
  });

  it('produce byte-identical proposals for shuffled input order and repeated runs', () => {
    for (const seed of seeds) {
      const scenario = generateScenario(seed);
      const expected = JSON.stringify(plan(plannerInput(scenario)));
      expect(JSON.stringify(plan(plannerInput(scenario))), 'seed ' + seed).toBe(expected);
      expect(JSON.stringify(plan(plannerInput(scenario, random(seed ^ 0x5eed)))), 'seed ' + seed).toBe(expected);
    }
  });

  it('cover every unplaced reason, replans, adjacent windows and plan-now floors', () => {
    const reasons = new Set();
    let replaced = 0, kept = 0, adjacent = 0, planNow = 0;
    for (const seed of seeds) {
      const scenario = generateScenario(seed);
      const output = plan(plannerInput(scenario));
      output.unplaced.forEach(u => reasons.add(u.reason));
      replaced += output.warnings.filter(w => w.startsWith('Replace')).length;
      kept += output.warnings.filter(w => w.startsWith('Kept')).length;
      adjacent += scenario.availability.filter((w, i, all) => i && all[i - 1].end === w.start).length;
      planNow += Number(scenario.now > scenario.from);
    }
    expect([...reasons].sort()).toEqual(['deadline_infeasible', 'excluded_quadrant', 'insufficient_contiguous_time',
      'missing_duration', 'needs_clarification', 'no_availability']);
    for (const count of [replaced, kept, adjacent, planNow]) expect(count).toBeGreaterThan(10);
  });
});

describe('adversarial schedules', () => {
  const at = (time, day = '05') => '2099-01-' + day + 'T' + time + ':00.000000Z';
  const task = (id, patch = {}) => ({ id, quadrant: 'Q1', duration_minutes: 30, created_at: at('00:00', '01'),
    due_at: null, ...patch });
  const block = (task_id, start, end, patch = {}) => ({ id: 'b-' + task_id, owner_id: 'o', version: 1, task_id,
    source: 'auto', locked: false, start_at: at(start), end_at: at(end), ...patch });
  const withDefaults = patch => ({ from: at('08:00'), to: at('18:00'), now: at('07:00'), gapMinutes: 10, tasks: [],
    availability: [{ start_at: at('08:00'), end_at: at('18:00') }], blocks: [], replan_task_ids: [], ...patch });
  const run = (patch) => {
    const input = withDefaults(patch);
    const output = plan(input);
    assertInvariants(input, output);
    expect(summary(output)).toEqual(reference(input));
    return output;
  };

  // CURRENT BEHAVIOUR, SHARED DECISION PENDING (handoff, "Shared decisions"): the gap is applied
  // inside one window only, so tasks in two touching windows can run back to back with no break.
  it('current behaviour, decision pending: no gap between tasks in two touching windows', () => {
    const output = run({ availability: [{ start_at: at('08:00'), end_at: at('08:30') },
      { start_at: at('08:30'), end_at: at('09:00') }], tasks: [task('a'), task('b')] });
    expect(output.placements.map(p => [p.start_at, p.end_at])).toEqual([
      [at('08:00'), at('08:30')], [at('08:30'), at('09:00')]]);
  });

  it('never places into a slot one microsecond short of the gap', () => {
    const scenario = next => ({ tasks: [task('a')], gapMinutes: 10,
      availability: [{ start_at: at('08:00'), end_at: at('10:00') }],
      blocks: [block('x', '08:00', '08:30'), { ...block('y', '09:20', '10:00'), start_at: next }] });
    // 08:40-09:10 needs the next block to start at 09:20 or later; after it the window is full.
    expect(run(scenario(at('09:20'))).placements).toMatchObject([{ start_at: at('08:40'), end_at: at('09:10') }]);
    expect(run(scenario('2099-01-05T09:19:59.999999Z')).unplaced)
      .toMatchObject([{ task_id: 'a', reason: 'insufficient_contiguous_time' }]);
  });

  it('treats a deadline equal to the end as feasible and one microsecond earlier as infeasible', () => {
    expect(run({ tasks: [task('a', { due_at: at('08:30') })] }).placements).toHaveLength(1);
    expect(run({ tasks: [task('a', { due_at: '2099-01-05T08:29:59.999999Z' })] }).unplaced)
      .toMatchObject([{ reason: 'deadline_infeasible' }]);
  });

  it('keeps a deselectable move from releasing its original slot to a later task', () => {
    const output = run({ tasks: [task('a', { quadrant: 'Q2' }), task('b', { quadrant: 'Q2' })],
      blocks: [block('a', '12:00', '12:30')], replan_task_ids: ['a'],
      availability: [{ start_at: at('08:00'), end_at: at('08:30') }, { start_at: at('12:00'), end_at: at('14:00') }] });
    // a moves to 08:00; b must still keep the gap after a's original 12:00 slot.
    expect(output.placements.map(p => [p.task_id, p.start_at])).toEqual([['a', at('08:00')], ['b', at('12:40')]]);
  });

  it('ignores blocks that end exactly at a window start or begin at its end', () => {
    const output = run({ tasks: [task('a', { duration_minutes: 60 })],
      availability: [{ start_at: at('09:00'), end_at: at('10:00') }],
      blocks: [block('x', '08:00', '09:00'), block('y', '10:00', '11:00')] });
    expect(output.placements).toMatchObject([{ start_at: at('09:00'), end_at: at('10:00') }]);
  });

  it('honors nested and straddling saved blocks', () => {
    const output = run({ tasks: [task('a', { duration_minutes: 15 })],
      availability: [{ start_at: at('09:00'), end_at: at('12:00') }],
      blocks: [block('x', '08:30', '10:00', { source: 'manual', locked: true }), block('y', '10:10', '10:20'),
        block('z', '11:30', '13:00')] });
    expect(output.placements).toMatchObject([{ start_at: at('10:30'), end_at: at('10:45') }]);
  });

  // Found by seed 901164: a selected replan with no feasible slot keeps its saved
  // block (unchanged) and is also listed as unplaced with the reason it could not move.
  it('keeps and explains a selected replan that cannot move', () => {
    const output = run({ tasks: [task('a', { due_at: at('09:00') })], replan_task_ids: ['a'],
      availability: [{ start_at: at('08:00'), end_at: at('18:00') }], from: at('09:30'),
      blocks: [block('a', '08:00', '08:30')] });
    expect(output.unplaced).toMatchObject([{ task_id: 'a', reason: 'deadline_infeasible' }]);
    expect(output.unchanged_blocks.map(b => b.task_id)).toEqual(['a']);
    expect(output.placements).toEqual([]);
  });

  it('places nothing when now is past the range end', () => {
    const output = run({ now: at('19:00'), tasks: [task('a')] });
    expect(output.unplaced).toMatchObject([{ reason: 'no_availability' }]);
  });

  // Fixture format: tests/fixtures/planner/README.md. Microsecond times are BigInt in
  // memory and decimal strings in JSON, so both sides are compared in JSON form.
  const jsonSafe = value => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  it.each(regressions.map(r => [r.name, r]))('regression fixture: %s', (_, fixture) => {
    const output = run(fixture.input);
    expect(jsonSafe(summary(output))).toEqual(fixture.expected === 'reference' ? jsonSafe(reference(withDefaults(fixture.input))) : fixture.expected);
  });
});
