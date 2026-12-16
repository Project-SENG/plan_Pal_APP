// DC-026: planner invariant and race verification on real PostgreSQL.
// Generated schedules go through the HTTP API (DC-016 proposals, DC-017 apply,
// DC-015 manual writes, DC-022 command confirmation). Races run across two API
// instances with separate connection pools, so only the database owner lock can
// serialize them.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { applyPlan } from '../../apps/api/src/modules/domain/apply-plan.ts';
import { insertDraft } from '../../apps/api/src/modules/commands/store.ts';
import { plan } from '../../packages/domain/planner/index.ts';
import { generateScenario, iso, plannerInput, random } from '../fixtures/planner/scenarios.mjs';

const sessionId = randomUUID();
const databaseName = 'planpal_dc026_' + randomUUID().replaceAll('-', '');
const owners = new Set();
let admin, holder, dbs = [], apps = [], created, a;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('A loopback database is required.');
  admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  url.pathname = '/' + databaseName;
  const migration = spawnSync(process.execPath, ['scripts/db/migrate.mjs'],
    { env: { ...process.env, DATABASE_URL: url.href }, windowsHide: true });
  expect(migration.status, String(migration.stderr)).toBe(0);
  // Two API instances, each with its own pool, plus a separate lock holder.
  dbs = [new PostgresDatabase(url.href), new PostgresDatabase(url.href)];
  apps = dbs.map(database => createApp({ database, identity: { async verify(ownerId) {
    if (!owners.has(ownerId)) throw new Error('Unknown test identity.');
    return { ownerId, sessionId };
  } } }));
  holder = new pg.Client({ connectionString: url.href });
  await holder.connect();
});
afterAll(async () => {
  await Promise.all(apps.map(app => app.close()));
  await holder?.end();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin?.end();
});

// --- helpers ---------------------------------------------------------------------------------
const sql = (text, params) => dbs[0].transaction(client => client.query(text, params));
function send(owner, method, path, payload, instance = 0) {
  return apps[instance].inject({ method, url: '/api/v1' + path, headers: { authorization: 'Bearer ' + owner }, payload });
}
async function request(owner, method, path, status, payload, instance = 0) {
  const response = await send(owner, method, path, payload, instance);
  expect(response.statusCode, method + ' ' + path + ' ' + response.body).toBe(status);
  return response.body ? response.json() : undefined;
}
async function newOwner() {
  const id = randomUUID();
  owners.add(id);
  await request(id, 'GET', '/me', 200);
  return id;
}
beforeEach(async () => { a = await newOwner(); });

const at = time => '2099-01-07T' + time + ':00.000001Z';
const slot = (start, end) => ({ start_at: at(start), end_at: at(end) });
const range = { from: at('08:00'), to: at('18:00') };
const window = (start, end, owner = a) => request(owner, 'POST', '/availability', 201, slot(start, end));
async function task(quadrant = 'Q1', extra = {}, owner = a) {
  const t = await request(owner, 'POST', '/tasks', 201, { title: 'Review', duration_minutes: 30, ...extra });
  if (!quadrant) return t;
  await request(owner, 'PATCH', '/tasks/' + t.id + '/priority', 200, { expected_version: t.version, quadrant });
  return { ...t, version: t.version + 1 };
}
const scheduleVersion = async (owner = a) =>
  Number((await sql('SELECT schedule_version FROM user_profiles WHERE owner_id=$1', [owner])).rows[0].schedule_version);
async function manual(t, start, end, owner = a) {
  return request(owner, 'POST', '/schedule', 201, { task_id: t.id, expected_task_version: t.version,
    expected_schedule_version: await scheduleVersion(owner), ...slot(start, end) });
}
const propose = (patch = {}, owner = a) => request(owner, 'POST', '/plans', 200, { ...range, ...patch });
const applyPath = p => '/plans/' + p.id + '/apply';
const applyBody = (p, patch = {}) => ({ expected_version: p.version, idempotency_key: 'k-' + p.id,
  selected_placement_ids: p.placements.map(x => x.id), ...patch });
const apply = (p, patch, instance = 0) => send(a, 'POST', applyPath(p), applyBody(p, patch), instance);
const code = response => response.json().error.code;
const blocks = async (owner = a) => (await sql(`SELECT id,task_id,source,locked,version::int AS version,
  to_char(start_at AT TIME ZONE 'UTC','HH24:MI') AS start,to_char(end_at AT TIME ZONE 'UTC','HH24:MI') AS end
  FROM schedule_blocks WHERE owner_id=$1 ORDER BY start_at`, [owner])).rows;

// Every owner-scoped row that a plan, block, task or command write can touch.
const TABLES = ['user_profiles', 'tasks', 'classifications', 'classification_history', 'classification_inputs',
  'availability', 'schedule_blocks', 'plan_proposals', 'execution_records', 'command_drafts', 'jobs'];
async function dump(owner = a) {
  const result = {};
  for (const table of TABLES) {
    result[table] = (await sql(`SELECT row_to_json(x)::text AS row FROM ${table} x WHERE owner_id=$1 ORDER BY 1`,
      [owner])).rows.map(r => r.row).sort();
  }
  return result;
}
const counts = state => Object.fromEntries(Object.entries(state).map(([table, rows]) => [table, rows.length]));

// Database-level invariants after any interleaving. `applied` lists blocks
// written by the planner whose gap, deadline and duration must also hold.
async function assertSchedule(owner = a, applied = []) {
  const one = async (label, text) =>
    expect((await sql(text, [owner, applied])).rows[0].n, label).toBe(0);
  await one('overlapping blocks', `SELECT count(*)::int AS n FROM schedule_blocks x JOIN schedule_blocks y
    ON x.owner_id=y.owner_id AND x.id<y.id AND tstzrange(x.start_at,x.end_at,'[)') && tstzrange(y.start_at,y.end_at,'[)')
    WHERE x.owner_id=$1 AND $2::uuid[] IS NOT NULL`);
  await one('block outside exactly one window', `SELECT count(*)::int AS n FROM schedule_blocks b
    WHERE b.owner_id=$1 AND $2::uuid[] IS NOT NULL AND (SELECT count(*) FROM availability w
      WHERE w.owner_id=b.owner_id AND w.start_at<=b.start_at AND w.end_at>=b.end_at)<>1`);
  await one('block without an owned task', `SELECT count(*)::int AS n FROM schedule_blocks b
    LEFT JOIN tasks t ON t.id=b.task_id AND t.owner_id=b.owner_id WHERE b.owner_id=$1 AND $2::uuid[] IS NOT NULL
      AND t.id IS NULL`);
  await one('more than one block per task', `SELECT count(*)::int AS n FROM (SELECT task_id FROM schedule_blocks
    WHERE owner_id=$1 AND $2::uuid[] IS NOT NULL GROUP BY task_id HAVING count(*)>1) d`);
  await one('applied block after deadline or wrong length', `SELECT count(*)::int AS n FROM schedule_blocks b
    JOIN tasks t ON t.id=b.task_id WHERE b.owner_id=$1 AND b.id=ANY($2) AND (b.end_at>t.due_at
      OR b.end_at-b.start_at<>t.duration_minutes*interval '1 minute' OR b.source<>'auto' OR b.locked)`);
  await one('applied block within the gap of another block in its window', `SELECT count(*)::int AS n
    FROM schedule_blocks b JOIN user_profiles p ON p.owner_id=b.owner_id
    JOIN availability w ON w.owner_id=b.owner_id AND w.start_at<=b.start_at AND w.end_at>=b.end_at
    JOIN schedule_blocks o ON o.owner_id=b.owner_id AND o.id<>b.id AND o.start_at<w.end_at AND o.end_at>w.start_at
    WHERE b.owner_id=$1 AND b.id=ANY($2)
      AND o.start_at < b.end_at + p.planning_gap_minutes * interval '1 minute'
      AND o.end_at > b.start_at - p.planning_gap_minutes * interval '1 minute'`);
}

// Hold the owner's profile row lock from a separate connection and queue the
// requests on it in a FIXED order: each request starts only once the previous one
// is waiting. PostgreSQL then grants the row lock first-in, first-out, so the
// requests run in exactly this order after the release. Calling it with each
// order in turn covers every interleaving deterministically, and lets a test
// assert the exact outcome of each order instead of "either A or B".
async function lockWaiters() {
  const { rows } = await admin.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
    WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE '%user_profiles%FOR UPDATE%'`, [databaseName]);
  return rows[0].waiting;
}
async function race(starters) {
  await holder.query('BEGIN');
  const pending = [];
  try {
    await holder.query('SELECT 1 FROM user_profiles WHERE owner_id=$1 FOR UPDATE', [a]);
    for (const start of starters) {
      pending.push(start());
      const deadline = Date.now() + 8000;
      for (;;) {
        const waiting = await lockWaiters();
        if (waiting === pending.length) break;
        if (waiting > pending.length || Date.now() > deadline) {
          throw new Error('Expected ' + pending.length + ' owner lock waiters in order, saw ' + waiting);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  } finally {
    await holder.query('COMMIT');
  }
  const responses = await Promise.all(pending);
  for (const r of responses) expect(r.statusCode, r.body).toBeLessThan(500);
  return responses;
}
// Run a race test once per order: `first` is the request queued first.
const ORDERS = [['apply first', 'apply'], ['other first', 'other']];
const ordered = (first, applyStart, otherStart) =>
  (first === 'apply' ? [applyStart, otherStart] : [otherStart, applyStart]);

// --- generated schedules ---------------------------------------------------------------------
describe('generated schedules through PostgreSQL', () => {
  const SEEDS = Array.from({ length: Number(process.env.PLANNER_DB_CASES ?? 12) }, (_, i) => 0xDC026 + 7919 * i);
  const MINUTE = 60_000;

  it.each(SEEDS)('seed %i: proposal matches the domain planner and apply keeps every invariant', async seed => {
    const s = generateScenario(seed, { maxTasks: 8, days: 1, windowsOutsideBlocks: false });
    const inWindow = b => s.availability.some(w => w.start <= b.start && b.end <= w.end);
    s.blocks = s.blocks.filter(inWindow);
    await sql('UPDATE user_profiles SET planning_gap_minutes=$2 WHERE owner_id=$1', [a, s.gapMinutes]);
    for (const w of s.availability) {
      await request(a, 'POST', '/availability', 201, { start_at: iso(w.start, s.micros), end_at: iso(w.end, s.micros) });
    }
    // Map generated IDs to persisted UUIDs.
    const ids = new Map();
    for (const t of s.tasks) {
      const row = await task(t.quadrant, { duration_minutes: t.duration_minutes ?? undefined,
        due_at: t.due === null ? undefined : iso(t.due, s.micros) });
      await sql('UPDATE tasks SET created_at=$2 WHERE id=$1', [row.id, iso(t.created, s.micros)]);
      ids.set(t.id, row.id);
    }
    for (const b of s.blocks.filter(x => x.external)) {
      const row = await task(null, { duration_minutes: (b.end - b.start) / MINUTE });
      ids.set(b.task_id, row.id);
    }
    for (const b of s.blocks) {
      const { rows } = await sql(`INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source,locked)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [a, ids.get(b.task_id), iso(b.start, s.micros), iso(b.end, s.micros), b.source, b.locked]);
      ids.set(b.id, rows[0].id);
    }
    // Blocks of completed tasks still occupy time.
    for (const b of s.blocks.filter(x => x.external)) {
      await sql("UPDATE tasks SET status='completed',completed_at=now() WHERE id=$1", [ids.get(b.task_id)]);
    }
    // A second owner with overlapping times must stay invisible and untouched.
    const other = await newOwner();
    await window('08:00', '18:00', other);
    await task('Q1', {}, other);
    const otherBefore = await dump(other);

    const id = x => ids.get(x) ?? x;
    const mapped = plannerInput(s);
    const input = { ...mapped, now: new Date().toISOString(), replan_task_ids: mapped.replan_task_ids.map(id),
      tasks: mapped.tasks.map(t => ({ ...t, id: id(t.id) })),
      blocks: mapped.blocks.map(b => ({ ...b, id: id(b.id), task_id: id(b.task_id) })) };
    const proposal = await propose({ from: input.from, to: input.to, include_Q3: s.include_Q3,
      include_Q4: s.include_Q4, replan_task_ids: input.replan_task_ids });
    const expected = plan(input);
    expect(proposal.placements).toEqual(expected.placements);
    expect(proposal.unplaced).toEqual(expected.unplaced);
    expect(proposal.warnings).toEqual(expected.warnings);
    expect(proposal.unchanged_blocks.map(b => b.id).sort()).toEqual(expected.unchanged_blocks.map(b => b.id).sort());
    // Same inputs, same proposal.
    expect(JSON.stringify((await propose({ from: input.from, to: input.to, include_Q3: s.include_Q3,
      include_Q4: s.include_Q4, replan_task_ids: input.replan_task_ids })).placements))
      .toBe(JSON.stringify(proposal.placements));

    // The user may deselect placements; deselected moves keep their saved block.
    const rng = random(seed);
    const selected = proposal.placements.filter(() => rng.chance(0.75));
    const before = await blocks();
    const version = await scheduleVersion();
    const response = await apply(proposal, { selected_placement_ids: selected.map(p => p.id) });
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json();
    expect(result.blocks.map(b => [b.task_id, b.start_at, b.end_at]))
      .toEqual(selected.map(p => [p.task_id, p.start_at, p.end_at]));
    expect(await scheduleVersion()).toBe(version + (selected.length ? 1 : 0));
    const moved = new Set(selected.map(p => p.task_id));
    expect((await blocks()).filter(b => !moved.has(b.task_id))).toEqual(before.filter(b => !moved.has(b.task_id)));
    await assertSchedule(a, result.blocks.map(b => b.id));
    expect(await dump(other)).toEqual(otherBefore);
  });
});

// --- races -----------------------------------------------------------------------------------
describe('race harness across two API instances', () => {
  // Two Q1 tasks land at 08:00-08:30 and 08:40-09:10 inside 08:00-14:00.
  async function twoPlacements(setup = async () => {}) {
    await window('08:00', '14:00');
    await setup();
    const tasks = [await task(), await task()];
    const p = await propose();
    expect(p.placements.map(x => [x.start_at, x.end_at])).toEqual([[at('08:00'), at('08:30')], [at('08:40'), at('09:10')]]);
    return { p, tasks };
  }
  // The proposal committed alone: exactly its blocks, one record, one schedule step.
  async function expectApplied(p, version) {
    const rows = await blocks();
    for (const x of p.placements) expect(rows.find(b => b.task_id === x.task_id)).toMatchObject({ source: 'auto' });
    expect(await scheduleVersion()).toBe(version + 1);
    expect((await sql('SELECT count(*)::int AS n FROM execution_records WHERE owner_id=$1', [a])).rows[0].n).toBe(1);
  }

  it.each(ORDERS)('apply vs manual move into a placement slot (%s): exactly the first commits', async (_, first) => {
    let m, block;
    const { p } = await twoPlacements(async () => {
      m = await task(null);
      block = await manual(m, '12:00', '12:30');
    });
    const version = await scheduleVersion();
    const before = await dump();
    const [auto, move] = await race(ordered(first, () => apply(p, {}, 0), () => send(a, 'PATCH', '/schedule/' + block.id, {
      expected_version: block.version, expected_schedule_version: version, expected_task_version: m.version,
      ...slot('08:10', '08:40') }, 1))).then(r => (first === 'apply' ? r : [r[1], r[0]]));
    if (first === 'apply') {
      expect([auto.statusCode, move.statusCode, code(move)]).toEqual([200, 409, 'VERSION_CONFLICT']);
      await expectApplied(p, version);
      expect((await blocks()).find(b => b.id === block.id)).toMatchObject({ start: '12:00', end: '12:30' });
    } else {
      expect([move.statusCode, auto.statusCode, code(auto)]).toEqual([200, 409, 'STALE_PROPOSAL']);
      expect((await blocks()).map(b => [b.id, b.start])).toEqual([[block.id, '08:10']]);
      const after = await dump();
      expect(after.execution_records).toEqual(before.execution_records);
      expect(await scheduleVersion()).toBe(version + 1);
    }
    await assertSchedule(a, first === 'apply' ? auto.json().blocks.map(b => b.id) : []);
  });

  it.each(ORDERS)('apply vs duration growth of a scheduled task (%s): the loser keeps both original values', async (_, first) => {
    await window('08:00', '14:00');
    const m = await task(null);
    const block = await manual(m, '08:00', '08:30');
    await task();
    const p = await propose();
    expect(p.placements.map(x => x.start_at)).toEqual([at('08:40')]);
    const version = await scheduleVersion();
    const [auto, grow] = await race(ordered(first, () => apply(p, {}, 0),
      () => send(a, 'PATCH', '/tasks/' + m.id, { expected_version: m.version, duration_minutes: 60 }, 1)))
      .then(r => (first === 'apply' ? r : [r[1], r[0]]));
    const durations = async () => (await sql('SELECT duration_minutes,version::int AS version FROM tasks WHERE id=$1', [m.id])).rows[0];
    if (first === 'apply') {
      // 08:00-09:00 would overlap the applied 08:40 block: 409 and nothing changes.
      expect([auto.statusCode, grow.statusCode, code(grow)]).toEqual([200, 409, 'TIME_CONFLICT']);
      expect(await durations()).toEqual({ duration_minutes: 30, version: m.version });
      expect((await blocks()).find(b => b.id === block.id)).toMatchObject({ start: '08:00', end: '08:30', version: 1 });
      await expectApplied(p, version);
    } else {
      expect([grow.statusCode, auto.statusCode, code(auto)]).toEqual([200, 409, 'STALE_PROPOSAL']);
      expect(await durations()).toEqual({ duration_minutes: 60, version: m.version + 1 });
      expect(await blocks()).toMatchObject([{ id: block.id, start: '08:00', end: '09:00', version: 2 }]);
      expect(await scheduleVersion()).toBe(version + 1);
    }
    await assertSchedule(a);
  });

  it.each(ORDERS)('apply vs removing the availability window it uses (%s)', async (_, first) => {
    const { p } = await twoPlacements();
    const w = (await sql('SELECT id,version::int AS version FROM availability WHERE owner_id=$1', [a])).rows[0];
    const version = await scheduleVersion();
    const [auto, remove] = await race(ordered(first, () => apply(p, {}, 0),
      () => send(a, 'DELETE', '/availability/' + w.id + '?expected_version=' + w.version, undefined, 1)))
      .then(r => (first === 'apply' ? r : [r[1], r[0]]));
    if (first === 'apply') {
      expect([auto.statusCode, remove.statusCode, code(remove)]).toEqual([200, 409, 'TIME_CONFLICT']);
      await expectApplied(p, version);
    } else {
      expect([remove.statusCode, auto.statusCode, code(auto)]).toEqual([204, 409, 'STALE_PROPOSAL']);
      expect(await blocks()).toEqual([]);
    }
    await assertSchedule(a);
  });

  it.each(ORDERS)('two independently generated proposals (%s): only the first batch commits', async (_, first) => {
    const { p } = await twoPlacements();
    const q = await propose();
    expect(q.placements).toEqual(p.placements);
    const version = await scheduleVersion();
    // "apply" = proposal p queued first; "other" = proposal q queued first.
    const [rp, rq] = await race(ordered(first, () => apply(p, {}, 0), () => apply(q, {}, 1)))
      .then(r => (first === 'apply' ? r : [r[1], r[0]]));
    const [winner, loser, won] = first === 'apply' ? [rp, rq, p] : [rq, rp, q];
    expect([winner.statusCode, loser.statusCode, code(loser)]).toEqual([200, 409, 'STALE_PROPOSAL']);
    expect(winner.json().proposal_id).toBe(won.id);
    await expectApplied(won, version);
    expect(await blocks()).toHaveLength(2);
    await assertSchedule(a, winner.json().blocks.map(b => b.id));
  });

  it.each(ORDERS)('apply vs a confirmed schedule command for the same slot (%s)', async (_, first) => {
    const m = await task(null);
    const { p } = await twoPlacements();
    const version = await scheduleVersion();
    const d = await dbs[1].transaction(client => insertDraft(client, a, { intent: 'schedule', candidates: [],
      clarification_questions: [], payload: { task_id: m.id, expected_task_version: m.version,
        expected_schedule_version: version, ...slot('08:20', '08:50') } }));
    const [auto, confirm] = await race(ordered(first, () => apply(p, {}, 0),
      () => send(a, 'POST', '/commands/' + d.id + '/confirm', { expected_version: d.version, idempotency_key: 'cmd-' + d.id }, 1)))
      .then(r => (first === 'apply' ? r : [r[1], r[0]]));
    if (first === 'apply') {
      expect([auto.statusCode, confirm.statusCode, code(confirm)]).toEqual([200, 409, 'VERSION_CONFLICT']);
      await expectApplied(p, version);
      // The failed confirmation left its draft for review and wrote no record.
      expect((await sql('SELECT count(*)::int AS n FROM command_drafts WHERE id=$1', [d.id])).rows[0].n).toBe(1);
    } else {
      expect([confirm.statusCode, auto.statusCode, code(auto)]).toEqual([200, 409, 'STALE_PROPOSAL']);
      expect((await blocks()).map(b => [b.task_id, b.start, b.source])).toEqual([[m.id, '08:20', 'manual']]);
      expect(await scheduleVersion()).toBe(version + 1);
    }
    await assertSchedule(a);
  });

  it.each(ORDERS)('eight-way fan-out of retries and competing keys (%s) commits one batch', async (_, first) => {
    const { p } = await twoPlacements();
    const version = await scheduleVersion();
    // Four requests share key k-<id> (instance 0); four use their own key (instance 1).
    const shared = Array.from({ length: 4 }, () => () => apply(p, {}, 0));
    const competing = Array.from({ length: 4 }, (_, i) => () => apply(p, { idempotency_key: 'other-' + i }, 1));
    const starters = first === 'apply'
      ? shared.flatMap((s, i) => [s, competing[i]])
      : competing.flatMap((c, i) => [c, shared[i]]);
    const results = await race(starters);
    const ok = results.filter(r => r.statusCode === 200);
    for (const r of results.filter(r => r.statusCode !== 200)) expect([r.statusCode, code(r)]).toEqual([409, 'STALE_PROPOSAL']);
    // Shared key first: its four requests replay one result. A competing key first: it alone commits.
    expect(ok.length).toBe(first === 'apply' ? 4 : 1);
    expect(results[0].statusCode).toBe(200);
    for (const r of ok) expect(r.json()).toEqual(ok[0].json());
    await expectApplied(p, version);
    await assertSchedule(a, ok[0].json().blocks.map(b => b.id));
  });

  it('unsynchronized mixed writes never produce a conflicting commit', async () => {
    // No lock harness: requests interleave freely across both instances.
    for (let round = 0; round < 4; round++) {
      a = await newOwner();
      await window('08:00', '12:00');
      const spare = await window('13:00', '14:00');
      const m = await task(null);
      const block = await manual(m, '11:00', '11:30');
      const n = await task(null);
      await task(); await task('Q2');
      const p = await propose(), q = await propose();
      const version = await scheduleVersion();
      const responses = await Promise.all([
        apply(p, {}, 0), apply(q, {}, 1), apply(p, {}, 1),
        send(a, 'POST', '/schedule', { task_id: n.id, expected_task_version: n.version,
          expected_schedule_version: version, ...slot('08:15', '08:45') }, round % 2),
        send(a, 'PATCH', '/tasks/' + m.id, { expected_version: m.version, duration_minutes: 45 }, 1 - round % 2),
        send(a, 'DELETE', '/availability/' + spare.id + '?expected_version=' + spare.version, undefined, 0),
      ]);
      for (const r of responses) expect(r.statusCode, r.body).toBeLessThan(500);
      const applied = responses.slice(0, 3).filter(r => r.statusCode === 200).map(r => r.json());
      // At most one of the two proposals committed; retries of p replay it.
      expect(new Set(applied.map(r => r.proposal_id)).size).toBeLessThanOrEqual(1);
      const steps = new Set(applied.map(r => r.proposal_id)).size
        + [responses[3].statusCode === 201, responses[4].statusCode === 200, responses[5].statusCode === 204]
          .filter(Boolean).length;
      // Every committed write advanced the schedule exactly once; no lost or doubled update.
      expect(await scheduleVersion()).toBe(version + steps);
      expect((await sql('SELECT count(*)::int AS n FROM execution_records WHERE owner_id=$1', [a])).rows[0].n)
        .toBe(applied.length ? 1 : 0);
      if (responses[4].statusCode !== 200) {
        expect((await blocks()).find(b => b.id === block.id)).toMatchObject({ start: '11:00', end: '11:30' });
      }
      await assertSchedule(a, applied[0]?.blocks.map(b => b.id) ?? []);
    }
  });
});

// --- failed batches leave no trace -----------------------------------------------------------
describe('failed batches leave counts and versions unchanged', () => {
  // Five placements: 08:00, 08:40, 09:20, 10:00, 10:40.
  // One unclassified spare task stays unplaced so a perturbation can use it without
  // changing the open task set.
  let spare;
  async function five() {
    await window('08:00', '14:00');
    for (let i = 0; i < 5; i++) await task(i % 2 ? 'Q2' : 'Q1');
    spare = await task(null);
    const p = await propose();
    expect(p.placements).toHaveLength(5);
    return p;
  }
  const last = p => p.placements.at(-1);
  const timed = (p, when) => dbs[0].transaction(client => applyPlan(client, a, p.id, applyBody(p), () => new Date(when)));

  it.each([
    ['last placement now past its deadline', async p => sql('UPDATE tasks SET due_at=$2 WHERE id=$1',
      [last(p).task_id, last(p).start_at]), 'TIME_CONFLICT'],
    ['block inserted in the last slot without a version bump', async p => {
      await sql(`INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source,locked)
        VALUES ($1,$2,$3::timestamptz + interval '35 minutes',$3::timestamptz + interval '65 minutes','manual',true)`,
      [a, spare.id, last(p).start_at]);
    }, 'TIME_CONFLICT'],
    ['gap raised after the proposal', async () =>
      sql('UPDATE user_profiles SET planning_gap_minutes=11 WHERE owner_id=$1', [a]), 'TIME_CONFLICT'],
    ['window shrunk under the last placement', async p => sql(
      "UPDATE availability SET end_at=$2::timestamptz + interval '20 minutes' WHERE owner_id=$1",
      [a, last(p).start_at]), 'TIME_CONFLICT'],
    ['last task priority changed', async p => sql(
      "UPDATE classifications SET important=false,urgent=false,quadrant='Q4' WHERE task_id=$1", [last(p).task_id]),
    'STALE_PROPOSAL'],
    ['last task duration changed', async p => {
      const t = (await sql('SELECT version::int AS v FROM tasks WHERE id=$1', [last(p).task_id])).rows[0];
      await request(a, 'PATCH', '/tasks/' + last(p).task_id, 200, { expected_version: t.v, duration_minutes: 45 });
    }, 'STALE_PROPOSAL'],
    ['last task completed', async p => {
      const t = (await sql('SELECT version::int AS v FROM tasks WHERE id=$1', [last(p).task_id])).rows[0];
      await request(a, 'PATCH', '/tasks/' + last(p).task_id, 200, { expected_version: t.v, status: 'completed' });
    }, 'STALE_PROPOSAL'],
    ['new task created after the proposal', async () => task(), 'STALE_PROPOSAL'],
    ['new window added after the proposal', async () => window('15:00', '16:00'), 'STALE_PROPOSAL'],
  ])('%s', async (_, perturb, expected) => {
    const p = await five();
    await perturb(p);
    const before = await dump();
    const response = await apply(p);
    expect([response.statusCode, code(response)]).toEqual([409, expected]);
    expect(await dump()).toEqual(before);
    // The key stays unused: a fresh proposal applies with it.
    const fresh = await propose();
    const retry = await send(a, 'POST', applyPath(fresh), applyBody(fresh, { idempotency_key: 'k-' + p.id }));
    expect(retry.statusCode, retry.body).toBe(200);
    await assertSchedule(a, retry.json().blocks.map(b => b.id));
  });

  it('rejects requests that never reach the batch without any write', async () => {
    const p = await five();
    const other = await newOwner();
    const before = await dump();
    const cases = [
      [await send(other, 'POST', applyPath(p), applyBody(p)), 404, 'NOT_FOUND'],
      [await apply(p, { expected_version: p.version + 1 }), 409, 'VERSION_CONFLICT'],
      [await apply(p, { selected_placement_ids: [p.placements[0].id, randomUUID()] }), 422, 'VALIDATION_ERROR'],
      [await apply(p, { selected_placement_ids: [p.placements[0].id, p.placements[0].id] }), 422, 'VALIDATION_ERROR'],
    ];
    for (const [response, status, expected] of cases) expect([response.statusCode, code(response)]).toEqual([status, expected]);
    expect(await dump()).toEqual(before);
    await expect(timed(p, p.expires_at)).rejects.toMatchObject({ status: 409, code: 'EXPIRED_PROPOSAL' });
    expect(await dump()).toEqual(before);
  });

  it('rolls back every block when the final execution record cannot be written', async () => {
    const p = await five();
    const before = await dump();
    await sql("ALTER TABLE execution_records ADD CONSTRAINT dc026_block CHECK (idempotency_key <> 'k-" + p.id + "')");
    try {
      const response = await apply(p);
      // A CHECK violation maps to 422 (as in DC-022 test 15); the whole batch rolls back.
      expect(response.statusCode).toBe(422);
      expect(await dump()).toEqual(before);
      expect(counts(await dump()).schedule_blocks).toBe(0);
    } finally {
      await sql('ALTER TABLE execution_records DROP CONSTRAINT dc026_block');
    }
    const response = await apply(p);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().blocks).toHaveLength(5);
    await assertSchedule(a, response.json().blocks.map(b => b.id));
  });
});

// --- proposal expiry, duration changes and retries ---------------------------------------------
describe('expiry, duration changes and retries', () => {
  const timed = (p, when, key) => dbs[0].transaction(client =>
    applyPlan(client, a, p.id, applyBody(p, key ? { idempotency_key: key } : {}), () => new Date(when)));

  it('applies one millisecond before expiry, rejects at expiry and replays afterwards', async () => {
    await window('08:00', '14:00');
    await task();
    const p = await propose(), q = await propose();
    const expires = Date.parse(p.expires_at);
    await expect(timed(q, Date.parse(q.expires_at), 'late')).rejects.toMatchObject({ code: 'EXPIRED_PROPOSAL' });
    const result = await timed(p, expires - 1);
    expect(result.blocks).toHaveLength(1);
    // Replays never expire for the same key; a different key on the expired proposal still fails.
    expect(await timed(p, expires + 3_600_000)).toEqual(result);
    await expect(timed(p, expires + 3_600_000, 'new')).rejects.toMatchObject({ code: 'EXPIRED_PROPOSAL' });
  });

  it('resizes an applied block atomically only when the new length still fits', async () => {
    await window('08:00', '10:00');
    const tasks = [await task(), await task('Q2', { due_at: at('09:30') })];
    const p = await propose();
    const applied = (await apply(p)).json().blocks;
    expect(applied.map(b => [b.start_at, b.end_at])).toEqual([[at('08:00'), at('08:30')], [at('08:40'), at('09:10')]]);
    const version = async id => (await sql('SELECT version::int AS v FROM tasks WHERE id=$1', [id])).rows[0].v;
    // Each rejected growth keeps task, block and schedule version byte-identical.
    for (const [id, minutes, reason] of [[tasks[0].id, 45, 'overlap'], [tasks[1].id, 90, 'outside window'],
      [tasks[1].id, 55, 'after deadline']]) {
      const before = await dump();
      const response = await send(a, 'PATCH', '/tasks/' + id, { expected_version: await version(id), duration_minutes: minutes });
      expect([response.statusCode, code(response)], reason).toEqual([409, 'TIME_CONFLICT']);
      expect(await dump(), reason).toEqual(before);
    }
    // Shrinking fits: task and block change together with one schedule step.
    const schedule = await scheduleVersion();
    const response = await send(a, 'PATCH', '/tasks/' + tasks[0].id,
      { expected_version: await version(tasks[0].id), duration_minutes: 15 });
    expect(response.statusCode, response.body).toBe(200);
    expect((await blocks()).find(b => b.task_id === tasks[0].id)).toMatchObject({ start: '08:00', end: '08:15', version: 2 });
    expect(await scheduleVersion()).toBe(schedule + 1);
    await assertSchedule(a);
  });

  it('a duration change between proposal and apply rejects the whole batch, then a new plan uses it', async () => {
    await window('08:00', '14:00');
    const [first, second] = [await task(), await task()];
    const p = await propose();
    await request(a, 'PATCH', '/tasks/' + first.id, 200, { expected_version: first.version, duration_minutes: 60 });
    const before = await dump();
    const stale = await apply(p, { selected_placement_ids: [p.placements.find(x => x.task_id === second.id).id] });
    expect([stale.statusCode, code(stale)]).toEqual([409, 'STALE_PROPOSAL']);
    expect(await dump()).toEqual(before);
    const fresh = await propose();
    const result = (await apply(fresh)).json();
    expect(result.blocks.map(b => [b.task_id, b.start_at, b.end_at])).toEqual([
      [first.id, at('08:00'), at('09:00')], [second.id, at('09:10'), at('09:40')]]);
    await assertSchedule(a, result.blocks.map(b => b.id));
  });

  it('retries after a lost response, sent concurrently to both instances, replay without duplicates', async () => {
    await window('08:00', '14:00');
    await task(); await task();
    const p = await propose();
    const first = await apply(p, {}, 0);
    // The three retries run concurrently, which is stricter than one after another.
    const replays = await Promise.all([apply(p, {}, 1), apply(p, {}, 0), apply(p, {}, 1)]);
    for (const r of replays) expect(r.json()).toEqual(first.json());
    expect(await blocks()).toHaveLength(2);
    expect((await sql('SELECT count(*)::int AS n FROM execution_records WHERE owner_id=$1', [a])).rows[0].n).toBe(1);
  });
});
