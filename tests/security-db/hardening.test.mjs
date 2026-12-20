/**
 * DC-029 on real PostgreSQL (a disposable database created and dropped by this suite):
 *   1. a provider outage, or a hung provider call, never blocks manual CRUD
 *   2. foreign resource IDs (path and body, every contract {id} route) answer exactly like IDs that do not exist
 *   3. auth expiry, revocation and outage fail safe on write routes, with no write
 *   4. the BUILT API process, with loopback Supabase/OpenAI stand-ins, logs no task text,
 *      search text, command text, transcript, audio or token, and retries one transient provider failure
 * Needs DATABASE_URL on loopback and `npm run build` (the npm script builds the API first).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { SupabaseIdentity } from '../../apps/api/src/modules/identity/auth.ts';
import { insertDraft } from '../../apps/api/src/modules/commands/store.ts';
import { AI_SHARING_DOCUMENT_VERSION } from '../../apps/api/src/modules/consent/consent.ts';
import { operations, schemas } from '../../packages/contracts/src/definitions.mjs';
import { multipart, wav, wavWithMarker } from '../fixtures/security/audio.ts';
import { fakeOpenAI, fakeSupabase } from '../fixtures/security/fakes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const databaseName = `planpal_dc029_${randomBytes(8).toString('hex')}`;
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

/** In-process app on the disposable database. Tokens are owner ids (test identity). */
function inProcess(extra = {}) {
  const database = new PostgresDatabase(databaseUrl);
  const app = createApp({ database, identity: { async verify(token) {
    if (!/^[0-9a-f-]{36}$/.test(token)) throw new Error('unknown test identity');
    return { ownerId: token, sessionId: '90000000-0000-4000-8000-000000000029' };
  } }, ...extra });
  closers.push(() => app.close());
  return { app, database };
}
const call = (app, owner, method, path, payload, headers = {}) =>
  app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${owner}`, ...headers }, ...(payload === undefined ? {} : { payload }) });
async function ok(app, owner, method, path, status, payload) {
  const response = await call(app, owner, method, path, payload);
  expect(response.statusCode, `${method} ${path} ${response.body}`).toBe(status);
  return response.body ? response.json() : undefined;
}
const at = (day, time) => `2099-02-${day}T${time}:00.000Z`;
const sql = async (text, params) => { const client = new pg.Client({ connectionString: databaseUrl }); await client.connect(); try { return (await client.query(text, params)).rows; } finally { await client.end(); } };
const scheduleVersion = async (owner) => Number((await sql('SELECT schedule_version FROM user_profiles WHERE owner_id=$1', [owner]))[0].schedule_version);
const ownedRows = async (owner) => Promise.all(['tasks', 'classifications', 'availability_windows', 'schedule_blocks', 'plan_proposals', 'command_drafts', 'user_profiles', 'task_lists']
  .map(async (table) => { try { return await sql(`SELECT * FROM ${table} WHERE owner_id=$1 ORDER BY 1`, [owner]); } catch { return `no ${table}`; } }));

describe('DC-029 provider outage never blocks manual work', () => {
  it('manual CRUD, scheduling and planning succeed while an interpretation hangs and voice is down', async () => {
    let release;
    const hung = new Promise((resolve) => { release = resolve; });
    let interpretCalls = 0;
    const commands = { provider: { async interpret() { interpretCalls++; return interpretCalls === 1 ? hung : { kind: 'error', httpStatus: 503 }; } }, model: 'm', allowedOwners: null };
    const transcription = { provider: { async transcribe() { return { kind: 'error', httpStatus: null }; } }, model: 'm', allowedOwners: null };
    const owner = randomUUID();
    commands.allowedOwners = new Set([owner]); transcription.allowedOwners = new Set([owner]);
    const { app } = inProcess({ commands, transcription });
    await ok(app, owner, 'GET', '/me', 200);
    // DC-041: this owner has agreed to AI sharing, so the provider paths are reached.
    await ok(app, owner, 'PATCH', '/consents', 200, { expected_version: 1, ai_sharing: true, document_version: AI_SHARING_DOCUMENT_VERSION });
    const pending = call(app, owner, 'POST', '/commands/interpret', { text: 'Plan my week' });
    while (interpretCalls === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    // Voice is down: 503, nothing else affected.
    const audio = await multipart([{ name: 'audio', bytes: wav(1) }]);
    const voice = await app.inject({ method: 'POST', url: '/api/v1/transcriptions', payload: audio.payload, headers: { ...audio.headers, authorization: `Bearer ${owner}` } });
    expect(voice.statusCode).toBe(503);

    const me = await ok(app, owner, 'GET', '/me', 200);
    await ok(app, owner, 'PATCH', '/me', 200, { expected_version: me.version, planning_gap_minutes: 5 });
    let task = await ok(app, owner, 'POST', '/tasks', 201, { title: 'Manual while AI is down', duration_minutes: 30 });
    task = await ok(app, owner, 'PATCH', `/tasks/${task.id}`, 200, { expected_version: task.version, notes: 'still editable' });
    await ok(app, owner, 'PATCH', `/tasks/${task.id}/priority`, 200, { expected_version: task.version, quadrant: 'Q1' });
    task = await ok(app, owner, 'GET', `/tasks/${task.id}`, 200).then((detail) => detail.task ?? detail);
    await ok(app, owner, 'POST', '/availability', 201, { start_at: at('03', '08:00'), end_at: at('03', '12:00') });
    const block = await ok(app, owner, 'POST', '/schedule', 201, { task_id: task.id, start_at: at('03', '09:00'), end_at: at('03', '09:30'),
      expected_task_version: task.version, expected_schedule_version: await scheduleVersion(owner) });
    expect(block.task_id).toBe(task.id);
    const plan = await ok(app, owner, 'POST', '/plans', 200, { from: at('03', '00:00'), to: at('04', '00:00') });
    expect(plan.id).toMatch(/^[0-9a-f-]{36}$/);
    const second = await ok(app, owner, 'POST', '/tasks', 201, { title: 'Delete me' });
    await ok(app, owner, 'DELETE', `/tasks/${second.id}?expected_version=${second.version}`, 204);
    await ok(app, owner, 'GET', '/tasks?limit=50', 200);

    release({ kind: 'error', httpStatus: 503 }); // the hung call fails; the one bounded retry fails too
    const failed = await pending;
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(interpretCalls).toBe(2);
    expect(await sql('SELECT count(*)::int AS n FROM command_drafts WHERE owner_id=$1', [owner])).toEqual([{ n: 0 }]);
    expect(await sql('SELECT title FROM tasks WHERE owner_id=$1', [owner])).toEqual([{ title: 'Manual while AI is down' }]);
  });
});

describe('DC-029 resource IDs: a foreign ID is indistinguishable from a missing one', () => {
  it('every contract {id} route, in path and body, with case and encoding variants', async () => {
    const a = randomUUID(), b = randomUUID();
    const { app, database } = inProcess();
    await ok(app, a, 'GET', '/me', 200); await ok(app, b, 'GET', '/me', 200);
    const task = await ok(app, a, 'POST', '/tasks', 201, { title: 'A private task', duration_minutes: 30 });
    await ok(app, a, 'PATCH', `/tasks/${task.id}/priority`, 200, { expected_version: task.version, quadrant: 'Q1' });
    const window = await ok(app, a, 'POST', '/availability', 201, { start_at: at('05', '08:00'), end_at: at('05', '12:00') });
    const block = await ok(app, a, 'POST', '/schedule', 201, { task_id: task.id, start_at: at('05', '09:00'), end_at: at('05', '09:30'),
      expected_task_version: task.version + 1, expected_schedule_version: await scheduleVersion(a) });
    const plan = await ok(app, a, 'POST', '/plans', 200, { from: at('05', '00:00'), to: at('06', '00:00') });
    const draft = await database.transaction((client) => insertDraft(client, a, { intent: 'create_task', payload: { title: 'A draft' }, candidates: [], clarification_questions: [] }));
    // DC-072: an import A owns. Template packs themselves are shared catalog data, not owned rows, so the
    // templates/{id} case is an unknown pack id (same 404 for everyone).
    const startDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const imported = await ok(app, a, 'POST', '/template-imports', 201, { template_id: 'cf123701-6b8f-4905-b9ca-57c74e5f6fd6', version: 1, start_date: startDate, idempotency_key: randomUUID() });
    const organization = await ok(app, a, 'POST', '/organizations', 201, { name: 'A private organization' }); // DC-069
    const ids = { organizations: organization.id, finance: organization.id, tasks: task.id, availability: window.id, schedule: block.id, plans: plan.id, commands: draft.id, lists: randomUUID(), jobs: randomUUID(),
      templates: randomUUID(), 'template-imports': imported.id };
    const before = await ownedRows(a);

    const routes = operations.filter((op) => op.path.includes('{id}'));
    expect(routes.length).toBeGreaterThanOrEqual(15);
    const body = { expected_version: 1, title: 'x', quadrant: 'Q2', idempotency_key: randomUUID(), selected_placement_ids: [], edited_payload: { title: 'x' }, start_at: at('05', '10:00'), end_at: at('05', '10:30'), expected_task_version: 1, expected_schedule_version: 1, answers: [], version: 1, start_date: startDate, role: 'member', seat_limit: 3, reference: 'INV-1', seat_quantity: 3, starts_at: at('05', '10:00'), ends_at: at('06', '10:00'), grace_days: 14, decision: 'verified', reason: 'x', new_owner_id: randomUUID() };
    const shape = (response) => ({ status: response.statusCode, code: response.json?.().error?.code ?? null });
    let checked = 0;
    for (const op of routes) {
      const kind = op.path.split('/')[1];
      const id = ids[kind];
      expect(id, `fixture for ${kind}`).toBeTruthy();
      const method = op.method.toUpperCase();
      const query = op.input === 'query' ? '?expected_version=1' : '';
      // Only the fields the operation's contract allows, so the request passes validation and reaches the ownership check.
      const allowed = Object.keys(schemas[op.request]?.properties ?? {});
      const payload = ['GET', 'DELETE'].includes(method) || !op.request ? undefined : Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
      for (const variant of [id, id.toUpperCase(), encodeURIComponent(id).replace(/-/g, '%2D')]) {
        const foreign = await call(app, b, method, op.path.replace('{id}', variant).replace(/\{[a-z_]+\}/g, () => randomUUID()) + query, payload);
        const missing = await call(app, b, method, op.path.replace('{id}', randomUUID()).replace(/\{[a-z_]+\}/g, () => randomUUID()) + query, payload);
        expect(shape(foreign), `${method} ${op.path} (${variant === id ? 'plain' : 'variant'})`).toEqual(shape(missing));
        expect(foreign.statusCode, `${method} ${op.path}`).toBe(404);
        checked++;
      }
    }
    expect(checked).toBe(routes.length * 3);

    // References inside bodies and queries.
    const bv = await scheduleVersion(b);
    const references = [
      ['POST', '/schedule', { task_id: task.id, start_at: at('05', '10:00'), end_at: at('05', '10:30'), expected_task_version: 1, expected_schedule_version: bv }],
      ['POST', '/plans', { from: at('05', '00:00'), to: at('06', '00:00'), replan_task_ids: [task.id] }],
      ['GET', `/tasks?list_id=${ids.lists}`, undefined],
    ];
    for (const [method, path, payload] of references) expect((await call(app, b, method, path, payload)).statusCode, `${method} ${path}`).toBe(404);
    const ownDraft = await database.transaction((client) => insertDraft(client, b, { intent: 'complete_task', payload: { task_id: randomUUID() }, candidates: [], clarification_questions: [] }));
    expect((await call(app, b, 'PATCH', `/commands/${ownDraft.id}`, { expected_version: ownDraft.version, selected_task_id: task.id })).statusCode).toBe(404);

    expect(await ownedRows(a)).toEqual(before); // nothing B did changed A's data
    expect((await call(app, a, 'GET', `/tasks/${task.id.toUpperCase()}`)).statusCode).toBe(200); // the owner still reaches it
  });
});

describe('DC-029 authentication fails safe on write routes (real verifier, loopback Supabase)', () => {
  it('expired, about-to-expire, revoked, forged and outage cases write nothing', async () => {
    const supabase = await fakeSupabase();
    closers.push(supabase.close);
    const database = new PostgresDatabase(databaseUrl);
    const app = createApp({ database, identity: new SupabaseIdentity({ url: supabase.url, key: 'synthetic-public-key' }) });
    closers.push(() => app.close());
    const owner = randomUUID(), session = randomUUID();
    const post = (token, title) => app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: `Bearer ${token}` }, payload: { title } });
    const titles = async () => (await sql('SELECT title FROM tasks WHERE owner_id=$1 ORDER BY title', [owner])).map((row) => row.title);

    expect((await post(await supabase.token(owner, session), 'valid')).statusCode).toBe(201);
    const expired = await post(await supabase.token(owner, session, { expiresIn: -1 }), 'expired');
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Your session is invalid or expired.' });

    const shortLived = await supabase.token(owner, session, { expiresIn: 2 });
    expect((await post(shortLived, 'before expiry')).statusCode).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    expect((await post(shortLived, 'after expiry')).statusCode).toBe(401); // checked on every request, never cached

    const revokedSession = randomUUID();
    const revoked = await supabase.token(owner, revokedSession);
    supabase.state.revoked.add(revokedSession);
    expect((await post(revoked, 'revoked')).statusCode).toBe(401);

    const [header, claims] = (await supabase.token(owner, session)).split('.');
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${claims}.`;
    for (const token of [unsigned, `${header}.${claims}.forged-signature`, 'not-a-token']) expect((await post(token, 'forged')).statusCode).toBe(401);

    supabase.state.available = false;
    const outage = await post(await supabase.token(owner, session), 'outage');
    expect(outage.statusCode).toBe(503);
    expect(outage.body).not.toContain('auth down');
    expect(await titles()).toEqual(['before expiry', 'valid']);
  }, 20_000);
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('DC-029 the built API process logs no private content', () => {
  it('task text, search text, command text, transcript, audio and tokens never reach stdout or stderr', async () => {
    const SECRET = `PRIVATE-${randomBytes(6).toString('hex')}`;
    const supabase = await fakeSupabase();
    const openai = await fakeOpenAI({ transcript: `${SECRET} dentist` });
    closers.push(supabase.close, openai.close);
    openai.state.responses.push({ status: 503, body: { error: { message: 'temporarily unavailable' } } }); // first call fails transiently
    const owner = randomUUID(), session = randomUUID();
    const port = await freePort();
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (/^(OPENAI_|SUPABASE_|TRANSCRIPTION_|COMMANDS_|API_ACCESS_LOG|ALLOWED_ORIGINS)/.test(name)) delete env[name];
    Object.assign(env, {
      NODE_ENV: 'test', API_HOST: '127.0.0.1', API_PORT: String(port), DATABASE_URL: databaseUrl,
      SUPABASE_URL: supabase.url, SUPABASE_PUBLISHABLE_KEY: 'synthetic-public-key',
      OPENAI_API_KEY: 'test-only-key', OPENAI_BASE_URL: openai.url, OPENAI_MODEL_ID: 'test-model', OPENAI_TRANSCRIPTION_MODEL_ID: 'test-transcribe',
      TRANSCRIPTION_ENABLED: 'true', TRANSCRIPTION_ALLOWED_OWNERS: owner, COMMANDS_ENABLED: 'true', COMMANDS_ALLOWED_OWNERS: owner,
    });
    const child = spawn(process.execPath, ['apps/api/dist/server.js'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    let output = '';
    let token = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    try {
      const deadline = Date.now() + 10_000;
      while (!output.includes('Plan Pal API started.') && Date.now() < deadline && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(output).toContain('Plan Pal API started.');
      token = await supabase.token(owner, session);
      const base = `http://127.0.0.1:${port}/api/v1`;
      const send = async (method, path, body, headers = {}) => {
        const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, connection: 'close', ...(body && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}), ...headers },
          ...(body ? { body: body instanceof Uint8Array ? body : JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
        const text = await response.text();
        return { status: response.status, json: text ? JSON.parse(text) : null };
      };
      const created = await send('POST', '/tasks', { title: `${SECRET} title`, notes: `${SECRET} notes`, consequence: `${SECRET} consequence` });
      expect(created.status).toBe(201);
      expect((await send('GET', `/tasks?q=${encodeURIComponent(SECRET)}`)).status).toBe(200);
      expect((await send('PATCH', `/tasks/${created.json.id}`, { expected_version: created.json.version, notes: `${SECRET} edited` })).status).toBe(200);
      // DC-041: the built server reads consent from the database; agree first, through the real endpoint.
      expect((await send('PATCH', '/consents', { expected_version: 1, ai_sharing: true, document_version: AI_SHARING_DOCUMENT_VERSION })).status).toBe(200);
      const interpreted = await send('POST', '/commands/interpret', { text: `remind me about ${SECRET}` });
      expect(interpreted.status).toBe(200); // the transient 503 was retried once inside the 20 s
      expect(openai.state.seen.filter((entry) => entry.path === '/v1/responses')).toHaveLength(2);
      const upload = await multipart([{ name: 'audio', bytes: wavWithMarker(1, SECRET) }]);
      const transcribed = await send('POST', '/transcriptions', new Uint8Array(upload.payload), upload.headers);
      expect(transcribed).toEqual({ status: 200, json: { text: `${SECRET} dentist` } });
      expect(openai.state.seen.filter((entry) => entry.path === '/v1/audio/transcriptions')).toHaveLength(1);
      const expired = await send('POST', '/tasks', { title: SECRET }, { authorization: `Bearer ${await supabase.token(owner, session, { expiresIn: -1 })}` });
      expect(expired.status).toBe(401);
      expect((await send('GET', `/tasks/not-a-uuid-${SECRET}`)).status).toBeGreaterThanOrEqual(400);
      await new Promise((resolve) => setTimeout(resolve, 200)); // let the last log lines flush
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(token);
    expect(output).not.toMatch(/Bearer|eyJ[A-Za-z0-9_-]{10,}|test-only-key|synthetic-public-key/);
    const lines = output.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)).filter((line) => !line.event); // DC-047 also writes event and metric lines
    expect(lines.length).toBeGreaterThanOrEqual(7); // one per request above
    for (const line of lines) expect(Object.keys(line).sort()).toEqual(expect.arrayContaining(['at', 'method', 'ms', 'request_id', 'route', 'status']));
    expect(lines.map((line) => `${line.method} ${line.route} ${line.status}`)).toEqual(expect.arrayContaining([
      'POST /api/v1/tasks 201', 'GET /api/v1/tasks 200', 'PATCH /api/v1/tasks/:id 200', 'POST /api/v1/commands/interpret 200', 'POST /api/v1/transcriptions 200', 'POST /api/v1/tasks 401',
    ]));
    expect(await sql('SELECT count(*)::int AS n FROM tasks WHERE owner_id=$1', [owner])).toEqual([{ n: 1 }]);
  }, 30_000);

  it('a bad API_ACCESS_LOG or limit value stops startup naming the variable only', () => {
    for (const [name, value] of [['API_ACCESS_LOG', 'verbose-SECRET-1'], ['COMMANDS_PER_MINUTE', 'many-SECRET-2']]) {
      const run = spawnSync(process.execPath, ['apps/api/dist/server.js'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
        env: { ...process.env, NODE_ENV: 'test', API_HOST: '127.0.0.1', API_PORT: '1', DATABASE_URL: databaseUrl, [name]: value } });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(name);
      expect(run.stdout + run.stderr).not.toContain(value);
    }
  });
});
