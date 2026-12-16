// The real stack for live e2e runs: the built API server (apps/api/dist/server.js) on a fresh,
// migrated PostgreSQL database, with no /api stand-in. Only the identity provider is local: a small
// server that signs ES256 tokens and answers the Supabase endpoints the API calls (JWKS,
// /auth/v1/user and the session RPC), so the API's own token verification runs unchanged.
// Each spec gets its own API port and database, so live specs can run in parallel.
// Needs DATABASE_URL on a loopback PostgreSQL (CI sets it) and a prior `npm run build`.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import { expect, test, type Page } from '@playwright/test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '../../packages/contracts/src/validation.mjs';

type Contract = { response(operation: string, status: number, body: unknown, context: unknown): { valid: boolean; errors?: unknown } };
const contract = createValidator(Ajv2020, formats) as Contract;
export const TIMEZONE = 'Europe/Istanbul'; // UTC+03:00 all year
const apiEntry = path.resolve('apps/api/dist/server.js');

/** Skip locally without PostgreSQL; in CI a missing database is a failure. Call at the top of a live spec. */
export function requireDatabase() {
  test.skip(!process.env.DATABASE_URL && !process.env.CI, 'Set DATABASE_URL to a loopback PostgreSQL to run the live e2e tests.');
}

/** The next Monday in the profile time zone, so every block is in the future whatever day the test runs. */
export function nextWeek() {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const monday = new Date(`${today}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() + 7 - ((monday.getUTCDay() + 6) % 7));
  const day = (offset: number) => {
    const date = new Date(monday);
    date.setUTCDate(date.getUTCDate() + offset);
    return { iso: date.toISOString().slice(0, 10), label: new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(date) };
  };
  return { ...day(0), day };
}
/** A local Istanbul time as a UTC instant. */
export const instant = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+03:00`).toISOString();

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createNetServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resolve(port));
  });
});

export type LiveStack = Awaited<ReturnType<typeof startLiveStack>>;

/** `env` adds API settings for one spec, given the signed-in owner id (e.g. DC-020 enables voice for that owner only). */
export async function startLiveStack(label: string, options: { env?: (owner: string) => Record<string, string> } = {}) {
  const owner = randomUUID();
  const sessionId = randomUUID();
  const identityCalls: string[] = [];
  const violations: unknown[] = [];
  let apiOutput = '';
  let token = '';
  let api: ChildProcess | undefined;
  let identity: Server | undefined;
  let admin: pg.Client | undefined;
  let database: pg.Client | undefined;
  let databaseName: string | undefined;

  const stop = async () => {
    if (api && api.exitCode === null) {
      const exited = new Promise((resolve) => api!.once('exit', resolve));
      api.kill();
      await exited;
    }
    await database?.end();
    if (databaseName) await admin?.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin?.end();
    await new Promise((resolve) => (identity ? identity.close(resolve) : resolve(undefined)));
  };

  try {
    // Identity provider.
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: `${label}-live`, alg: 'ES256', use: 'sig' };
    identity = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      identityCalls.push(`${request.method} ${url.pathname}`);
      const send = (status: number, body: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
      const bearer = request.headers.authorization === `Bearer ${token}`;
      if (request.method === 'GET' && url.pathname === '/auth/v1/.well-known/jwks.json') return send(200, { keys: [jwk] });
      if (request.method === 'GET' && url.pathname === '/auth/v1/user') {
        return bearer ? send(200, { id: owner, email_confirmed_at: '2026-01-01T00:00:00Z', is_anonymous: false }) : send(401, {});
      }
      if (request.method === 'POST' && url.pathname === '/rest/v1/rpc/planpal_session_active') return bearer ? send(200, true) : send(401, {});
      return send(404, {});
    });
    await new Promise<void>((resolve) => identity!.listen(0, '127.0.0.1', resolve));
    const issuer = `http://127.0.0.1:${(identity.address() as AddressInfo).port}`;
    token = await new SignJWT({ role: 'authenticated', session_id: sessionId, is_anonymous: false })
      .setProtectedHeader({ alg: 'ES256', kid: jwk.kid }).setSubject(owner).setIssuer(`${issuer}/auth/v1`)
      .setAudience('authenticated').setIssuedAt().setExpirationTime('1h').sign(privateKey);

    // A fresh database with every migration.
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('A loopback database is required.');
    admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    databaseName = `planpal_${label}_e2e_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    url.pathname = '/' + databaseName;
    const migration = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: url.href }, windowsHide: true });
    if (migration.status !== 0) throw new Error(`Migration failed.\n${String(migration.stderr)}`);
    database = new pg.Client({ connectionString: url.href });
    await database.connect();

    // The built API server, as `npm run start:api` runs it.
    if (!existsSync(apiEntry)) throw new Error('apps/api/dist/server.js is missing: run `npm run build` first.');
    const port = await freePort();
    api = spawn(process.execPath, [apiEntry], {
      env: { ...process.env, NODE_ENV: 'test', API_HOST: '127.0.0.1', API_PORT: String(port), DATABASE_URL: url.href,
        SUPABASE_URL: issuer, SUPABASE_PUBLISHABLE_KEY: `${label}-live-publishable-key`, ALLOWED_ORIGINS: process.env.E2E_WEB_ORIGIN ?? 'http://127.0.0.1:5173',
        ...options.env?.(owner) },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    api.stdout?.on('data', (chunk) => { apiOutput += chunk.toString(); });
    api.stderr?.on('data', (chunk) => { apiOutput += chunk.toString(); });
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (api.exitCode !== null) throw new Error(`The API exited before the test started.\n${apiOutput}`);
      try { if ((await fetch(`${origin}/health/ready`)).ok) break; } catch { /* still starting */ }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the API.\n${apiOutput}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    /** Call the real API as the signed-in user (used to seed, as the app itself would). */
    const call = async <T = unknown>(method: string, route: string, body?: unknown): Promise<T> => {
      const response = await fetch(`${origin}/api/v1${route}`, {
        method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}: ${await response.text()}`);
      return (response.status === 204 ? undefined : await response.json()) as T;
    };

    /**
     * Sign the page in and send every /api/v1 request to this stack's API. Responses of the named
     * operations are checked against the DC-002 contract on their way to the page.
     */
    const open = async (page: Page, operations: Record<string, string>) => {
      await page.route('**/api/v1/**', async (route) => {
        const request = route.request();
        const target = new URL(request.url());
        const parts = target.pathname.split('/').filter(Boolean);
        const response = await route.fetch({ url: `${origin}${target.pathname}${target.search}` });
        const kind = `${request.method()} ${parts.slice(2).map((part, index) => (index > 0 && /^[0-9a-f-]{36}$/.test(part) ? '{id}' : part)).join('/')}`;
        const operation = operations[kind];
        if (operation) {
          const text = await response.text();
          const result = contract.response(operation, response.status(), text ? JSON.parse(text) : undefined, { timezone: TIMEZONE });
          if (!result.valid) violations.push({ operation, status: response.status(), errors: result.errors });
        }
        await route.fulfill({ response });
      });
      // The browser's auth client gets the token the API verifies.
      await page.route('https://dc007-auth.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
      await page.route('https://dc007-auth.example.test/auth/v1/token**', (route) => {
        const now = Math.floor(Date.now() / 1000);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access_token: token, refresh_token: `${label}-live-refresh`, token_type: 'bearer',
          expires_in: 3600, expires_at: now + 3600, user: { id: owner, email: `${label}-live@example.test`, aud: 'authenticated', role: 'authenticated' } }) });
      });
      await page.goto('/sign-in');
      await page.getByLabel('Email address').fill(`${label}-live@example.test`);
      await page.getByLabel('Password', { exact: true }).fill('live-test-password');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
    };

    const query = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await database!.query(text, params)).rows as T[];

    // Every new profile starts in UTC; the tests read times in Istanbul.
    const profile = await call<{ version: number }>('GET', '/me');
    await call('PATCH', '/me', { expected_version: profile.version, timezone: TIMEZONE });

    return {
      call, open, query, stop, identityCalls,
      /** Everything the API process printed (stdout and stderr), for checks on what is never logged. */
      logs: () => apiOutput,
      /** The API really verified the signed token with the identity provider. */
      assertVerified: () => {
        expect(identityCalls).toContain('GET /auth/v1/.well-known/jwks.json');
        expect(identityCalls).toContain('POST /rest/v1/rpc/planpal_session_active');
      },
      assertContract: () => expect(violations).toEqual([]),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
