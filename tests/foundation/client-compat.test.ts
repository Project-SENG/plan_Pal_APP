/**
 * DC-051 without a database: the minimum-version policy, the 426 UPGRADE_REQUIRED answer, the public policy
 * endpoint, the server-side feature switch and the log rule (version strings only).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { DatabaseDependency } from '../../apps/api/src/database.js';
import { ConfigurationError } from '../../apps/api/src/config.js';
import type { AccessLogEntry } from '../../apps/api/src/security/access-log.js';
import { compareVersions, evaluateClient, FLAG_DEFAULTS, parseClientHeaders, readClientPolicy } from '../../apps/api/src/modules/compat/policy.js';
import type { InterpreterProvider } from '../../apps/api/src/modules/commands/provider.js';
import type { ConsentGate } from '../../apps/api/src/modules/consent/consent.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const identity = { async verify(token: string) {
  if (token === 'owner') return { ownerId: OWNER, sessionId: 's-1' };
  throw new Error('bad token');
} };
let touched = 0;
const database: DatabaseDependency = { async ping() {}, async close() {}, async transaction() { touched++; throw new Error('the database must not be reached'); } };
const consent: ConsentGate = { async allowsAiSharing() { return true; } };
const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); touched = 0; });

function build(env: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const app = createApp({ database, identity, consent, clientPolicy: readClientPolicy(env), ...extra });
  apps.push(app);
  return app;
}
const get = (app: ReturnType<typeof build>, headers: Record<string, string> = {}, url = '/api/v1/me') =>
  app.inject({ method: 'GET', url, headers });
const AUTH = { authorization: 'Bearer owner' };
const client = (value: string, contract?: string) => ({ 'x-plan-pal-client': value, ...(contract ? { 'x-plan-pal-api-contract': contract } : {}) });

describe('header parsing and version comparison', () => {
  it('accepts platform/version[/build] and rejects everything else', () => {
    expect(parseClientHeaders('ios/0.1.0/12', '1')).toEqual({ platform: 'ios', version: '0.1.0', build: '12', contract: 1 });
    expect(parseClientHeaders('android/1.20.3', undefined)).toEqual({ platform: 'android', version: '1.20.3', build: null, contract: null });
    for (const bad of [undefined, '', 'web/1.0.0', 'ios/1.0', 'ios/1.0.0-beta', 'ios/1.0.0/x', 'ios/1.0.0/1/2', 'ios/1.0.0\nSet-Cookie: a', ['ios/1.0.0'], 'ios/123456.0.0']) {
      expect(parseClientHeaders(bad, undefined), String(bad)).toBeNull();
    }
    expect(parseClientHeaders('ios/1.0.0', 'abc')?.contract).toBeNull();
  });

  it('compares numerically, not as text', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.1.9', '0.2.0')).toBeLessThan(0);
  });
});

describe('policy configuration', () => {
  it('has safe defaults: minimum 0.1.0, nothing blocked, shipped features on, no store link', () => {
    const policy = readClientPolicy({});
    expect(policy.platforms.ios).toEqual({ minimumVersion: '0.1.0', latestVersion: '0.1.0', updateUrl: null });
    expect(policy.blocked).toEqual([]);
    expect(policy.flags).toEqual(FLAG_DEFAULTS);
    expect(policy.minimumContract).toBe(1);
  });

  it('reports invalid settings by name only, never by value', () => {
    const secretLooking = 'sk-live-do-not-print';
    for (const [name, value] of [['CLIENT_MIN_VERSION_IOS', secretLooking], ['CLIENT_STORE_URL_ANDROID', `http://${secretLooking}.example`], ['CLIENT_BLOCKED_BUILDS', secretLooking], ['FEATURE_FLAGS', `typo=on,${secretLooking}`], ['CLIENT_MIN_API_CONTRACT', '99']] as const) {
      let failure: unknown;
      try { readClientPolicy({ [name]: value }); } catch (error) { failure = error; }
      expect(failure, name).toBeInstanceOf(ConfigurationError);
      expect((failure as Error).message).toContain(name);
      expect((failure as Error).message).not.toContain(secretLooking);
    }
  });

  it('refuses a flag name it does not know and a store link that is not https', () => {
    expect(() => readClientPolicy({ FEATURE_FLAGS: 'voice_captur=off' })).toThrow(ConfigurationError);
    expect(() => readClientPolicy({ CLIENT_STORE_URL_IOS: 'http://store.example/app' })).toThrow(ConfigurationError);
    expect(readClientPolicy({ CLIENT_STORE_URL_IOS: 'https://store.example/app' }).platforms.ios.updateUrl).toBe('https://store.example/app');
  });

  it('refuses to start when the latest version sits below the minimum, naming the setting and no value', () => {
    let failure: unknown;
    try { readClientPolicy({ CLIENT_MIN_VERSION_ANDROID: '0.3.0', CLIENT_LATEST_VERSION_ANDROID: '0.2.0' }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ConfigurationError);
    expect((failure as Error).message).toContain('CLIENT_LATEST_VERSION_ANDROID');
    expect((failure as Error).message).not.toContain('CLIENT_LATEST_VERSION_IOS');
    expect((failure as Error).message).not.toContain('0.2.0');
    expect(() => readClientPolicy({ CLIENT_MIN_VERSION_IOS: '0.3.0', CLIENT_LATEST_VERSION_IOS: '0.2.9' })).toThrow(/CLIENT_LATEST_VERSION_IOS/);
  });

  it('accepts a latest version equal to or above the minimum, and a latest set without a minimum above the default', () => {
    expect(readClientPolicy({ CLIENT_MIN_VERSION_ANDROID: '0.3.0', CLIENT_LATEST_VERSION_ANDROID: '0.3.0' }).platforms.android.latestVersion).toBe('0.3.0');
    expect(readClientPolicy({ CLIENT_MIN_VERSION_ANDROID: '0.3.0', CLIENT_LATEST_VERSION_ANDROID: '0.4.1' }).platforms.android.latestVersion).toBe('0.4.1');
    expect(readClientPolicy({ CLIENT_LATEST_VERSION_IOS: '0.2.0' }).platforms.ios).toMatchObject({ minimumVersion: '0.1.0', latestVersion: '0.2.0' });
  });
});

describe('minimum-version policy on the API', () => {
  const env = { CLIENT_MIN_VERSION_IOS: '0.2.0', CLIENT_STORE_URL_IOS: 'https://store.example/plan-pal' };

  it('answers 426 UPGRADE_REQUIRED with machine-readable fields before sign-in or any data access', async () => {
    const app = build(env);
    const response = await get(app, client('ios/0.1.0/7', '1'));
    expect(response.statusCode).toBe(426);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().error).toMatchObject({
      code: 'UPGRADE_REQUIRED', reason: 'below_minimum', platform: 'ios', minimum_version: '0.2.0', update_url: 'https://store.example/plan-pal',
    });
    expect(response.json().error.requestId).toEqual(expect.any(String));
    expect(touched).toBe(0);
  });

  it('serves a build at or above the minimum, and each platform has its own minimum', async () => {
    const app = build(env);
    expect((await get(app, client('ios/0.2.0/8'))).statusCode).toBe(401); // reached the sign-in check
    expect((await get(app, { ...client('ios/0.10.0/9'), ...AUTH })).statusCode).not.toBe(426);
    expect((await get(app, client('android/0.1.0/1'))).statusCode).toBe(401); // android minimum is still 0.1.0
  });

  it('serves clients that send no header, a malformed header or a newer contract (web, tests, older native builds)', async () => {
    const app = build(env);
    for (const headers of [{}, client('ios/0.0.1/1x'), client('web/0.0.1'), client('ios/0.2.0/1', '2')]) {
      expect((await get(app, headers)).statusCode, JSON.stringify(headers)).toBe(401);
    }
  });

  it('refuses a client built for a contract below the served minimum', async () => {
    const app = build({ CLIENT_MIN_API_CONTRACT: '1' });
    expect((await get(app, client('android/0.1.0/1', '0'))).json().error).toMatchObject({ code: 'UPGRADE_REQUIRED', reason: 'contract_too_old' });
    expect(evaluateClient(readClientPolicy({}), parseClientHeaders('ios/0.1.0', '1'))).toEqual({ supported: true });
  });

  it('does not block CORS preflight or the policy endpoint, and does not touch non-API routes', async () => {
    const app = build(env, { allowedOrigins: ['https://app.example'] });
    const preflight = await app.inject({ method: 'OPTIONS', url: '/api/v1/me', headers: { origin: 'https://app.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-plan-pal-client,x-plan-pal-api-contract', ...client('ios/0.1.0') } });
    expect(preflight.statusCode).toBe(204);
    expect((await get(app, client('ios/0.1.0'), '/api/v1/client-policy')).statusCode).toBe(200);
    expect((await get(app, client('ios/0.1.0'), '/health/live')).statusCode).toBe(200);
  });

  it('logs version strings only: no token, no raw header text', async () => {
    const entries: AccessLogEntry[] = [];
    const app = build(env, { accessLog: (entry: AccessLogEntry) => entries.push(entry) });
    await get(app, { ...client('ios/0.1.0/7', '1'), authorization: 'Bearer owner-secret-token' });
    await get(app, client('ios/0.1.0/7-DROP TABLE'));
    await app.close();
    apps.pop();
    expect(entries[0]).toMatchObject({ status: 426, error_code: 'UPGRADE_REQUIRED', client: 'ios/0.1.0/7' });
    expect(entries[1]?.client).toBeUndefined();
    expect(JSON.stringify(entries)).not.toMatch(/owner-secret-token|DROP/);
  });
});

describe('GET /api/v1/client-policy', () => {
  it('is public and returns versions, store links and flag defaults', async () => {
    const app = build({ CLIENT_MIN_VERSION_IOS: '0.2.0', CLIENT_LATEST_VERSION_IOS: '0.3.0', CLIENT_STORE_URL_IOS: 'https://store.example/plan-pal' });
    const response = await get(app, {}, '/api/v1/client-policy');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      contract: { current: 1, minimum: 1 },
      platforms: {
        ios: { minimum_version: '0.2.0', latest_version: '0.3.0', update_url: 'https://store.example/plan-pal' },
        android: { minimum_version: '0.1.0', latest_version: '0.1.0', update_url: null },
      },
      flags: { voice_capture: true, command_assistant: true },
      client: { status: 'unknown' },
    });
    expect(touched).toBe(0);
  });

  it('tells a known client whether it is still supported, even while blocked elsewhere', async () => {
    const app = build({ CLIENT_MIN_VERSION_IOS: '0.2.0' });
    expect((await get(app, client('ios/0.1.0/1'), '/api/v1/client-policy')).json().client).toEqual({ status: 'update_required' });
    expect((await get(app, client('ios/0.2.0/1'), '/api/v1/client-policy')).json().client).toEqual({ status: 'supported' });
  });

  it('answers only GET', async () => {
    const app = build();
    const response = await app.inject({ method: 'POST', url: '/api/v1/client-policy', payload: {} });
    expect(response.statusCode).toBe(401);
  });
});

describe('server mitigation without a client release', () => {
  it('blocks one bad build (and only that build) when CLIENT_BLOCKED_BUILDS names it', async () => {
    const app = build({ CLIENT_BLOCKED_BUILDS: 'ios/0.1.0/7, android/0.1.5' });
    expect((await get(app, client('ios/0.1.0/7'))).json().error).toMatchObject({ code: 'UPGRADE_REQUIRED', reason: 'blocked_build' });
    expect((await get(app, client('ios/0.1.0/8'))).statusCode).toBe(401);
    expect((await get(app, client('ios/0.1.0'))).statusCode).toBe(401); // build unknown: a build-specific block does not match
    expect((await get(app, client('android/0.1.5/1'))).json().error.reason).toBe('blocked_build');
    expect((await get(app, client('android/0.1.5'))).json().error.reason).toBe('blocked_build');
    expect((await get(app, client('android/0.1.6/1'))).statusCode).toBe(401);
  });

  it('switches off one risky feature with FEATURE_FLAGS and leaves the rest alone', async () => {
    const interpreter: InterpreterProvider & { calls: number } = { calls: 0, async interpret() { this.calls++; return { kind: 'timeout' }; } };
    const commands = { provider: interpreter, model: 'm', allowedOwners: new Set([OWNER]) };
    const on = build({}, { commands });
    const off = build({ FEATURE_FLAGS: 'command_assistant=off' }, { commands });
    const interpret = (app: ReturnType<typeof build>) => app.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: AUTH, payload: { text: 'Plan my week', timezone_hint: 'Europe/Istanbul' } });
    expect((await interpret(on)).statusCode).not.toBe(503);
    const before = interpreter.calls;
    const refused = await interpret(off);
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(interpreter.calls).toBe(before); // the provider is never reached
    expect((await get(off, client('ios/0.1.0/1'), '/api/v1/client-policy')).json().flags).toEqual({ voice_capture: true, command_assistant: false });
    // Sign-in still comes first: an anonymous caller learns nothing about the switch.
    expect((await off.inject({ method: 'POST', url: '/api/v1/commands/interpret', payload: {} })).statusCode).toBe(401);
  });

  it('switches off voice capture without touching command routes', async () => {
    const app = build({ FEATURE_FLAGS: 'voice_capture=off' });
    const voice = await app.inject({ method: 'POST', url: '/api/v1/transcriptions', headers: { ...AUTH, 'content-type': 'multipart/form-data; boundary=x' }, payload: '--x--' });
    expect(voice.statusCode).toBe(503);
    expect(voice.json().error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(touched).toBe(0);
  });

  it('ignores flags it does not know in a client request', async () => {
    const app = build();
    const response = await get(app, { ...client('ios/0.1.0/1'), 'x-plan-pal-flags': 'made_up=on' }, '/api/v1/client-policy');
    expect(response.statusCode).toBe(200);
    expect(response.json().flags).not.toHaveProperty('made_up');
  });
});
