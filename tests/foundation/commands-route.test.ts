/**
 * DC-021 without a database: gating order, input validation, the OpenAI
 * adapter (no tools, store:false, no retries) and configuration.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { DatabaseDependency } from '../../apps/api/src/database.js';
import { commandsConfig } from '../../apps/api/src/modules/commands/config.js';
import { buildInterpreterParams, createOpenAIInterpreter, type InterpreterProvider } from '../../apps/api/src/modules/commands/provider.js';
import { INTERPRETATION_SCHEMA, parseInterpretation, PROVIDER_SCHEMA, PROVIDER_UNSUPPORTED_KEYWORDS } from '../../apps/api/src/modules/commands/intent-schema.js';

const PAID = '11111111-1111-4111-8111-111111111111';
const FREE = '22222222-2222-4222-8222-222222222222';
const identity = { async verify(token: string) {
  if (token === 'paid') return { ownerId: PAID, sessionId: 'p' };
  if (token === 'free') return { ownerId: FREE, sessionId: 'f' };
  throw new Error('bad');
} };
let touched = 0;
const database: DatabaseDependency = { async ping() {}, async close() {}, async transaction() { touched++; throw new Error('the database must not be reached in these tests'); } };
const provider: InterpreterProvider & { calls: number } = { calls: 0, async interpret() { this.calls++; return { kind: 'timeout' }; } };
const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); touched = 0; provider.calls = 0; });
const build = (enabled = true) => { const app = createApp({ database, identity, ...(enabled ? { commands: { provider, model: 'm', allowedOwners: new Set([PAID]) } } : {}) }); apps.push(app); return app; };
const post = (app: ReturnType<typeof build>, token: string | null, payload: unknown) =>
  app.inject({ method: 'POST', url: '/api/v1/commands/interpret', payload: payload as object, headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('POST /api/v1/commands/interpret: checks before any data or provider access', () => {
  it('requires sign-in (401)', async () => {
    expect((await post(build(), null, { text: 'Plan my week' })).statusCode).toBe(401);
  });
  it('is off by default (503), touching nothing', async () => {
    const response = await post(build(false), 'paid', { text: 'Plan my week' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('PROVIDER_UNAVAILABLE');
    expect([touched, provider.calls]).toEqual([0, 0]);
  });
  it('Free gets 429 QUOTA_EXHAUSTED before the database or provider', async () => {
    const response = await post(build(), 'free', { text: 'Plan my week' });
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect([touched, provider.calls]).toEqual([0, 0]);
  });
  it('validates the body against CommandInterpret (422)', async () => {
    const app = build();
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) }, { text: 'Plan', extra: 1 }, { text: 42 }]) {
      const response = await post(app, 'paid', body);
      expect(response.statusCode, JSON.stringify(body)).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect([touched, provider.calls]).toEqual([0, 0]);
  });
  it('rejects ownership fields in the body like every route (DC-003)', async () => {
    const response = await post(build(), 'paid', { text: 'Plan my week', owner_id: FREE });
    expect(response.statusCode).toBe(422);
    expect([touched, provider.calls]).toEqual([0, 0]);
  });
});

describe('OpenAI interpreter adapter (no network)', () => {
  const request = { model: 'm', instructions: 'i', input: 'Plan my week', maxOutputTokens: 800, timeoutMs: 1000 };
  it('sends a strict JSON schema, store:false, and no tools', () => {
    const params = buildInterpreterParams(request);
    expect(params).toEqual({ model: 'm', instructions: 'i', input: 'Plan my week', max_output_tokens: 800, store: false,
      text: { format: { type: 'json_schema', name: 'plan_pal_command', strict: true, schema: PROVIDER_SCHEMA } } });
    expect(Object.keys(params)).not.toContain('tools');
  });
  const client = (create: (body: unknown, options: unknown) => Promise<unknown>) => ({ responses: { create } }) as never;
  it('maps output, refusal, incomplete, timeout and errors', async () => {
    let options: unknown;
    const ok = createOpenAIInterpreter(client(async (_b, o) => { options = o; return { status: 'completed', output: [], output_text: '{"x":1}' }; }));
    expect(await ok.interpret(request)).toEqual({ kind: 'output', text: '{"x":1}' });
    expect(options).toMatchObject({ maxRetries: 0, timeout: 1000 });
    const refusal = createOpenAIInterpreter(client(async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] })));
    expect(await refusal.interpret(request)).toEqual({ kind: 'refusal' });
    const incomplete = createOpenAIInterpreter(client(async () => ({ status: 'incomplete', output: [] })));
    expect(await incomplete.interpret(request)).toEqual({ kind: 'incomplete' });
    const slow = createOpenAIInterpreter(client((_b, o) => new Promise((_r, reject) => (o as { signal: AbortSignal }).signal.addEventListener('abort', () => reject(new Error('aborted'))))));
    expect(await slow.interpret({ ...request, timeoutMs: 20 })).toEqual({ kind: 'timeout' });
    const broken = createOpenAIInterpreter(client(async () => { throw new Error('socket'); }));
    expect(await broken.interpret(request)).toEqual({ kind: 'error', httpStatus: null });
  });
});

describe('provider schema (review: OpenAI strict mode)', () => {
  /** Every schema node with its path, so a failure names the exact place. */
  const nodes = (node: unknown, at = '$'): Array<[string, Record<string, unknown>]> => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return [];
    const record = node as Record<string, unknown>;
    const out: Array<[string, Record<string, unknown>]> = [[at, record]];
    for (const [key, value] of Object.entries(record.properties as object ?? {})) out.push(...nodes(value, `${at}.${key}`));
    if (record.items) out.push(...nodes(record.items, `${at}[]`));
    return out;
  };
  it('contains none of the length, size or range keywords strict mode may reject', () => {
    for (const [at, node] of nodes(PROVIDER_SCHEMA)) {
      for (const keyword of PROVIDER_UNSUPPORTED_KEYWORDS) expect(node, `${at} has ${keyword}`).not.toHaveProperty(keyword);
    }
  });
  it('keeps strict-mode structure: every object closed, every property required', () => {
    for (const [at, node] of nodes(PROVIDER_SCHEMA)) {
      if (!node.properties) continue;
      expect(node.additionalProperties, at).toBe(false);
      expect([...(node.required as string[])].sort(), at).toEqual(Object.keys(node.properties as object).sort());
    }
  });
  it('the limits are still enforced on the server (local check keeps them)', () => {
    const base = { intent: 'create_task', unsupported_request: null, target: { title_phrase: null, task_id: null },
      changes: { title: 'x', notes: null, duration_minutes: null, deadline: null }, when: null,
      plan: { range: null, include_Q3: null, include_Q4: null }, ambiguities: [] };
    expect(parseInterpretation(JSON.stringify(base))).not.toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...base, changes: { ...base.changes, title: 'x'.repeat(121) } }))).toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...base, ambiguities: ['a', 'b', 'c', 'd'] }))).toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...base, changes: { ...base.changes, duration_minutes: 0 } }))).toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...base, when: 'x'.repeat(121) }))).toBeNull();
    expect(JSON.stringify(INTERPRETATION_SCHEMA)).toContain('maxLength'); // the local schema is the strict one
  });
});

describe('rate limits (review: the 429 path was untested)', () => {
  it('one interpretation in flight per owner: a second one at the same time is 429 RATE_LIMITED', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slowDb: DatabaseDependency = { async ping() {}, async close() {}, async transaction() { await held; throw new Error('stop here'); } };
    const app = createApp({ database: slowDb, identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]) } });
    apps.push(app);
    const first = post(app, 'paid', { text: 'Plan my week' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await post(app, 'paid', { text: 'Plan my week' });
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe('RATE_LIMITED');
    release();
    expect((await first).statusCode).toBe(500); // the held request then fails on the stand-in database, as designed here
    expect((await post(app, 'paid', { text: 'Plan my week' })).statusCode).toBe(500); // in-flight slot released
  });
  it('at most N per owner per rolling minute, then 429 until the minute has passed', async () => {
    let now = Date.parse('2026-12-16T10:00:00Z');
    const app = createApp({ database, identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]), perMinute: 3, now: () => now } });
    apps.push(app);
    for (let i = 0; i < 3; i++) expect((await post(app, 'paid', { text: 'Plan my week' })).statusCode).toBe(500); // reached the (throwing) database
    const limited = await post(app, 'paid', { text: 'Plan my week' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many commands in the last minute. Wait a moment and try again.' });
    expect(touched).toBe(3); // the limited request never reached the database or the provider
    now += 60_001;
    expect((await post(app, 'paid', { text: 'Plan my week' })).statusCode).toBe(500);
    expect(touched).toBe(4);
  });
  it('invalid or refused requests do not use up the limit', async () => {
    const app = createApp({ database, identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]), perMinute: 1 } });
    apps.push(app);
    for (let i = 0; i < 5; i++) expect((await post(app, 'paid', { text: '' })).statusCode).toBe(422);
    expect((await post(app, 'paid', { text: 'Plan my week' })).statusCode).toBe(500);
  });
});

describe('commands configuration', () => {
  it('is off unless COMMANDS_ENABLED=true', () => {
    expect(commandsConfig({})).toBeUndefined();
    expect(commandsConfig({ COMMANDS_ENABLED: 'false', OPENAI_API_KEY: 'sk-x' })).toBeUndefined();
  });
  it('fails startup naming fields only, never values', () => {
    let message = '';
    try { commandsConfig({ COMMANDS_ENABLED: 'true', OPENAI_API_KEY: 'sk-secret-123', OPENAI_MODEL_ID: '', COMMANDS_ALLOWED_OWNERS: ' ' }); } catch (error) { message = (error as Error).message; }
    expect(message).toBe('Invalid environment configuration: OPENAI_MODEL_ID, COMMANDS_ALLOWED_OWNERS.');
    expect(message).not.toContain('sk-secret-123');
  });
  it('reads a complete configuration', () => {
    const config = commandsConfig({ COMMANDS_ENABLED: 'true', OPENAI_API_KEY: 'sk-x', OPENAI_MODEL_ID: 'gpt-6.1-sol', COMMANDS_ALLOWED_OWNERS: PAID.toUpperCase() });
    expect([...config!.allowedOwners]).toEqual([PAID]);
    expect(config!.model).toBe('gpt-6.1-sol');
  });
});
