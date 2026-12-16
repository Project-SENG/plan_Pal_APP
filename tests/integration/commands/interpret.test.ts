/**
 * DC-021 on PostgreSQL: POST /api/v1/commands/interpret through the real app,
 * real SQL and the DC-002 schema, with a fake interpreter (fixtures) and a
 * fixed clock. Proves every intent fixture produces its draft, that only
 * command_drafts rows are written, and that another owner's real task id is
 * never used. Needs DATABASE_URL (CI sets it; `npm run test:integration`).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '@plan-pal/contracts/validation';
import { createApp } from '../../../apps/api/src/app.js';
import { PostgresDatabase } from '../../../apps/api/src/database.js';
import type { InterpreterOutcome, InterpreterProvider, InterpreterRequest } from '../../../apps/api/src/modules/commands/provider.js';
import { FIXTURES, FOREIGN_TASK_ID, NOW, SCHEDULE_VERSION, TASKS, TIMEZONE, interpretation } from '../../fixtures/commands/intent-fixtures.js';

const OWNER = '30000000-0000-4000-8000-0000000000aa';
const OTHER = '30000000-0000-4000-8000-0000000000bb';
const NEWCOMER = '30000000-0000-4000-8000-0000000000cc';
const FREE = '30000000-0000-4000-8000-0000000000dd';
const tokens: Record<string, string> = { owner: OWNER, other: OTHER, newcomer: NEWCOMER, free: FREE };
const validator = createValidator(Ajv2020, formats) as { response(op: string, status: number, body: unknown): { valid: boolean; errors?: unknown } };

function databaseUrl() {
  const value = process.env.DATABASE_URL?.trim();
  if (!value) throw new Error('DATABASE_URL is required for integration tests.');
  return value;
}

class FakeInterpreter implements InterpreterProvider {
  calls: InterpreterRequest[] = [];
  next: InterpreterOutcome | null = null;
  async interpret(request: InterpreterRequest): Promise<InterpreterOutcome> {
    this.calls.push(request);
    if (this.next) { const outcome = this.next; this.next = null; return outcome; }
    const fixture = FIXTURES.find((f) => f.text === request.input);
    const model = fixture?.model ?? interpretation({ intent: 'complete_task', target: { title_phrase: request.input.replace(/^complete /i, '') } });
    return { kind: 'output', text: JSON.stringify(model) };
  }
}

const pool = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
const database = new PostgresDatabase(databaseUrl());
const provider = new FakeInterpreter();
const app = createApp({
  database,
  identity: { async verify(token) { const ownerId = tokens[token]; if (!ownerId) throw new Error('bad token'); return { ownerId, sessionId: `${token}-session` }; } },
  commands: { provider, model: 'test-model', allowedOwners: new Set([OWNER, OTHER, NEWCOMER]), now: () => NOW, perMinute: 10_000 }, // many fixtures from one owner at a frozen clock; the limit itself is tested in commands-route.test.ts
});
const interpret = (token: string, body: unknown) => app.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: { authorization: `Bearer ${token}` }, payload: body as object });

async function reset() {
  await pool.query('DELETE FROM user_profiles WHERE owner_id = ANY($1::uuid[])', [[OWNER, OTHER, NEWCOMER, FREE]]);
}
async function seed() {
  await pool.query('INSERT INTO user_profiles(owner_id, timezone, schedule_version) VALUES ($1, $2, $3), ($4, $2, 1)', [OWNER, TIMEZONE, SCHEDULE_VERSION, OTHER]);
  for (const task of TASKS) {
    await pool.query(`INSERT INTO tasks (id, owner_id, title, status, completed_at, duration_minutes, due_at, version)
      VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'completed' THEN now() END, $5, $6, $7)`,
      [task.id, OWNER, task.title, task.status, task.duration_minutes, task.due_at, task.version]);
    if (task.block) await pool.query(`INSERT INTO schedule_blocks (id, owner_id, task_id, start_at, end_at, source, locked, version)
      VALUES ($1, $2, $3, $4, $5, 'manual', true, $6)`, [task.block.id, OWNER, task.id, task.block.start_at, task.block.end_at, task.block.version]);
  }
  // Another owner's REAL task, with a title that also exists for OWNER.
  await pool.query(`INSERT INTO tasks (id, owner_id, title, duration_minutes) VALUES ($1, $2, 'Gym', 30)`, [FOREIGN_TASK_ID, OTHER]);
}
const snapshot = async () => ({
  tasks: (await pool.query('SELECT id, owner_id, title, notes, status, version, duration_minutes, due_at, updated_at, completed_at FROM tasks WHERE owner_id = ANY($1::uuid[]) ORDER BY id', [[OWNER, OTHER]])).rows,
  blocks: (await pool.query('SELECT id, task_id, start_at, end_at, version, locked FROM schedule_blocks WHERE owner_id = ANY($1::uuid[]) ORDER BY id', [[OWNER, OTHER]])).rows,
  profiles: (await pool.query('SELECT owner_id, version, schedule_version, context_version, timezone FROM user_profiles WHERE owner_id = ANY($1::uuid[]) ORDER BY owner_id', [[OWNER, OTHER]])).rows,
  plans: Number((await pool.query('SELECT count(*) FROM plan_proposals WHERE owner_id = ANY($1::uuid[])', [[OWNER, OTHER]])).rows[0].count),
  executions: Number((await pool.query('SELECT count(*) FROM execution_records WHERE owner_id = ANY($1::uuid[])', [[OWNER, OTHER]])).rows[0].count),
  classifications: (await pool.query('SELECT * FROM classifications WHERE owner_id = ANY($1::uuid[]) ORDER BY task_id', [[OWNER, OTHER]])).rows,
});
const drafts = async (owner: string) => (await pool.query(
  `SELECT id, intent, payload, candidates, clarification_questions, version, extract(epoch FROM expires_at - created_at) AS ttl FROM command_drafts WHERE owner_id = $1 ORDER BY created_at, id`, [owner])).rows;

beforeAll(async () => { await reset(); await seed(); await app.ready(); });
afterAll(async () => { await reset(); await app.close(); await pool.end(); });

describe('POST /api/v1/commands/interpret on PostgreSQL', () => {
  let before: Awaited<ReturnType<typeof snapshot>>;
  beforeAll(async () => { before = await snapshot(); });

  for (const fixture of FIXTURES) {
    it(`fixture: ${fixture.name}`, async () => {
      const response = await interpret('owner', { text: fixture.text, timezone_hint: 'America/New_York' }); // the hint never overrides the profile
      expect(response.statusCode, response.body).toBe(200);
      const draft = response.json();
      expect(validator.response('interpretCommand', 200, draft).valid).toBe(true);
      expect(draft.owner_id).toBe(OWNER);
      expect(draft.intent).toBe(fixture.expect.intent);
      expect(draft.payload).toEqual(fixture.expect.payload);
      expect(draft.candidates.map((c: { task_id: string }) => c.task_id)).toEqual(fixture.expect.candidateIds ?? []);
      if (fixture.expect.questionIds) expect(draft.clarification_questions.map((q: { id: string }) => q.id)).toEqual(fixture.expect.questionIds);
      expect(Date.parse(draft.expires_at) - Date.now()).toBeGreaterThan(9 * 60_000); // DB clock: ten-minute TTL
      const [stored] = (await drafts(OWNER)).filter((row) => row.id === draft.id);
      expect(stored).toMatchObject({ intent: draft.intent, payload: draft.payload, candidates: draft.candidates, clarification_questions: draft.clarification_questions, version: '1' });
      expect(Number(stored.ttl)).toBe(600);
    });
  }

  it('interpretation wrote nothing but drafts: tasks, blocks, profiles, plans, executions and classifications are unchanged', async () => {
    expect(await snapshot()).toEqual(before);
    expect(await drafts(OWNER)).toHaveLength(FIXTURES.length);
  });

  it('another owner\'s real task id is rejected and never stored', async () => {
    const response = await interpret('owner', { text: `Complete task ${FOREIGN_TASK_ID}` });
    expect(response.statusCode).toBe(200);
    expect(response.json().payload).toBeNull();
    expect(response.body).not.toContain(FOREIGN_TASK_ID);
    const rows = await pool.query('SELECT count(*) FROM command_drafts WHERE owner_id = $1 AND (payload::text LIKE $2 OR candidates::text LIKE $2)', [OWNER, `%${FOREIGN_TASK_ID}%`]);
    expect(Number(rows.rows[0].count)).toBe(0);
  });

  it('matching only sees the owner\'s tasks: "Gym" resolves to the owner\'s Gym, never the other owner\'s', async () => {
    const response = await interpret('owner', { text: 'complete gym' });
    expect(response.json().payload).toEqual({ task_id: TASKS[6]!.id, expected_task_version: 1 });
    const theirs = await interpret('other', { text: 'complete gym' });
    expect(theirs.json().payload).toEqual({ task_id: FOREIGN_TASK_ID, expected_task_version: 1 });
    expect(theirs.json().owner_id).toBe(OTHER);
  });

  it('the interpreter receives only the user\'s words and the rules: no date to count from, no time zone, no task ids or titles', async () => {
    for (const call of provider.calls) {
      expect(call.instructions).not.toMatch(/2026|Istanbul|now is/);
      expect(call.instructions + call.input).not.toContain(TASKS[0]!.id);
      expect(call.instructions).not.toContain('Write report');
    }
    expect(provider.calls.map((call) => call.input)).toContain(FIXTURES[0]!.text);
  });

  it('a new account without a profile still gets a draft: its empty profile is created on first use (as every DC-007/008 route does), UTC', async () => {
    const response = await interpret('newcomer', { text: 'Plan my week' });
    expect(response.statusCode).toBe(200);
    expect(response.json().payload).toEqual({ from: '2026-12-14T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' });
  });

  it('provider timeout and failure: 503, nothing stored', async () => {
    const count = (await drafts(OWNER)).length;
    provider.next = { kind: 'timeout' };
    expect((await interpret('owner', { text: 'Plan my week' })).statusCode).toBe(503);
    provider.next = { kind: 'error', httpStatus: 500 };
    expect((await interpret('owner', { text: 'Plan my week' })).statusCode).toBe(503);
    expect(await drafts(OWNER)).toHaveLength(count);
  });

  it('output that is not exactly the schema becomes a question, never a partial action', async () => {
    for (const next of [{ kind: 'output', text: '{"intent":"complete_task"}' }, { kind: 'output', text: 'not json' }, { kind: 'refusal' }] as InterpreterOutcome[]) {
      provider.next = next;
      const response = await interpret('owner', { text: 'Complete write report' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ intent: null, payload: null, candidates: [] });
      expect(response.json().clarification_questions).toHaveLength(1);
    }
  });

  it('Free (not funded): 429 before anything is read or sent', async () => {
    const calls = provider.calls.length;
    const response = await interpret('free', { text: 'Plan my week' });
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(provider.calls.length).toBe(calls);
    expect(await drafts(FREE)).toHaveLength(0);
  });
});
