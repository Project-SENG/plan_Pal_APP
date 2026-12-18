// DC-045: durable asynchronous classification, on real PostgreSQL with a scripted
// provider. No network and no AI calls. Each test starts with an empty queue.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { classifyEvidence } from '../../apps/api/src/modules/classification/adapter.ts';
import { classificationJobsConfig } from '../../apps/api/src/modules/jobs/config.ts';
import { claimJob, retryDelayMs } from '../../apps/api/src/modules/jobs/queue.ts';
import { purge, runJob, runNext } from '../../apps/api/src/modules/jobs/worker.ts';
import { AI_SHARING_DOCUMENT_VERSION } from '../../apps/api/src/modules/consent/consent.ts';
import { sampleQueue } from '../../apps/api/src/observability/gauges.ts';
import { configureLogging } from '../../apps/api/src/observability/log.ts';
import { FakeProvider, testConfig } from '../integration/classification/fakeProvider.ts';

const a = randomUUID(), b = randomUUID(), free = randomUUID(), silent = randomUUID(), sessionId = randomUUID();
const everyone = [a, b, free, silent];
const databaseName = 'planpal_dc045_' + randomUUID().replaceAll('-', '');
const jobsConfig = { allowedOwners: new Set([a, b, silent]) };
let admin, db, app, created;

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw new Error('A loopback database is required.');
  admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  url.pathname = '/' + databaseName;
  const migration = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: url.href }, windowsHide: true });
  expect(migration.status, String(migration.stderr)).toBe(0);
  db = new PostgresDatabase(url.href);
  app = createApp({ database: db, classification: { ...jobsConfig, limits: { maxAttempts: 3, perOwner: 4, total: 100 } },
    identity: { async verify(ownerId) {
      if (!everyone.includes(ownerId)) throw new Error('Unknown test identity.');
      return { ownerId, sessionId };
    } } });
});
beforeEach(async () => {
  await sql('DELETE FROM user_profiles');
  await sql('DELETE FROM consents');
  await sql('DELETE FROM account_deletion_receipts');
  for (const owner of everyone) await request(owner, 'GET', '/me', 200);
  for (const owner of [a, b, free]) await consent(owner, true); // `silent` is funded but never consented
});
afterAll(async () => {
  await app?.close();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin?.end();
});

// --- helpers ---------------------------------------------------------------------------------
async function sql(text, params) { return db.transaction(client => client.query(text, params)); }
async function send(owner, method, path, payload) {
  return app.inject({ method, url: '/api/v1' + path, headers: { authorization: 'Bearer ' + owner }, payload });
}
async function request(owner, method, path, status, payload) {
  const response = await send(owner, method, path, payload);
  expect(response.statusCode, method + ' ' + path + ' ' + response.body).toBe(status);
  return response.body ? response.json() : undefined;
}
const consent = (owner, on) => sql(`
  INSERT INTO consents(owner_id, ai_sharing, document_version, granted_at, revoked_at)
  VALUES ($1, $2, '${AI_SHARING_DOCUMENT_VERSION}', now(), CASE WHEN $2 THEN NULL ELSE now() END)
  ON CONFLICT (owner_id) DO UPDATE SET ai_sharing=$2, revoked_at=excluded.revoked_at, document_version=excluded.document_version`, [owner, on]);
const unknown = { value: 'unknown', quotes: [], reason: '' };
const output = { critical_obligation: unknown, explicit_low_impact: unknown, time_sensitive_consequence: unknown,
  goal_matches: [], date_mentions: [], duration_mentions: [], questions: [] };

/** A scripted provider. `during` runs while the "call" is in flight. */
function provider({ fail, during } = {}) {
  const seen = [];
  const fake = new FakeProvider(async () => {
    if (during) await during();
    if (fail) return { kind: 'error', code: fail, message: fail };
    return { kind: 'output', text: JSON.stringify(output), responseId: 'resp_fake' };
  });
  return { seen, extractEvidence: async input => { seen.push(input.task.title); return classifyEvidence(input, { provider: fake, config: testConfig }); } };
}
/** The adapter's own retryable failure, so the test does not depend on provider error codes. */
const outage = () => {
  const seen = [];
  return { seen, extractEvidence: async input => { seen.push(input.task.title); return { status: 'provider_error',
    error: { code: 'provider_error', contractCode: 'PROVIDER_UNAVAILABLE', message: 'down', retryable: true }, meta: { model: 'test-model' } }; } };
};
const worker = (p, extra = {}) => ({ database: db, config: jobsConfig, extractEvidence: p.extractEvidence, random: () => 0, ...extra });

const newTask = (owner, title = 'Study calculus') => request(owner, 'POST', '/tasks', 201, { title });
const jobs = async owner => (await sql('SELECT * FROM jobs WHERE owner_id=$1 ORDER BY created_at, id', [owner])).rows;
const classification = async id => (await sql('SELECT * FROM classifications WHERE task_id=$1', [id])).rows[0];
const historyCount = async id => (await sql('SELECT count(*)::int AS n FROM classification_history WHERE task_id=$1', [id])).rows[0].n;
const due = () => sql("UPDATE jobs SET available_at=now() WHERE state='queued'");
const expire = () => sql("UPDATE jobs SET lease_expires_at=now() - interval '1 second' WHERE state='running'");
const claim = () => db.transaction(client => claimJob(client, 60_000));

// --- admission ---------------------------------------------------------------------------------
describe('admission', () => {
  it('saves a paid consenting user\'s task and its job together, and shows it as pending', async () => {
    const task = await newTask(a);
    const [job] = await jobs(a);
    expect(job).toMatchObject({ kind: 'classification', state: 'queued', task_id: task.id, attempt: 0 });
    expect((await classification(task.id)).state).toBe('pending');
  });
  it('queues nothing for a free owner or an owner without consent, and still saves the task', async () => {
    for (const owner of [free, silent]) {
      const task = await newTask(owner);
      expect(await jobs(owner)).toEqual([]);
      expect((await classification(task.id)).state).toBe('manual_required');
    }
  });
  it('refuses an explicit request from a free or non-consenting owner', async () => {
    for (const [owner, status, code] of [[free, 429, 'QUOTA_EXHAUSTED'], [silent, 422, 'CONSENT_REQUIRED']]) {
      const task = await newTask(owner);
      const body = await request(owner, 'POST', `/tasks/${task.id}/classify`, status, { expected_version: task.version });
      expect(body.error.code).toBe(code);
      expect(await jobs(owner)).toEqual([]);
    }
  });
  it('returns the job already waiting instead of creating a second one', async () => {
    const task = await newTask(a);
    const first = await request(a, 'POST', `/tasks/${task.id}/classify`, 202, { expected_version: task.version });
    const again = await request(a, 'POST', `/tasks/${task.id}/classify`, 202, { expected_version: task.version });
    expect(again).toEqual(first);
    expect(first.status_url).toBe('/api/v1/jobs/' + first.job_id);
    expect(await jobs(a)).toHaveLength(1);
  });
  it('bounds how much one owner can have waiting', async () => {
    const tasks = [];
    for (let i = 0; i < 6; i++) tasks.push(await newTask(a, 'Task ' + i));
    expect(await jobs(a)).toHaveLength(4);
    expect((await classification(tasks[5].id)).state).toBe('manual_required'); // saved, just not queued
    await request(a, 'POST', `/tasks/${tasks[5].id}/classify`, 429, { expected_version: tasks[5].version });
  });
  it('rejects an old task version', async () => {
    const task = await newTask(a);
    await request(a, 'POST', `/tasks/${task.id}/classify`, 409, { expected_version: task.version + 1 });
  });
  it('is off unless enabled, and refuses to start half configured', () => {
    expect(classificationJobsConfig({})).toBeUndefined();
    expect(() => classificationJobsConfig({ CLASSIFICATION_ENABLED: 'true' })).toThrow(/CLASSIFICATION_ALLOWED_OWNERS/);
    expect(classificationJobsConfig({ CLASSIFICATION_ENABLED: 'true', CLASSIFICATION_ALLOWED_OWNERS: a }).allowedOwners.has(a)).toBe(true);
  });
});

// --- status and cancel -----------------------------------------------------------------------------
describe('status and cancellation', () => {
  it('reports progress and the result only to the owner', async () => {
    const task = await newTask(a);
    const [row] = await jobs(a);
    expect(await request(a, 'GET', '/jobs/' + row.id, 200)).toMatchObject({ state: 'queued', result: null, error: null });
    await request(b, 'GET', '/jobs/' + row.id, 404);
    await request(b, 'DELETE', '/jobs/' + row.id, 404);
    expect(await runNext(worker(provider()))).toBe('succeeded');
    const done = await request(a, 'GET', '/jobs/' + row.id, 200);
    expect(done).toMatchObject({ state: 'succeeded', error: null, result: { kind: 'classification', value: { task_id: task.id } } });
  });
  it('cancel stops a queued job before any provider call', async () => {
    const task = await newTask(a);
    const [row] = await jobs(a);
    expect((await request(a, 'DELETE', '/jobs/' + row.id, 200)).state).toBe('cancelled');
    const p = provider();
    expect(await runNext(worker(p))).toBeNull();
    expect(p.seen).toEqual([]);
    expect((await classification(task.id)).state).toBe('manual_required');
    expect((await request(a, 'DELETE', '/jobs/' + row.id, 200)).state).toBe('cancelled'); // repeat is safe
  });
  it('cancel during the provider call discards the answer', async () => {
    const task = await newTask(a);
    const [row] = await jobs(a);
    const p = provider({ during: () => request(a, 'DELETE', '/jobs/' + row.id, 200) });
    expect(await runNext(worker(p))).toBe('superseded');
    expect((await classification(task.id)).state).toBe('manual_required');
    expect((await jobs(a))[0]).toMatchObject({ state: 'cancelled', result: null });
    expect(await historyCount(task.id)).toBe(0);
  });
});

// --- crash and replay ----------------------------------------------------------------------------
describe('worker crash and replay', () => {
  it('a job abandoned by a dead worker runs again and produces one outcome; the old worker is refused', async () => {
    const task = await newTask(a);
    const dead = await claim(); // claimed, then the worker stops
    expect(await runNext(worker(provider()))).toBeNull(); // the lease still protects it
    await expire();
    expect(await runNext(worker(provider()))).toBe('succeeded');
    const [after] = await jobs(a);
    expect(after).toMatchObject({ state: 'succeeded', attempt: 2 });
    const zombie = provider();
    expect(await runJob(worker(zombie), dead)).toBe('superseded');
    expect(zombie.seen).toEqual([]);
    expect(await historyCount(task.id)).toBe(1);
    expect((await jobs(a))[0].version).toBe(after.version);
  });
  it('a slow worker that lost its lease mid-call cannot write a second result', async () => {
    const task = await newTask(a);
    const slow = provider({ during: async () => { await expire(); expect(await runNext(worker(provider()))).toBe('succeeded'); } });
    expect(await runNext(worker(slow))).toBe('superseded');
    expect(await historyCount(task.id)).toBe(1);
    expect(await jobs(a)).toHaveLength(1);
  });
  it('a worker that dies on every attempt ends in a visible failure', async () => {
    const task = await newTask(a);
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Stand in for the reaper between attempts.
      await db.transaction(async client => client.query("UPDATE jobs SET state='queued', lease_token=NULL, lease_expires_at=NULL WHERE state='running'"));
      expect((await claim()).attempt).toBe(attempt);
      if (attempt < 3) continue;
      await expire();
    }
    const p = provider();
    expect(await runNext(worker(p))).toBeNull();
    expect(p.seen).toEqual([]);
    expect((await jobs(a))[0]).toMatchObject({ state: 'failed', attempt: 3, error: { error: { code: 'INTERNAL_ERROR' } } });
    expect((await classification(task.id)).state).toBe('failed');
  });
});

// --- stale context ---------------------------------------------------------------------------------
describe('stale results never overwrite newer state', () => {
  it('drops the answer when the goals change during the call, then runs again with the new context', async () => {
    const task = await newTask(a);
    let changed = false;
    const p = provider({ during: async () => {
      if (changed) return; changed = true;
      const me = await request(a, 'GET', '/me', 200);
      await request(a, 'PATCH', '/me', 200, { expected_version: me.version, timezone: 'UTC',
        goals: [{ id: randomUUID(), title: 'A new goal', description: null, active: true }] });
    } });
    expect(await runNext(worker(p))).toBe('superseded');
    expect((await classification(task.id)).state).toBe('pending');
    expect(await historyCount(task.id)).toBe(0);
    expect(await runNext(worker(p))).toBe('succeeded');
    const [job] = await jobs(a);
    const me = await request(a, 'GET', '/me', 200);
    expect(job.result.value.context_version).toBe(me.context_version);
    expect(Number(job.context_version)).toBe(me.context_version);
    expect(await historyCount(task.id)).toBe(1);
  });
  it('replaces the job when the text is edited during the call', async () => {
    const task = await newTask(a);
    let edited = false;
    const p = provider({ during: async () => {
      if (edited) return; edited = true;
      await request(a, 'PATCH', '/tasks/' + task.id, 200, { expected_version: task.version, title: 'Study linear algebra' });
    } });
    expect(await runNext(worker(p))).toBe('superseded');
    expect((await jobs(a)).map(job => job.state)).toEqual(['cancelled', 'queued']);
    expect(await runNext(worker(p))).toBe('succeeded');
    expect(p.seen).toEqual(['Study calculus', 'Study linear algebra']);
    expect(await historyCount(task.id)).toBe(1);
  });
  it('keeps a manual priority chosen while the call was running', async () => {
    const task = await newTask(a);
    let chosen = false;
    const p = provider({ during: async () => {
      if (chosen) return; chosen = true;
      await request(a, 'PATCH', `/tasks/${task.id}/priority`, 200, { expected_version: task.version, important: true, urgent: true });
    } });
    expect(await runNext(worker(p))).toBe('superseded');
    expect((await classification(task.id)).quadrant).toBe('Q1');
    await runNext(worker(p));
    expect(await classification(task.id)).toMatchObject({ quadrant: 'Q1', important_lock: true, urgent_lock: true });
    expect(p.seen).toHaveLength(1); // both dimensions locked: nothing more is sent
  });
});

// --- consent and deletion --------------------------------------------------------------------------
describe('a job never starts after consent is revoked or the account is deleted', () => {
  it('DC-041: a grant for an older notice queues nothing and refuses an explicit request', async () => {
    await sql("UPDATE consents SET document_version='ai-sharing-old' WHERE owner_id=$1", [a]);
    const task = await newTask(a);
    expect(await jobs(a)).toEqual([]);
    const body = await request(a, 'POST', `/tasks/${task.id}/classify`, 422, { expected_version: task.version });
    expect(body.error.code).toBe('CONSENT_REQUIRED');
  });
  it('DC-041: turning AI processing off cancels the waiting jobs at once, without any worker', async () => {
    const task = await newTask(a);
    expect((await jobs(a))[0].state).toBe('queued');
    const current = await request(a, 'GET', '/consents', 200);
    await request(a, 'PATCH', '/consents', 200, { expected_version: current.version, ai_sharing: false, document_version: AI_SHARING_DOCUMENT_VERSION });
    expect((await jobs(a))[0].state).toBe('cancelled');
    const seen = provider();
    expect(await runNext(worker(seen))).toBeNull();
    expect(seen.seen).toEqual([]);
    expect(task.id).toBeTruthy();
  });

  it('revoked consent: cancelled, nothing sent', async () => {
    const task = await newTask(a);
    await consent(a, false);
    const p = provider();
    expect(await runNext(worker(p))).toBe('cancelled');
    expect(p.seen).toEqual([]);
    expect((await classification(task.id)).state).toBe('manual_required');
  });
  it('consent revoked during the call: the answer is not saved', async () => {
    const task = await newTask(a);
    expect(await runNext(worker(provider({ during: () => consent(a, false) })))).toBe('cancelled');
    expect((await classification(task.id)).state).toBe('manual_required');
    expect((await jobs(a))[0]).toMatchObject({ state: 'cancelled', result: null });
    expect(await historyCount(task.id)).toBe(0);
  });
  it('funding withdrawn: cancelled, nothing sent', async () => {
    await newTask(a);
    const p = provider();
    expect(await runNext(worker(p, { config: { allowedOwners: new Set([b]) } }))).toBe('cancelled');
    expect(p.seen).toEqual([]);
  });
  it('account deletion requested: cancelled, nothing sent', async () => {
    await newTask(a);
    await sql("INSERT INTO account_deletion_receipts(receipt_id, owner_id, state) VALUES ($1,$2,'requested')", [randomUUID(), a]);
    const p = provider();
    expect(await runNext(worker(p))).toBe('cancelled');
    expect(p.seen).toEqual([]);
  });
  it('deleted account: the job is gone and a held lease cannot bring the profile back', async () => {
    await newTask(a);
    const lease = await claim();
    await sql('DELETE FROM user_profiles WHERE owner_id=$1', [a]);
    const p = provider();
    expect(await runJob(worker(p), lease)).toBe('superseded');
    expect(await runNext(worker(p))).toBeNull();
    expect(p.seen).toEqual([]);
    expect((await sql('SELECT 1 FROM user_profiles WHERE owner_id=$1', [a])).rowCount).toBe(0);
  });
  it('a task left pending by an outside cancellation is settled by maintenance', async () => {
    const task = await newTask(a);
    await sql("UPDATE jobs SET state='cancelled' WHERE owner_id=$1", [a]); // what DC-041 revocation does
    await purge(db);
    expect((await classification(task.id)).state).toBe('manual_required');
  });
});

// --- outage, retries, fairness ---------------------------------------------------------------------
describe('provider outage', () => {
  it('backs off with growing delays, then fails visibly after the last attempt', async () => {
    const task = await newTask(a);
    const down = outage();
    for (const [attempt, seconds] of [[1, 15], [2, 60]]) {
      expect(await runNext(worker(down))).toBe('retry');
      const [job] = await jobs(a);
      expect(job).toMatchObject({ state: 'queued', attempt });
      expect((job.available_at - job.updated_at) / 1000).toBeCloseTo(seconds, 0);
      expect(await runNext(worker(down))).toBeNull(); // not before its time
      await due();
    }
    expect(await runNext(worker(down))).toBe('failed');
    const [job] = await jobs(a);
    expect(await request(a, 'GET', '/jobs/' + job.id, 200)).toMatchObject({ state: 'failed', attempt: 3, result: null,
      error: { error: { code: 'PROVIDER_UNAVAILABLE' } } });
    expect(await classification(task.id)).toMatchObject({ state: 'failed', quadrant: null });
    await due();
    expect(await runNext(worker(down))).toBeNull(); // dead-lettered: never retried
    expect(down.seen).toHaveLength(3);
  });
  it('keeps the previous priority when re-classification fails', async () => {
    const task = await newTask(a);
    await runNext(worker(provider()));
    await sql("UPDATE classifications SET state='classified', important=true, urgent=false, quadrant='Q2', source='evidence_policy', classified_at=now() WHERE task_id=$1", [task.id]);
    const version = (await request(a, 'GET', '/tasks/' + task.id, 200)).task.version;
    await request(a, 'POST', `/tasks/${task.id}/classify`, 202, { expected_version: version });
    const down = outage();
    for (let i = 0; i < 3; i++) { await runNext(worker(down)); await due(); }
    expect((await jobs(a)).at(-1).state).toBe('failed');
    expect(await classification(task.id)).toMatchObject({ state: 'classified', quadrant: 'Q2' });
  });
  it('drains a backlog in turns, so one owner cannot hold back another', async () => {
    for (let i = 0; i < 4; i++) await newTask(a, 'a' + i);
    for (let i = 0; i < 2; i++) await newTask(b, 'b' + i);
    const p = provider();
    for (let i = 0; i < 6; i++) expect(await runNext(worker(p))).toBe('succeeded');
    expect(p.seen).toEqual(['a0', 'b0', 'a1', 'b1', 'a2', 'a3']);
  });
  it('runs one job per owner at a time and never hands a job to two workers', async () => {
    await newTask(a, 'a0'); await newTask(a, 'a1'); await newTask(b, 'b0');
    const leases = await Promise.all([claim(), claim(), claim(), claim()]);
    const held = leases.filter(Boolean);
    expect(held.map(lease => lease.owner_id).sort()).toEqual([a, b].sort());
    expect(new Set(held.map(lease => lease.id)).size).toBe(2);
  });
  it('delays stay within their bounds', () => {
    expect([1, 2, 3, 4, 9].map(n => retryDelayMs(n, () => 1))).toEqual([30_000, 120_000, 480_000, 900_000, 900_000]);
    expect(retryDelayMs(1, () => 0)).toBe(15_000);
  });
});

// --- DC-047 tracing and queue metrics ------------------------------------------------------------------
it('carries the client request ID from the API into the job and the worker log, without task text', async () => {
  const lines = [];
  configureLogging({ service: 'test', sink: line => lines.push(line), environment: 'test' });
  try {
    const traceId = randomUUID();
    const response = await app.inject({ method: 'POST', url: '/api/v1/tasks', payload: { title: 'Very private title' },
      headers: { authorization: 'Bearer ' + a, 'x-request-id': traceId } });
    expect(response.statusCode).toBe(201);
    expect((await jobs(a))[0].trace_id).toBe(traceId);
    await sampleQueue(db);
    await runNext(worker(provider()));
    const events = lines.map(line => JSON.parse(line));
    expect(events.find(e => e.event === 'request')).toMatchObject({ trace_id: traceId, route: '/api/v1/tasks' });
    expect(events.find(e => e.event === 'job')).toMatchObject({ trace_id: traceId, outcome: 'succeeded', JobsFinished: 1 });
    expect(events.find(e => e.event === 'queue')).toMatchObject({ QueueDepth: 1, DeadLetterJobs: 0 });
    expect(lines.join()).not.toContain('Very private title');
  } finally { configureLogging({ service: 'test', sink: null }); }
});

it('removes finished jobs after 30 days', async () => {
  await newTask(a);
  await runNext(worker(provider()));
  expect(await purge(db)).toBe(0);
  await sql("UPDATE jobs SET updated_at=now() - interval '31 days'");
  expect(await purge(db)).toBe(1);
  expect(await jobs(a)).toEqual([]);
});

// --- review queue (DC-048) -------------------------------------------------------------------------
describe('review queue', () => {
  const quotaError = { error: { code: 'QUOTA_EXHAUSTED', message: 'Your daily AI quota is used up.', requestId: 'test-request' } };
  const hold = id => sql(`UPDATE jobs SET state='held', error=$2::jsonb, lease_token=NULL, lease_expires_at=NULL, updated_at=now() WHERE id=$1`, [id, JSON.stringify(quotaError)]);
  const heldJobs = async owner => (await jobs(owner)).filter(job => job.state === 'held');

  it('dismissing a held job clears its error and settles the task to manual priority', async () => {
    const task = await newTask(a);
    const [row] = await jobs(a);
    await hold(row.id);
    expect(await request(a, 'DELETE', '/jobs/' + row.id, 200)).toMatchObject({ state: 'cancelled', error: null });
    expect((await classification(task.id)).state).toBe('manual_required');
  });
  it('dismissing an old held job does not settle a task that still has a job waiting', async () => {
    const task = await newTask(a);
    const [queued] = await jobs(a);
    await sql(`INSERT INTO jobs(owner_id, kind, state, task_id, source_version, context_version, max_attempts, error)
      SELECT owner_id, kind, 'held', task_id, source_version, context_version, max_attempts, $2::jsonb FROM jobs WHERE id=$1`,
    [queued.id, JSON.stringify(quotaError)]);
    const [held] = await heldJobs(a);
    await request(a, 'DELETE', '/jobs/' + held.id, 200);
    expect((await classification(task.id)).state).toBe('pending');
    expect((await request(a, 'GET', '/jobs/' + queued.id, 200)).state).toBe('queued');
  });
  it('a new request replaces the older held job for the same task', async () => {
    const task = await newTask(a);
    const [row] = await jobs(a);
    await hold(row.id);
    const queued = await request(a, 'POST', `/tasks/${task.id}/classify`, 202, { expected_version: task.version });
    expect(queued.job_id).not.toBe(row.id);
    expect(await heldJobs(a)).toEqual([]);
    expect(await request(a, 'GET', '/jobs/' + row.id, 200)).toMatchObject({ state: 'cancelled', error: null });
  });
  it('held jobs count against the owner limit', async () => {
    for (let i = 0; i < 4; i++) await newTask(a, 'Task ' + i);
    await hold((await jobs(a))[0].id);
    const late = await newTask(a, 'Late task');
    expect(await jobs(a)).toHaveLength(4); // the held job still counts, so the new task gets no job
    expect(await heldJobs(a)).toHaveLength(1);
    await request(a, 'POST', `/tasks/${late.id}/classify`, 429, { expected_version: late.version });
  });
  it('lists held jobs with their task title, and says when the list is cut short', async () => {
    const task = await newTask(a);
    await sql(`INSERT INTO jobs(owner_id, kind, state, task_id, source_version, context_version, max_attempts, error)
      SELECT $1, 'classification', 'held', $2, 1, 1, 3, $3::jsonb FROM generate_series(1, 51)`, [a, task.id, JSON.stringify(quotaError)]);
    const page = await request(a, 'GET', '/jobs/review', 200);
    expect(page.items).toHaveLength(50);
    expect(page.truncated).toBe(true);
    expect(page.items[0]).toMatchObject({ state: 'held', task_title: 'Study calculus' });
  });
  it('keeps held jobs past the retention window until the owner acts on them', async () => {
    await newTask(a);
    const [row] = await jobs(a);
    await hold(row.id);
    await sql("UPDATE jobs SET updated_at=now() - interval '31 days'");
    expect(await purge(db)).toBe(0);
    expect(await heldJobs(a)).toHaveLength(1);
  });
});
