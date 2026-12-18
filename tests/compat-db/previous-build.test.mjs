/**
 * DC-051 on real PostgreSQL (a disposable database created and dropped by this suite):
 * the previous supported build's requests keep working against the CURRENT API after the migrations.
 *   1. replay after every repository migration (the build sends X-Plan-Pal-Client and the contract header);
 *   2. replay again after an EXPAND migration (new nullable column, new table): same statuses, same fields;
 *   3. the same replay must FAIL after a CONTRACT migration (dropped column), proving the replay would catch a break; a new column
 *      on a whole-row-serialized table (tasks) is a recorded hazard that the migration lint refuses;
 *   4. the minimum-version policy stops the replay with 426 before any data is touched, and a blocked build likewise;
 *   5. the server switch turns off one feature while the replay's other requests keep working.
 * Every response is checked for status and for the fields the previous build reads (tests/compat/previous-build/client-reads.json).
 * Needs DATABASE_URL on loopback and `npm run build` (the npm script builds the API first).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { readClientPolicy } from '../../apps/api/src/modules/compat/policy.ts';
import { AI_SHARING_DOCUMENT_VERSION } from '../../apps/api/src/modules/consent/consent.ts';
import { checkReadsAgainstValue, lintMigration } from '../../scripts/compat/lib.mjs';
import { interpretation } from '../fixtures/commands/intent-fixtures.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const profile = JSON.parse(readFileSync(new URL('../compat/previous-build/client-reads.json', import.meta.url), 'utf8'));
const databaseName = `planpal_dc051_${randomBytes(8).toString('hex')}`;
const BUILD = { 'x-plan-pal-client': 'ios/0.1.0/1', 'x-plan-pal-api-contract': '1' }; // what mobile 0.1.0 sends once this change ships
let admin, databaseUrl, created = false;
const closers = [];

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('A loopback DATABASE_URL is required.');
  admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  url.pathname = `/${databaseName}`;
  databaseUrl = url.href;
  const migration = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, encoding: 'utf8', windowsHide: true });
  expect(migration.status, 'migrations must succeed').toBe(0);
});
afterAll(async () => {
  while (closers.length) await closers.pop()();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin?.end();
});

/** The assistant provider is a stand-in: it always understands "create a task". No network, no provider key. */
const provider = { async interpret() {
  return { kind: 'output', text: JSON.stringify(interpretation({ intent: 'create_task', changes: { title: 'Prepare slides', duration_minutes: 45 } })) };
} };

function build(env = {}) {
  const database = new PostgresDatabase(databaseUrl);
  const app = createApp({
    database, clientPolicy: readClientPolicy(env),
    identity: { async verify(token) {
      if (!/^[0-9a-f-]{36}$/.test(token)) throw new Error('unknown test identity');
      return { ownerId: token, sessionId: '90000000-0000-4000-8000-000000000051' };
    } },
    commands: { provider, model: 'test-model', allowedOwners: { has: () => true }, perMinute: 1000 },
  });
  closers.push(() => app.close());
  return app;
}
const sql = async (text) => {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try { return (await client.query(text)).rows; } finally { await client.end(); }
};

/**
 * What the previous build does, in the order a person does it. Returns the operations it exercised.
 * Each call asserts the status and the response fields the build reads.
 */
async function replay(app, headers = BUILD) {
  const owner = randomUUID();
  const seen = new Set();
  const call = async (operationId, method, url, payload, status = profile.operations[operationId]?.status) => {
    const response = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}`, ...headers }, ...(payload === undefined ? {} : { payload }) });
    expect(response.statusCode, `${operationId} ${method} ${url} -> ${response.body}`).toBe(status);
    seen.add(operationId);
    const body = response.body ? response.json() : null;
    if (status < 300 && body && profile.operations[operationId]) expect(checkReadsAgainstValue(profile.operations[operationId].reads, body, operationId), operationId).toEqual([]);
    return body;
  };
  const day = '2099-01-07';
  const range = { from: `${day}T08:00:00.000Z`, to: `${day}T15:00:00.000Z` };

  await call('getMe', 'GET', '/me');
  // tasks: create, patch with expected_version, set priority, list, read, delete
  const created = await call('createTask', 'POST', '/tasks', { title: 'Replay task', duration_minutes: 30 });
  const patched = await call('patchTask', 'PATCH', `/tasks/${created.id}`, { expected_version: created.version, notes: 'Edited' });
  expect(patched.version).toBe(created.version + 1);
  await call('patchPriority', 'PATCH', `/tasks/${created.id}/priority`, { expected_version: patched.version, quadrant: 'Q1' });
  const page = await call('listTasks', 'GET', '/tasks?status=open&limit=50');
  expect(page.items.map((item) => item.id)).toContain(created.id);
  const detail = await call('getTask', 'GET', `/tasks/${created.id}`);
  expect(detail.task.notes).toBe('Edited');
  await call('patchTask', 'PATCH', `/tasks/${created.id}`, { expected_version: 1, notes: 'Stale' }, 409); // a stale write is still a 409
  // schedule: availability, plan proposal, idempotent apply, manual block, read
  await call('createAvailability', 'POST', '/availability', { start_at: `${day}T08:00:00.000Z`, end_at: `${day}T14:00:00.000Z` }, 201);
  const proposal = await call('createPlan', 'POST', '/plans', { ...range, include_Q3: false, include_Q4: false, replan_task_ids: [] });
  expect(proposal.placements.length).toBeGreaterThan(0);
  const apply = { expected_version: proposal.version, selected_placement_ids: proposal.placements.map((placement) => placement.id), idempotency_key: `compat-${owner}` };
  const applied = await call('applyPlan', 'POST', `/plans/${proposal.id}/apply`, apply);
  expect(await call('applyPlan', 'POST', `/plans/${proposal.id}/apply`, apply)).toEqual(applied); // DC-017 replay
  const other = await call('createTask', 'POST', '/tasks', { title: 'Second task', duration_minutes: 30 });
  const schedule = await call('getSchedule', 'GET', `/schedule?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`);
  expect(schedule.items.length).toBe(1);
  await call('createBlock', 'POST', '/schedule', { task_id: other.id, start_at: `${day}T12:00:00.000Z`, end_at: `${day}T12:30:00.000Z`, expected_task_version: other.version, expected_schedule_version: schedule.schedule_version });
  // consent, then the assistant: interpret, edit the draft, confirm twice with one key
  const consent = await call('getConsent', 'GET', '/consents');
  expect(consent.ai_sharing).toBe(false);
  await call('patchConsent', 'PATCH', '/consents', { expected_version: consent.version, ai_sharing: true, document_version: AI_SHARING_DOCUMENT_VERSION });
  const draft = await call('interpretCommand', 'POST', '/commands/interpret', { text: 'Add Prepare slides for 45 minutes', timezone_hint: 'Europe/Istanbul' });
  const edited = await call('patchCommand', 'PATCH', `/commands/${draft.id}`, { expected_version: draft.version, edited_payload: { title: 'Prepare revised slides' } });
  const confirm = { expected_version: edited.version, idempotency_key: `compat-confirm-${owner}` };
  const result = await call('confirmCommand', 'POST', `/commands/${edited.id}/confirm`, confirm);
  expect(result).toMatchObject({ kind: 'task', value: { title: 'Prepare revised slides' } });
  expect(await call('confirmCommand', 'POST', `/commands/${edited.id}/confirm`, confirm)).toEqual(result); // DC-022 replay
  const fresh = await call('getTask', 'GET', `/tasks/${created.id}`);
  await call('deleteTask', 'DELETE', `/tasks/${created.id}?expected_version=${fresh.task.version}`);
  await call('getTask', 'GET', `/tasks/${created.id}`, undefined, 404);
  return seen;
}

describe('the previous supported build against the current API and migrations', () => {
  it('01 replays every call the build makes after all repository migrations', async () => {
    const seen = await replay(build());
    // Every operation the build reads must have been exercised, apart from the web-only getMe path that is also called above.
    const unexercised = Object.keys(profile.operations).filter((id) => !seen.has(id));
    expect(unexercised).toEqual([]);
  });

  it('02 a build that predates the version header (or the web) works the same', async () => {
    await replay(build(), {});
  });

  it('03 still works after an EXPAND migration (new nullable column, new table)', async () => {
    const migration = 'ALTER TABLE execution_records ADD COLUMN dc051_probe text;\nCREATE TABLE dc051_probe_labels (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid REFERENCES tasks(id) ON DELETE CASCADE, label text);';
    expect(lintMigration('009_probe.sql', migration)).toEqual([]);
    await sql(migration);
    const seen = await replay(build());
    expect(Object.keys(profile.operations).filter((id) => !seen.has(id))).toEqual([]);
  });

  it('04 a minimum-version raise answers 426 before any data is touched, then the policy endpoint explains it', async () => {
    const app = build({ CLIENT_MIN_VERSION_IOS: '0.2.0', CLIENT_STORE_URL_IOS: 'https://store.example/plan-pal' });
    const before = await sql('SELECT count(*)::int AS n FROM tasks');
    const owner = randomUUID();
    const refused = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: `Bearer ${owner}`, ...BUILD }, payload: { title: 'Must not be saved' } });
    expect(refused.statusCode).toBe(426);
    expect(refused.json().error).toMatchObject({ code: 'UPGRADE_REQUIRED', minimum_version: '0.2.0', update_url: 'https://store.example/plan-pal' });
    expect(await sql('SELECT count(*)::int AS n FROM tasks')).toEqual(before);
    const policy = await app.inject({ method: 'GET', url: '/api/v1/client-policy', headers: BUILD });
    expect(policy.json().client).toEqual({ status: 'update_required' });
    await replay(app, {}); // a client without the header (web) is unaffected by the raise
  });

  it('05 a blocked build is refused while every other build keeps working; a feature switch disables one feature only', async () => {
    const blocked = build({ CLIENT_BLOCKED_BUILDS: 'ios/0.1.0/1' });
    const owner = randomUUID();
    const refused = await blocked.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${owner}`, ...BUILD } });
    expect(refused.statusCode).toBe(426);
    expect(refused.json().error.reason).toBe('blocked_build');
    await replay(blocked, { ...BUILD, 'x-plan-pal-client': 'ios/0.1.0/2' }); // the fixed build
    const off = build({ FEATURE_FLAGS: 'command_assistant=off' });
    await expect(replay(off)).rejects.toThrow(/interpretCommand.*503/s);
    const manual = await off.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: `Bearer ${randomUUID()}`, ...BUILD }, payload: { title: 'Manual entry still works' } });
    expect(manual.statusCode).toBe(201);
  });

  it('06 KNOWN HAZARD: a new column on a table the API serializes whole breaks reads, so the lint refuses it without a serializer change', async () => {
    const migration = 'ALTER TABLE tasks ADD COLUMN dc051_probe text;';
    expect(lintMigration('009_hazard.sql', migration)).toHaveLength(1);
    await sql(migration);
    try { await expect(replay(build())).rejects.toThrow(/createTask.*500/s); }
    finally { await sql('ALTER TABLE tasks DROP COLUMN dc051_probe;'); }
    await replay(build()); // restored
  });

  it('07 FAILS after a CONTRACT migration, so a green replay is evidence', async () => {
    const migration = 'ALTER TABLE tasks DROP COLUMN notes CASCADE;';
    expect(lintMigration('009_contract.sql', migration)).toHaveLength(1); // the lint refuses it too
    await sql(migration);
    await expect(replay(build())).rejects.toThrow();
  });
});
