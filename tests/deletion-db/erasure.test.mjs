import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import pg from 'pg';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { SupabaseIdentity } from '../../apps/api/src/modules/identity/auth.ts';
import { HttpDeletionMailer, SupabaseAccountAdmin } from '../../apps/api/src/modules/account/provider.ts';
import { AccountErasure } from '../../apps/api/src/modules/account/erasure.ts';
import { FixedWindowLimiter } from '../../apps/api/src/modules/account/routes.ts';

// DC-040 lifecycle against real PostgreSQL. Supabase Auth and the mail relay are
// loopback stand-ins speaking the same HTTP the production adapters use; no real
// provider, secret key, email or domain is involved.
const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const C = '10000000-0000-4000-8000-000000000003';
const SECRET = 'synthetic-secret-key';
const MAIL_TOKEN = 'synthetic-mail-token';
const WEB = 'http://127.0.0.1:5199';
const digest = owner => createHash('sha256').update(owner).digest('hex');

const main = `planpal_dc040_${randomBytes(6).toString('hex')}`;
const backup = `${main}_backup`;
let admin, pool, app, provider, mailServer, key, origin, mailOrigin, logDir;
const users = new Map();      // id -> { email, password }
const sessions = new Map();   // session id -> owner id
const mails = [];
const fault = { logoutKeepsSessions: false, adminDelete: 0, lookup: 0 };

function urlFor(name) { const url = new URL(process.env.DATABASE_URL ?? ''); url.pathname = `/${name}`; return url.href; }
function claims(token) { return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString() || '{}'); }
async function jwt(owner, sessionId, amrAgeSeconds = 0) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: 'authenticated', session_id: sessionId, amr: [{ method: 'password', timestamp: now - amrAgeSeconds }] })
    .setProtectedHeader({ alg: 'ES256', kid: 'k' }).setSubject(owner).setIssuer(`${origin}/auth/v1`)
    .setAudience('authenticated').setIssuedAt().setExpirationTime('10m').sign(key.privateKey);
}
/** A sign-in on the stand-in provider: a new session, as Supabase password sign-in creates. */
async function signIn(owner, amrAgeSeconds = 0) {
  const sid = randomUUID(); sessions.set(sid, owner); return jwt(owner, sid, amrAgeSeconds);
}
async function providerSignIn(email, password) {
  return fetch(`${origin}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
}

function body(request) {
  return new Promise(resolve => { let text = ''; request.on('data', c => { text += c; }); request.on('end', () => resolve(text ? JSON.parse(text) : {})); });
}
async function startProvider() {
  key = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'k', alg: 'ES256', use: 'sig' };
  provider = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const send = (status, value) => { response.statusCode = status; response.end(value === undefined ? '' : JSON.stringify(value)); };
    const url = request.url ?? '';
    const bearer = request.headers.authorization?.replace('Bearer ', '') ?? '';
    const isAdmin = request.headers.apikey === SECRET && bearer === SECRET;
    if (url.endsWith('/jwks.json')) return send(200, { keys: [jwk] });
    if (url === '/auth/v1/user') {
      const { sub } = claims(bearer);
      return users.has(sub) ? send(200, { id: sub, email: users.get(sub).email, email_confirmed_at: '2026-12-01T00:00:00Z' }) : send(403, { code: 'user_not_found' });
    }
    if (url === '/rest/v1/rpc/planpal_session_active') { const c = claims(bearer); return send(200, sessions.get(c.session_id) === c.sub); }
    if (url === '/auth/v1/logout?scope=global') {
      const c = claims(bearer);
      if (sessions.get(c.session_id) !== c.sub) return send(403, {});
      if (!fault.logoutKeepsSessions) for (const [sid, owner] of sessions) if (owner === c.sub) sessions.delete(sid);
      return send(204);
    }
    if (url === '/auth/v1/token?grant_type=password') {
      const { email, password } = await body(request);
      const found = [...users].find(([, u]) => u.email === email && u.password === password);
      return found ? send(200, { access_token: await signIn(found[0]) }) : send(400, { error: 'invalid_grant' });
    }
    if (url === '/rest/v1/rpc/planpal_account_id_for_email') {
      if (!isAdmin) return send(401, {});
      if (fault.lookup) return send(fault.lookup, {});
      const { p_email } = await body(request);
      return send(200, [...users].find(([, u]) => u.email === String(p_email).toLowerCase())?.[0] ?? null);
    }
    const adminUser = /^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/.exec(url);
    if (adminUser) {
      if (!isAdmin) return send(401, {});
      const id = adminUser[1];
      if (request.method === 'DELETE') {
        if (fault.adminDelete) return send(fault.adminDelete, {});
        if (!users.delete(id)) return send(404, { code: 'user_not_found' });
        for (const [sid, owner] of sessions) if (owner === id) sessions.delete(sid);
        return send(200, {});
      }
      return users.has(id) ? send(200, { id, email: users.get(id).email }) : send(404, { code: 'user_not_found' });
    }
    send(404, {});
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${provider.address().port}`;
  mailServer = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${MAIL_TOKEN}`) { response.statusCode = 401; return response.end(); }
    mails.push(await body(request)); response.statusCode = 202; response.end();
  });
  await new Promise(resolve => mailServer.listen(0, '127.0.0.1', resolve));
  mailOrigin = `http://127.0.0.1:${mailServer.address().port}`;
}

async function seedOwner(client, owner) {
  await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
  await client.query("INSERT INTO tasks(owner_id,title,notes) VALUES ($1,'Private task','Private notes')", [owner]);
  await client.query("INSERT INTO plan_proposals(owner_id,input_versions,placements,unplaced) VALUES ($1,'{}','[]','[]')", [owner]);
  await client.query(`INSERT INTO command_drafts(owner_id,clarification_questions) VALUES ($1,'[{"id":"intent","question":"What?"}]')`, [owner]);
  await client.query("INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES ($1,'seed-1',repeat('a',64),'{}')", [owner]);
  await client.query("INSERT INTO jobs(owner_id,kind,state,source_version,context_version,max_attempts) VALUES ($1,'classification','queued',1,1,3)", [owner]);
}
async function ownedCounts(client, owner) {
  const { rows } = await client.query(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
    ON t.table_schema=c.table_schema AND t.table_name=c.table_name AND t.table_type='BASE TABLE'
    WHERE c.table_schema=current_schema() AND c.column_name='owner_id' ORDER BY 1`);
  const counts = {};
  for (const { table_name } of rows) counts[table_name] = (await client.query(`SELECT count(*)::int AS n FROM "${table_name}" WHERE owner_id=$1`, [owner])).rows[0].n;
  return counts;
}
const total = counts => Object.values(counts).reduce((a, b) => a + b, 0);

function buildApp(overrides = {}) {
  const identity = new SupabaseIdentity({ url: origin, key: 'synthetic-public-key' });
  // createApp closes its database on close, so every app gets its own pool.
  return createApp({ database: new PostgresDatabase(urlFor(main)), identity, allowedOrigins: [WEB], account: {
    sessions: identity,
    admin: new SupabaseAccountAdmin({ url: origin, secret: SECRET }),
    mailer: new HttpDeletionMailer({ url: `${mailOrigin}/send`, token: MAIL_TOKEN, from: 'privacy@example.invalid' }),
    publicOrigin: WEB, ...overrides,
  } });
}
function links(mail) {
  const confirm = /\/delete-account\/confirm#token=([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
  const receipt = /\/delete-account\/receipt\?id=([0-9a-f-]{36})#token=([A-Za-z0-9_-]+)/.exec(mail.text);
  return { confirm, receiptId: receipt?.[1], receiptToken: receipt?.[2] };
}
const inject = (options) => app.inject(options);
const deleteRequest = (bearer, payload) => inject({ method: 'POST', url: '/api/v1/account/deletion', headers: { authorization: `Bearer ${bearer}` }, payload });

beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('A loopback DATABASE_URL is required.');
  admin = new pg.Client({ connectionString: url.href }); await admin.connect();
  await admin.query(`CREATE DATABASE "${main}"`);
  const run = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: urlFor(main) }, encoding: 'utf8', windowsHide: true });
  expect(run.status, 'Migrations must succeed').toBe(0);
  const seed = new pg.Client({ connectionString: urlFor(main) }); await seed.connect();
  await seed.query(readFileSync('db/fixtures/dc002.sql', 'utf8'));
  for (const owner of [A, B, C]) await seedOwner(seed, owner);
  await seed.end();
  // The "backup": a copy taken before any erasure, restored later in the rehearsal.
  await admin.query(`CREATE DATABASE "${backup}" TEMPLATE "${main}"`);
  pool = new pg.Pool({ connectionString: urlFor(main) });
  await startProvider();
  logDir = mkdtempSync(path.join(tmpdir(), 'planpal-dc040-'));
});
beforeEach(() => {
  users.clear(); sessions.clear(); mails.length = 0;
  Object.assign(fault, { logoutKeepsSessions: false, adminDelete: 0, lookup: 0 });
  users.set(A, { email: 'a@example.invalid', password: 'pw-a' });
  users.set(B, { email: 'b@example.invalid', password: 'pw-b' });
  users.set(C, { email: 'c@example.invalid', password: 'pw-c' });
});
afterAll(async () => {
  await app?.close(); await pool?.end();
  if (provider) await new Promise(resolve => provider.close(resolve));
  if (mailServer) await new Promise(resolve => mailServer.close(resolve));
  for (const name of [main, backup]) await admin?.query(`DROP DATABASE IF EXISTS "${name}"`);
  await admin?.end();
  if (logDir) rmSync(logDir, { recursive: true, force: true });
});

describe('DC-040 in-app deletion', () => {
  beforeAll(async () => { app = buildApp(); await app.ready(); });
  afterAll(async () => { await app.close(); app = undefined; });

  it('refuses without a fresh re-authentication of the same account', async () => {
    const phone = await signIn(A);
    expect((await deleteRequest(phone, { idempotency_key: 'k-1' })).statusCode).toBe(422);
    // A refreshed token whose last real sign-in is older than five minutes is not re-authentication.
    expect((await deleteRequest(phone, { reauthentication_token: await signIn(A, 600), idempotency_key: 'k-1' })).statusCode).toBe(401);
    expect((await deleteRequest(phone, { reauthentication_token: 'not-a-token', idempotency_key: 'k-1' })).statusCode).toBe(401);
    // Another user cannot delete A, with A's proof or by naming A.
    const other = await signIn(B);
    const foreign = await deleteRequest(other, { reauthentication_token: await signIn(A), idempotency_key: 'k-1' });
    expect(foreign.statusCode).toBe(401);
    expect((await deleteRequest(other, { reauthentication_token: await signIn(B), idempotency_key: 'k-1', owner_id: A })).statusCode).toBe(422);
    expect(total(await ownedCounts(pool, A))).toBeGreaterThan(0);
    expect(total(await ownedCounts(pool, B))).toBeGreaterThan(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM account_deletion_receipts')).rows[0].n).toBe(0);
    expect(users.has(A) && users.has(B)).toBe(true);
  });

  it('stops before erasing anything when a session survives revocation', async () => {
    fault.logoutKeepsSessions = true;
    const phone = await signIn(A);
    const response = await deleteRequest(phone, { reauthentication_token: await signIn(A), idempotency_key: 'k-stop' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('PROVIDER_UNAVAILABLE');
    const { rows } = await pool.query("SELECT r.state, array_agg(a.event ORDER BY a.id) AS events, (array_agg(a.detail ORDER BY a.id DESC))[1] AS last FROM account_deletion_receipts r JOIN account_erasure_audit a USING (receipt_id) WHERE r.idempotency_key='k-stop' GROUP BY r.state");
    expect(rows[0]).toMatchObject({ state: 'requested', events: ['requested', 'stopped'], last: { step: 'session_still_active' } });
    expect(users.has(A)).toBe(true);
    expect(total(await ownedCounts(pool, A))).toBeGreaterThan(0);
  });

  it('revokes every session, deletes the sign-in account, then erases every owned row in one lifecycle', async () => {
    const before = await ownedCounts(pool, A);
    const bBefore = await ownedCounts(pool, B);
    const phone = await signIn(A);
    const browser = await signIn(A);
    expect((await inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${browser}` } })).statusCode).toBe(200);
    const reauth = (await (await providerSignIn('a@example.invalid', 'pw-a')).json()).access_token;
    const response = await deleteRequest(phone, { reauthentication_token: reauth, idempotency_key: 'k-done' });
    expect(response.statusCode).toBe(202);
    const receipt = response.json();
    expect(receipt).toMatchObject({ state: 'completed' });
    expect(Date.parse(receipt.completed_at)).not.toBeNaN();

    // Active stores: no owned row in any table that has an owner_id column.
    expect(before.tasks).toBeGreaterThan(0); expect(before.jobs).toBe(1);
    expect(total(await ownedCounts(pool, A))).toBe(0);
    expect(await ownedCounts(pool, B)).toEqual(bBefore);
    // Sessions and sign-in are gone, on every device.
    expect([...sessions.values()]).not.toContain(A);
    expect(users.has(A)).toBe(false);
    expect((await providerSignIn('a@example.invalid', 'pw-a')).status).toBe(400);
    for (const token of [phone, browser, reauth]) {
      expect((await inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    }
    // The tombstone blocks resurrection even by a request that was already in flight.
    await expect(pool.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [A])).rejects.toMatchObject({ code: 'PE410' });
    expect((await pool.query('SELECT receipt_id FROM account_erasure_tombstones WHERE owner_digest=$1', [digest(A)])).rows).toEqual([{ receipt_id: receipt.receipt_id }]);
    // Audit: ordered lifecycle evidence and row counts, without personal data.
    const audit = await pool.query('SELECT event, detail FROM account_erasure_audit WHERE receipt_id=$1 ORDER BY id', [receipt.receipt_id]);
    expect(audit.rows.map(row => row.event)).toEqual(['requested', 'sessions_revoked', 'provider_account_deleted', 'data_erased', 'completed']);
    expect(audit.rows[3].detail.rows).toMatchObject({ tasks: before.tasks, user_profiles: 1, queued_jobs_cancelled: 1 });
    const stored = JSON.stringify((await pool.query('SELECT * FROM account_erasure_audit')).rows) + JSON.stringify((await pool.query('SELECT * FROM account_deletion_receipts WHERE receipt_id=$1', [receipt.receipt_id])).rows);
    for (const personal of [A, 'a@example.invalid', 'Private task', 'Private notes']) expect(stored).not.toContain(personal);
    // Deletion receipt delivered through the verified email channel.
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'a@example.invalid', from: 'privacy@example.invalid' });
    expect(mails[0].text).toContain('does not cancel a subscription');
    const { receiptId, receiptToken } = links(mails[0]);
    expect(receiptId).toBe(receipt.receipt_id);
    const read = await inject({ method: 'GET', url: `/api/v1/account/deletion-requests/${receiptId}`, headers: { authorization: `Bearer ${receiptToken}` } });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(receipt);
    expect((await inject({ method: 'GET', url: `/api/v1/account/deletion-requests/${receiptId}`, headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: `/api/v1/account/deletion-requests/${receiptId}` })).statusCode).toBe(401);
  });
});

describe('DC-040 provider outage and resume job', () => {
  beforeAll(async () => { app = buildApp({ mailer: undefined }); await app.ready(); });
  afterAll(async () => { await app.close(); app = undefined; });

  it('keeps data while the sign-in account cannot be deleted, then the job finishes erasure', async () => {
    fault.adminDelete = 500;
    const phone = await signIn(B);
    const first = await deleteRequest(phone, { reauthentication_token: await signIn(B), idempotency_key: 'k-outage' });
    expect(first.statusCode).toBe(202);
    expect(first.json().state).toBe('processing');
    expect(total(await ownedCounts(pool, B))).toBeGreaterThan(0);
    expect([...sessions.values()]).not.toContain(B);
    // The provider would still sign B in, but the API refuses every use of the account.
    const signedInAgain = await signIn(B);
    expect((await inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${signedInAgain}` } })).statusCode).toBe(401);
    // A retry with the same key after signing in again replays the same receipt.
    const again = await deleteRequest(await signIn(B), { reauthentication_token: await signIn(B), idempotency_key: 'k-outage' });
    expect(again.json()).toMatchObject({ receipt_id: first.json().receipt_id, state: 'processing' });

    fault.adminDelete = 0;
    // Async spawn: the provider stand-in runs in this process and must keep answering.
    const job = await new Promise(resolve => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'apps/api/src/jobs/account-erasure.ts'], {
        env: { ...process.env, DATABASE_URL: urlFor(main), SUPABASE_URL: origin, SUPABASE_SECRET_KEY: SECRET }, windowsHide: true,
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
    expect(job.status, job.stderr).toBe(0);
    expect(job.stdout).toContain('"completed":1');
    expect(job.stdout + job.stderr).not.toContain(SECRET);
    expect(users.has(B)).toBe(false);
    expect(total(await ownedCounts(pool, B))).toBe(0);
    const state = await pool.query('SELECT state, owner_id FROM account_deletion_receipts WHERE receipt_id=$1', [first.json().receipt_id]);
    expect(state.rows[0]).toEqual({ state: 'completed', owner_id: null });
  });
});

describe('DC-040 public web request path', () => {
  beforeAll(async () => {
    app = buildApp({ limits: { request: new FixedWindowLimiter(5, 60_000), email: new FixedWindowLimiter(2, 60_000), verify: new FixedWindowLimiter(20, 60_000), receipt: new FixedWindowLimiter(20, 60_000) } });
    await app.ready();
  });
  afterAll(async () => { await app.close(); app = undefined; });
  const request = email => inject({ method: 'POST', url: '/api/v1/account/deletion-requests', remoteAddress: '127.0.0.9', payload: { email } });
  const verify = (token, key) => inject({ method: 'POST', url: '/api/v1/account/deletion-requests/verify', payload: { verification_token: token, idempotency_key: key } });

  it('answers the same for unknown and existing emails and only mails the account owner', async () => {
    const unknown = await request('nobody@example.invalid');
    const known = await request('C@Example.invalid');
    await app.accountIdle();
    expect(unknown.statusCode).toBe(202);
    expect(known.statusCode).toBe(202);
    expect(known.body).toBe(unknown.body);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe('c@example.invalid');
    const { confirm, receiptId, receiptToken } = links(mails[0]);
    expect(confirm && receiptId && receiptToken).toBeTruthy();
    const pending = await inject({ method: 'GET', url: `/api/v1/account/deletion-requests/${receiptId}`, headers: { authorization: `Bearer ${receiptToken}` } });
    expect(pending.json()).toMatchObject({ state: 'requested', completed_at: null });
    // Nothing is erased before the emailed token is confirmed.
    expect(users.has(C)).toBe(true);
    expect(total(await ownedCounts(pool, C))).toBeGreaterThan(0);
    // Per-email limit, then per-address limit.
    expect((await request('c@example.invalid')).statusCode).toBe(202);
    expect((await request('c@example.invalid')).statusCode).toBe(429);
    expect((await request('other@example.invalid')).statusCode).toBe(202);
    expect((await request('other2@example.invalid')).statusCode).toBe(429);
    await app.accountIdle();
    // A second email for the same request replaced the first link.
    expect(mails).toHaveLength(2);
    expect((await verify(confirm, 'old-link')).statusCode).toBe(404);
  });
});

describe('DC-040 access after a public confirmation', () => {
  afterEach(async () => { await app.close(); app = undefined; });
  const ask = email => inject({ method: 'POST', url: '/api/v1/account/deletion-requests', payload: { email } });

  it('cuts off a signed-in session even when the provider account cannot be deleted yet', async () => {
    app = buildApp(); await app.ready();
    const phone = await signIn(C);
    const me = () => inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${phone}` } });
    expect((await ask('c@example.invalid')).statusCode).toBe(202);
    await app.accountIdle();
    // An unconfirmed request changes nothing: anyone can send one for any email.
    expect((await me()).statusCode).toBe(200);
    fault.adminDelete = 500;
    const done = await inject({ method: 'POST', url: '/api/v1/account/deletion-requests/verify', payload: { verification_token: links(mails[0]).confirm, idempotency_key: 'cut' } });
    expect(done.json().state).toBe('processing');
    expect((await me()).statusCode).toBe(401);
    expect((await inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: `Bearer ${phone}`, 'idempotency-key': 'late' }, payload: { title: 'late write' } })).statusCode).toBe(401);
    // Leave C as later tests expect it.
    await pool.query("DELETE FROM account_deletion_receipts WHERE receipt_id=$1", [done.json().receipt_id]);
  });

  it('answers before the mail is sent, so timing does not show which emails exist', async () => {
    let release;
    const sent = new Promise(resolve => { release = resolve; });
    let started = 0;
    app = buildApp({ mailer: { send: () => { started++; return sent; } } }); await app.ready();
    expect((await ask('c@example.invalid')).statusCode).toBe(202);
    release();
    await app.accountIdle();
    expect(started).toBe(1);
  });
});

describe('DC-040 public confirmation and restore rehearsal', () => {
  beforeAll(async () => { app = buildApp(); await app.ready(); });
  afterAll(async () => { await app.close(); app = undefined; });
  const verify = (token, key) => inject({ method: 'POST', url: '/api/v1/account/deletion-requests/verify', payload: { verification_token: token, idempotency_key: key } });

  it('rejects unknown and expired tokens, confirms once, replays the same key and refuses another', async () => {
    expect((await inject({ method: 'POST', url: '/api/v1/account/deletion-requests', payload: { email: 'c@example.invalid' } })).statusCode).toBe(202);
    await app.accountIdle();
    const { confirm, receiptId } = links(mails[0]);
    expect((await verify('forged-token', 'k1')).statusCode).toBe(404);
    await pool.query("UPDATE deletion_verification_tokens SET expires_at = now() - interval '1 second' WHERE receipt_id=$1 AND purpose='verify_request'", [receiptId]);
    expect((await verify(confirm, 'k1')).statusCode).toBe(404);
    expect(users.has(C)).toBe(true);
    await pool.query("UPDATE deletion_verification_tokens SET expires_at = now() + interval '30 minutes' WHERE receipt_id=$1 AND purpose='verify_request'", [receiptId]);

    const done = await verify(confirm, 'k1');
    expect(done.statusCode).toBe(202);
    expect(done.json()).toMatchObject({ receipt_id: receiptId, state: 'completed' });
    expect((await verify(confirm, 'k1')).json()).toEqual(done.json());
    const reused = await verify(confirm, 'k2');
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(users.has(C)).toBe(false);
    expect(total(await ownedCounts(pool, C))).toBe(0);
    const events = (await pool.query('SELECT event FROM account_erasure_audit WHERE receipt_id=$1 ORDER BY id', [receiptId])).rows.map(row => row.event);
    // The same request was emailed more than once above; each email is one verification_issued.
    expect(events[0]).toBe('requested');
    expect(new Set(events.slice(0, -4))).toEqual(new Set(['requested', 'verification_issued']));
    expect(events.slice(-4)).toEqual(['verified', 'provider_account_deleted', 'data_erased', 'completed']);
  });

  it('restore rehearsal: a pre-erasure backup is cleaned by replaying the exported erasure log', async () => {
    const file = path.join(logDir, 'erasure-log.json');
    const script = (mode, name) => spawnSync(process.execPath, ['scripts/db/erasure-log.mjs', mode, file], { env: { ...process.env, DATABASE_URL: urlFor(name) }, encoding: 'utf8', windowsHide: true });
    const exported = script('export', main);
    expect(exported.status, exported.stderr).toBe(0);
    const log = JSON.parse(readFileSync(file, 'utf8'));
    expect(log.entries.map(entry => entry.owner_digest).sort()).toEqual([A, B, C].map(digest).sort());
    for (const personal of [A, B, C, 'example.invalid']) expect(JSON.stringify(log)).not.toContain(personal);

    const restored = new pg.Client({ connectionString: urlFor(backup) }); await restored.connect();
    try {
      for (const owner of [A, B, C]) expect(total(await ownedCounts(restored, owner))).toBeGreaterThan(0);
      const replay = script('replay', backup);
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stdout).toContain('"accounts_erased":3');
      for (const owner of [A, B, C]) expect(total(await ownedCounts(restored, owner))).toBe(0);
      await expect(restored.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [A])).rejects.toMatchObject({ code: 'PE410' });
      // Replaying again changes nothing.
      const twice = script('replay', backup);
      expect(twice.stdout).toContain('"accounts_erased":0');
      // Erasure did not touch an unrelated owner restored with the backup.
      const keep = '10000000-0000-4000-8000-0000000000ff';
      await restored.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [keep]);
      expect((await restored.query('SELECT count(*)::int AS n FROM task_lists WHERE owner_id=$1', [keep])).rows[0].n).toBe(1);
    } finally { await restored.end(); }
  });
});

describe('DC-040 unconfigured owner pieces', () => {
  it('answers 503 for every public request and in-app deletion when provider admin or mail is not configured', async () => {
    const database = new PostgresDatabase(urlFor(main));
    const bare = new AccountErasure({ database });
    await expect(bare.requestPublic('a@example.invalid')).rejects.toMatchObject({ status: 503 });
    await expect(bare.verifyPublic('x', 'k')).rejects.toMatchObject({ status: 503 });
    await database.close();
    const local = createApp({ database: new PostgresDatabase(urlFor(main)), identity: new SupabaseIdentity({ url: origin, key: 'k' }) });
    await local.ready();
    try {
      for (const email of ['a@example.invalid', 'nobody@example.invalid']) {
        const response = await local.inject({ method: 'POST', url: '/api/v1/account/deletion-requests', payload: { email } });
        expect(response.statusCode).toBe(503);
      }
      users.set('10000000-0000-4000-8000-000000000004', { email: 'd@example.invalid', password: 'x' });
      const token = await signIn('10000000-0000-4000-8000-000000000004');
      const inApp = await local.inject({ method: 'POST', url: '/api/v1/account/deletion', headers: { authorization: `Bearer ${token}` }, payload: { reauthentication_token: token, idempotency_key: 'k' } });
      expect(inApp.statusCode).toBe(503);
    } finally { await local.close(); }
  });
});

// Review round 1: workers, late writes and a failed purge after the provider account is gone.
const W1 = '10000000-0000-4000-8000-000000000005';
const W2 = '10000000-0000-4000-8000-000000000006';
const W3 = '10000000-0000-4000-8000-000000000007';
describe('DC-040 running workers, late writes and a failed purge', () => {
  beforeAll(async () => {
    app = buildApp({ mailer: undefined }); await app.ready();
    for (const owner of [W1, W2, W3]) await seedOwner(pool, owner);
    // A job that a worker is running right now, next to the queued one from the seed.
    await pool.query("INSERT INTO jobs(owner_id,kind,state,source_version,context_version,max_attempts,attempt) VALUES ($1,'transcription','running',1,1,3,1)", [W1]);
  });
  afterAll(async () => { await app.close(); app = undefined; });
  beforeEach(() => { for (const [owner, name] of [[W1, 'w1'], [W2, 'w2'], [W3, 'w3']]) users.set(owner, { email: `${name}@example.invalid`, password: 'pw' }); });
  const erase = (owner, key) => (async () => deleteRequest(await signIn(owner), { reauthentication_token: await signIn(owner), idempotency_key: key }))();

  it('removes queued and running jobs with the account and refuses every late worker write for the erased owner', async () => {
    const jobs = await pool.query("SELECT state FROM jobs WHERE owner_id=$1 ORDER BY state", [W1]);
    expect(jobs.rows.map(row => row.state)).toEqual(['queued', 'running']);
    const response = await erase(W1, 'k-w1');
    expect(response.statusCode).toBe(202);
    expect(response.json().state).toBe('completed');
    expect((await pool.query('SELECT detail FROM account_erasure_audit WHERE receipt_id=$1 AND event=$2', [response.json().receipt_id, 'data_erased'])).rows[0].detail.rows.queued_jobs_cancelled).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS n FROM jobs WHERE owner_id=$1', [W1])).rows[0].n).toBe(0);
    // The worker still holds the job id and the owner id. Its result write finds no row, and any new row is refused.
    expect((await pool.query("UPDATE jobs SET state='failed', error='{}' WHERE owner_id=$1", [W1])).rowCount).toBe(0);
    const late = [
      ['user_profiles', 'INSERT INTO user_profiles(owner_id) VALUES ($1)', 'PE410'],
      ['jobs', "INSERT INTO jobs(owner_id,kind,state,source_version,context_version,max_attempts) VALUES ($1,'classification','queued',1,1,3)", '23503'],
      ['tasks', "INSERT INTO tasks(owner_id,list_id,title) VALUES ($1,gen_random_uuid(),'late')", '23503'],
      ['task_lists', "INSERT INTO task_lists(owner_id,name) VALUES ($1,'late')", '23503'],
      ['plan_proposals', "INSERT INTO plan_proposals(owner_id,input_versions,placements,unplaced) VALUES ($1,'{}','[]','[]')", '23503'],
      ['command_drafts', `INSERT INTO command_drafts(owner_id,clarification_questions) VALUES ($1,'[{"id":"intent","question":"What?"}]')`, '23503'],
      ['execution_records', "INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES ($1,'late',repeat('a',64),'{}')", '23503'],
    ];
    for (const [table, sql, code] of late) await expect(pool.query(sql, [W1]), table).rejects.toMatchObject({ code });
    expect(total(await ownedCounts(pool, W1))).toBe(0);
  });

  it('waits for a worker transaction that is mid-write, then erases that write too', async () => {
    const worker = await pool.connect();
    try {
      await worker.query('BEGIN');
      await worker.query("INSERT INTO tasks(owner_id,title) VALUES ($1,'in flight')", [W2]);
      let finished = false;
      const request = erase(W2, 'k-w2').then(result => { finished = true; return result; });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(finished, 'erasure must wait for the profile lock held by the worker write').toBe(false);
      await worker.query('COMMIT');
      const response = await request;
      expect(response.json().state).toBe('completed');
    } finally { worker.release(); }
    expect(total(await ownedCounts(pool, W2))).toBe(0);
    await expect(pool.query("INSERT INTO tasks(owner_id,list_id,title) VALUES ($1,gen_random_uuid(),'after')", [W2])).rejects.toMatchObject({ code: '23503' });
  });

  it('answers "processing" when the purge fails after the provider account is gone, then the job finishes it', async () => {
    await pool.query(`CREATE FUNCTION dc040_test_fail_purge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'purge failed'; END $$`);
    await pool.query(`CREATE TRIGGER dc040_test_fail_purge BEFORE DELETE ON task_lists FOR EACH ROW WHEN (OLD.owner_id = '${W3}') EXECUTE FUNCTION dc040_test_fail_purge()`);
    let receiptId;
    try {
      const response = await erase(W3, 'k-w3');
      expect(response.statusCode).toBe(202);
      expect(response.json().state).toBe('processing');
      receiptId = response.json().receipt_id;
      // Provider account and sessions are already gone; nothing is half erased.
      expect(users.has(W3)).toBe(false);
      expect([...sessions.values()]).not.toContain(W3);
      expect(total(await ownedCounts(pool, W3))).toBeGreaterThan(0);
      const events = await pool.query('SELECT event, detail FROM account_erasure_audit WHERE receipt_id=$1 ORDER BY id', [receiptId]);
      expect(events.rows.map(row => row.event)).toEqual(['requested', 'sessions_revoked', 'provider_account_deleted', 'stopped']);
      expect(events.rows[3].detail).toEqual({ step: 'data_erase' });
    } finally {
      await pool.query('DROP TRIGGER dc040_test_fail_purge ON task_lists');
      await pool.query('DROP FUNCTION dc040_test_fail_purge()');
    }
    const database = new PostgresDatabase(urlFor(main));
    try {
      const resumed = await new AccountErasure({ database, admin: new SupabaseAccountAdmin({ url: origin, secret: SECRET }) }).resumePending();
      expect(resumed).toMatchObject({ processing: 1, completed: 1 });
    } finally { await database.close(); }
    expect(total(await ownedCounts(pool, W3))).toBe(0);
    expect((await pool.query('SELECT state, owner_id FROM account_deletion_receipts WHERE receipt_id=$1', [receiptId])).rows[0]).toEqual({ state: 'completed', owner_id: null });
  });
});

describe('DC-040 verification mail cap is shared through the database', () => {
  it('sends at most three verification mails an hour per request, whatever the instance or its in-memory limiter', async () => {
    const owner = '10000000-0000-4000-8000-000000000008';
    users.set(owner, { email: 'cap@example.invalid', password: 'pw' });
    const mailer = new HttpDeletionMailer({ url: `${mailOrigin}/send`, token: MAIL_TOKEN, from: 'privacy@example.invalid' });
    const admin = new SupabaseAccountAdmin({ url: origin, secret: SECRET });
    // Two separate instances, as behind a load balancer: neither shares memory with the other.
    const databases = [0, 1].map(() => new PostgresDatabase(urlFor(main)));
    const instances = databases.map(database => new AccountErasure({ database, admin, mailer, publicOrigin: WEB }));
    try {
      for (let i = 0; i < 8; i++) await instances[i % 2].requestPublic('cap@example.invalid');
    } finally { await Promise.all(databases.map(database => database.close())); }
    expect(mails.filter(mail => mail.to === 'cap@example.invalid')).toHaveLength(3);
    // After the hour, mail resumes.
    await pool.query("UPDATE account_erasure_audit SET recorded_at = now() - interval '2 hours' WHERE event='verification_issued' AND receipt_id IN (SELECT receipt_id FROM account_deletion_receipts WHERE owner_id=$1)", [owner]);
    const again = new PostgresDatabase(urlFor(main));
    try { await new AccountErasure({ database: again, admin, mailer, publicOrigin: WEB }).requestPublic('cap@example.invalid'); } finally { await again.close(); }
    expect(mails.filter(mail => mail.to === 'cap@example.invalid')).toHaveLength(4);
  });
});
