/**
 * DC-029 without a database: size limits, per-owner limits (429 + Retry-After),
 * bounded provider retries inside one 20 s deadline, and the redacted access log.
 * Fake identity, fake providers, stand-in databases. No network, no provider key.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.js';
import type { DatabaseDependency } from '../../apps/api/src/database.js';
import type { IdentityVerifier } from '../../apps/api/src/modules/identity/auth.js';
import type { InterpreterOutcome, InterpreterProvider, InterpreterRequest } from '../../apps/api/src/modules/commands/provider.js';
import type { TranscriptionOutcome, TranscriptionProvider, TranscriptionRequest } from '../../apps/api/src/modules/transcription/provider.js';
import { MAX_UPLOAD_BYTES } from '../../apps/api/src/modules/transcription/wav.js';
import { isTransientFailure, LIMITS, OwnerThrottle, readOwnerLimits, withBoundedRetry } from '../../apps/api/src/security/limits.js';
import type { AccessLogEntry } from '../../apps/api/src/security/access-log.js';
import { multipart, wav, wavWithMarker } from '../fixtures/security/audio.js';

const PAID = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const identity: IdentityVerifier = { async verify(token) {
  if (token === 'paid') return { ownerId: PAID, sessionId: 's-paid' };
  if (token === 'other') return { ownerId: OTHER, sessionId: 's-other' };
  throw new Error('bad token');
} };
const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });
type App = ReturnType<typeof createApp>;
const keep = (app: App) => { apps.push(app); return app; };
const MINUTE = 60_000;
const DAY = 86_400_000;

class FakeTranscriber implements TranscriptionProvider {
  calls: TranscriptionRequest[] = [];
  constructor(private readonly outcomes: TranscriptionOutcome[] = [], private readonly fallback: TranscriptionOutcome = { kind: 'text', text: 'Buy milk' }) {}
  async transcribe(request: TranscriptionRequest) { this.calls.push({ ...request }); return this.outcomes.shift() ?? this.fallback; }
}
class FakeInterpreter implements InterpreterProvider {
  calls: InterpreterRequest[] = [];
  constructor(private readonly outcomes: InterpreterOutcome[] = [], private readonly fallback: InterpreterOutcome = { kind: 'refusal' }) {}
  async interpret(request: InterpreterRequest) { this.calls.push({ ...request }); return this.outcomes.shift() ?? this.fallback; }
}
/** Commands need a database; this one answers the two command queries with an empty owner. */
function commandDatabase(onQuery: (sql: string) => void = () => {}): DatabaseDependency {
  return {
    async ping() {}, async close() {},
    async transaction(work) {
      const client = { async query(sql: string, params: unknown[] = []) {
        onQuery(sql);
        if (/INSERT INTO command_drafts/i.test(sql)) {
          const [owner_id, intent, payload, candidates, questions] = params as [string, string | null, string | null, string, string];
          return { rows: [{ id: '44444444-4444-4444-8444-444444444444', owner_id, version: '1', intent, payload: payload === null ? null : JSON.parse(payload),
            candidates: JSON.parse(candidates), clarification_questions: JSON.parse(questions), expires_at: new Date(Date.now() + 600_000) }] };
        }
        return { rows: [] };
      } };
      return work(client as never);
    },
  };
}
const audioUpload = async (app: App, token = 'paid', bytes = wav(1)) => {
  const body = await multipart([{ name: 'audio', bytes }]);
  return app.inject({ method: 'POST', url: '/api/v1/transcriptions', payload: body.payload, headers: { ...body.headers, authorization: `Bearer ${token}` } });
};
const interpret = (app: App, text: string, token = 'paid') =>
  app.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: { authorization: `Bearer ${token}` }, payload: { text } });

describe('DC-029 limits configuration', () => {
  it('defaults match the documented limits table and Section 12 (20 s, bounded retries)', () => {
    expect(LIMITS).toMatchObject({ jsonBodyBytes: 65_536, audioUploadBytes: MAX_UPLOAD_BYTES, audioSeconds: 30, commandTextChars: 2000,
      transcriptTextChars: 2000, providerTimeoutMs: 20_000, providerMaxAttempts: 2, transcriptionsPerMinute: 6, commandsPerMinute: 10 });
    expect(readOwnerLimits({})).toEqual({ transcription: { perMinute: 6, perDay: 300 }, commands: { perMinute: 10, perDay: 500 } });
  });
  it('reads overrides and names bad variables only, never their values', () => {
    expect(readOwnerLimits({ TRANSCRIPTIONS_PER_MINUTE: '2', TRANSCRIPTIONS_PER_DAY: '20', COMMANDS_PER_MINUTE: ' 3 ', COMMANDS_PER_DAY: '9' }))
      .toEqual({ transcription: { perMinute: 2, perDay: 20 }, commands: { perMinute: 3, perDay: 9 } });
    for (const [name, value] of [['TRANSCRIPTIONS_PER_MINUTE', '0'], ['COMMANDS_PER_DAY', 'lots-SECRET-VALUE'], ['COMMANDS_PER_MINUTE', '1e3'], ['TRANSCRIPTIONS_PER_DAY', '-5'], ['COMMANDS_PER_MINUTE', '121']]) {
      expect(() => readOwnerLimits({ [name!]: value })).toThrow(name);
      try { readOwnerLimits({ [name!]: value }); } catch (error) { expect(String(error)).not.toContain(value); }
    }
    expect(() => readOwnerLimits({ COMMANDS_PER_MINUTE: '20', COMMANDS_PER_DAY: '5' })).toThrow('COMMANDS_PER_DAY');
  });
});

describe('DC-029 OwnerThrottle (per-owner rolling limits)', () => {
  it('admits up to the minute limit, then reports when the oldest slot frees', () => {
    const throttle = new OwnerThrottle({ perMinute: 2, perDay: 100 });
    const t0 = 1_000_000;
    expect(throttle.take('a', t0)).toEqual({ ok: true });
    expect(throttle.take('a', t0 + 10_000)).toEqual({ ok: true });
    expect(throttle.take('a', t0 + 20_000)).toEqual({ ok: false, window: 'minute', retryAfterSeconds: 40 });
    expect(throttle.take('b', t0 + 20_000)).toEqual({ ok: true }); // owners never share a budget
    expect(throttle.take('a', t0 + MINUTE)).toEqual({ ok: true });
  });
  it('enforces the 24 h limit separately and refused requests use nothing up', () => {
    const throttle = new OwnerThrottle({ perMinute: 10, perDay: 3 });
    const t0 = 5_000_000;
    for (let i = 0; i < 3; i++) expect(throttle.take('a', t0 + i * MINUTE).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(throttle.take('a', t0 + 3 * MINUTE + i)).toMatchObject({ ok: false, window: 'day' });
    expect(throttle.take('a', t0 + DAY - 1)).toEqual({ ok: false, window: 'day', retryAfterSeconds: 1 });
    expect(throttle.take('a', t0 + DAY).ok).toBe(true); // the first slot has rolled out
  });
  it('keeps memory bounded: idle owners are swept, then the least recently used', () => {
    const throttle = new OwnerThrottle({ perMinute: 5, perDay: 5 }, 100);
    for (let i = 0; i < 100; i++) throttle.take(`old-${i}`, 0);
    for (let i = 0; i < 150; i++) throttle.take(`new-${i}`, DAY + i);
    expect(throttle.trackedOwners).toBeLessThanOrEqual(100);
  });
});

describe('DC-029 bounded retries (Section 12)', () => {
  it('only connection failures and gateway errors are transient', () => {
    expect([null, 502, 503, 504].map((httpStatus) => isTransientFailure({ kind: 'error', httpStatus }))).toEqual([true, true, true, true]);
    expect([400, 401, 408, 409, 429, 500].map((httpStatus) => isTransientFailure({ kind: 'error', httpStatus }))).toEqual([false, false, false, false, false, false]);
    expect(isTransientFailure({ kind: 'timeout' })).toBe(false);
  });
  it('retries a transient failure once, inside the same deadline, then stops', async () => {
    let clock = 0;
    const budgets: number[] = [];
    const sleeps: number[] = [];
    const outcome = await withBoundedRetry(async (timeoutMs) => { budgets.push(timeoutMs); clock += 3_000; return { kind: 'error' as const, httpStatus: 503 }; },
      { timeoutMs: 20_000, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
    expect(outcome).toEqual({ kind: 'error', httpStatus: 503 });
    expect(budgets).toEqual([20_000, 16_750]); // the second attempt only gets what is left of the 20 s
    expect(sleeps).toEqual([250]);
  });
  it('never retries a timeout, a refusal, the provider 429 or a 500, and stops when too little time is left', async () => {
    for (const result of [{ kind: 'timeout' }, { kind: 'refusal' }, { kind: 'error', httpStatus: 429 }, { kind: 'error', httpStatus: 500 }]) {
      let calls = 0;
      await withBoundedRetry(async () => { calls++; return result; }, { timeoutMs: 20_000, sleep: async () => {} });
      expect(calls).toBe(1);
    }
    let clock = 0, calls = 0;
    await withBoundedRetry(async () => { calls++; clock += 18_500; return { kind: 'error', httpStatus: null }; }, { timeoutMs: 20_000, now: () => clock, sleep: async () => {} });
    expect(calls).toBe(1); // 1.5 s left is below the 2 s minimum: report the failure now
  });
});

describe('DC-029 transcription: per-owner limits and bounded retry', () => {
  const build = (provider: FakeTranscriber, limits = { perMinute: 2, perDay: 3 }, now?: () => number) =>
    keep(createApp({ identity, transcription: { provider, model: 'm', allowedOwners: new Set([PAID, OTHER]), limits, ...(now ? { now } : {}) } }));

  it('quota yields 429 RATE_LIMITED with Retry-After, before the provider, per owner', async () => {
    let now = Date.parse('2026-12-16T10:00:00Z');
    const provider = new FakeTranscriber();
    const app = build(provider, { perMinute: 2, perDay: 3 }, () => now);
    for (let i = 0; i < 2; i++) expect((await audioUpload(app)).statusCode).toBe(200);
    const limited = await audioUpload(app);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toMatchObject({ code: 'RATE_LIMITED', message: 'Too many recordings in the last minute. Wait a moment and try again, or type the task.' });
    expect(limited.headers['retry-after']).toBe('60');
    expect(provider.calls).toHaveLength(2);
    expect((await audioUpload(app, 'other')).statusCode).toBe(200); // another owner is unaffected
    now += MINUTE;
    expect((await audioUpload(app)).statusCode).toBe(200);
    now += MINUTE;
    const daily = await audioUpload(app);
    expect(daily.statusCode).toBe(429);
    expect(daily.json().error.message).toBe('You have reached the daily limit for voice capture. You can still add tasks by typing.');
    expect(Number(daily.headers['retry-after'])).toBe(DAY / 1000 - 120);
    expect(provider.calls).toHaveLength(4);
  });
  it('invalid recordings do not use up the limit', async () => {
    const provider = new FakeTranscriber();
    const app = build(provider, { perMinute: 1, perDay: 1 });
    for (let i = 0; i < 3; i++) expect((await audioUpload(app, 'paid', wav(31))).statusCode).toBe(422);
    expect((await audioUpload(app)).statusCode).toBe(200);
  });
  it('a recording is sent once, as the voice page promises: even a transient failure is not retried', async () => {
    expect(LIMITS.transcriptionMaxAttempts).toBe(1);
    const provider = new FakeTranscriber([{ kind: 'error', httpStatus: 503 }]);
    const response = await audioUpload(build(provider));
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Transcription is unavailable right now. Nothing was saved. Try again or type the task.' });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.timeoutMs).toBe(20_000);
  });
  it('an outage stays bounded: one attempt per recording, then 503, for every failure kind', async () => {
    for (const outcome of [{ kind: 'error', httpStatus: null }, { kind: 'timeout' }, { kind: 'error', httpStatus: 500 }, { kind: 'error', httpStatus: 429 }] as TranscriptionOutcome[]) {
      const provider = new FakeTranscriber([], outcome);
      expect((await audioUpload(build(provider))).statusCode).toBe(503);
      expect(provider.calls).toHaveLength(1);
    }
  });
  it('oversized upload is rejected (422) and a full 30 s recording still fits under the JSON body cap', async () => {
    const provider = new FakeTranscriber();
    const app = build(provider, { perMinute: 5, perDay: 5 });
    const big = await multipart([{ name: 'audio', bytes: new Uint8Array(MAX_UPLOAD_BYTES + 20_000) }]);
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/transcriptions', payload: big.payload, headers: { ...big.headers, authorization: 'Bearer paid' } });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'The upload is too large.' });
    expect(provider.calls).toHaveLength(0);
    expect(wav(30).length).toBeGreaterThan(LIMITS.jsonBodyBytes);
    expect((await audioUpload(app, 'paid', wav(30))).statusCode).toBe(200);
  });
});

describe('DC-029 commands: daily limit and bounded retry', () => {
  it('the 24 h limit yields 429 with Retry-After before the provider', async () => {
    let now = Date.parse('2026-12-16T10:00:00Z');
    const provider = new FakeInterpreter();
    const app = keep(createApp({ database: commandDatabase(), identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]), perMinute: 2, perDay: 3, now: () => now } }));
    for (let i = 0; i < 3; i++) { expect((await interpret(app, 'Plan my week')).statusCode).toBe(200); now += MINUTE; }
    const limited = await interpret(app, 'Plan my week');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toMatchObject({ code: 'RATE_LIMITED', message: 'You have reached the daily limit for commands. You can still add and plan tasks yourself.' });
    expect(Number(limited.headers['retry-after'])).toBe(DAY / 1000 - 180);
    expect(provider.calls).toHaveLength(3);
  });
  it('the minute limit now also says when to retry', async () => {
    const provider = new FakeInterpreter();
    const now = Date.parse('2026-12-16T10:00:00Z');
    const app = keep(createApp({ database: commandDatabase(), identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]), perMinute: 1, now: () => now } }));
    expect((await interpret(app, 'Plan my week')).statusCode).toBe(200);
    const limited = await interpret(app, 'Plan my week');
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
  });
  it('retries a dropped connection once; a persistent outage is 503 after exactly two attempts, nothing stored', async () => {
    const recovered = new FakeInterpreter([{ kind: 'error', httpStatus: null }]);
    const app = keep(createApp({ database: commandDatabase(), identity, commands: { provider: recovered, model: 'm', allowedOwners: new Set([PAID]) } }));
    expect((await interpret(app, 'Plan my week')).statusCode).toBe(200);
    expect(recovered.calls).toHaveLength(2);
    const inserts: string[] = [];
    const down = new FakeInterpreter([], { kind: 'error', httpStatus: 503 });
    const broken = keep(createApp({ database: commandDatabase((sql) => { if (/INSERT/i.test(sql)) inserts.push(sql); }), identity, commands: { provider: down, model: 'm', allowedOwners: new Set([PAID]) } }));
    expect((await interpret(broken, 'Plan my week')).statusCode).toBe(503);
    expect(down.calls).toHaveLength(2);
    expect(down.calls.every((call) => call.timeoutMs <= 20_000)).toBe(true);
    expect(inserts.filter((sql) => /command_drafts/i.test(sql))).toHaveLength(0);
  });
});

describe('DC-029 JSON body size limit', () => {
  const touched: string[] = [];
  const database: DatabaseDependency = { async ping() {}, async close() {}, async transaction() { touched.push('db'); throw new Error('stand-in database'); },
    async ownsResource() { return true; } };
  it('a body over 64 KiB is refused before identity-dependent work or the database', async () => {
    touched.length = 0;
    const app = keep(createApp({ database, identity }));
    const response = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: 'Bearer paid' }, payload: { title: 'x', notes: 'n'.repeat(LIMITS.jsonBodyBytes) } });
    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', requestId: expect.any(String) });
    expect(touched).toHaveLength(0);
  });
  it('the largest contract-valid bodies still fit: every character escaped as a surrogate pair', async () => {
    touched.length = 0;
    const app = keep(createApp({ database, identity }));
    const emoji = (n: number) => '\u{1F600}'.repeat(n);
    const payload = JSON.stringify({ title: emoji(120), notes: emoji(2000), consequence: emoji(500) })
      .replace(/[\u0080-￿]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`); // 12 bytes per emoji
    expect(Buffer.byteLength(payload)).toBeGreaterThan(30_000);
    expect(Buffer.byteLength(payload)).toBeLessThan(LIMITS.jsonBodyBytes);
    const response = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: 'Bearer paid', 'content-type': 'application/json' }, payload });
    expect(response.statusCode).toBe(500); // parsed, validated and reached the (throwing) stand-in database
    expect(touched).toHaveLength(1);
  });
  it('a small but deeply nested body is 422, not a stack overflow 500 (hole found in DC-029)', async () => {
    touched.length = 0;
    const app = keep(createApp({ database, identity }));
    for (const [depth, where] of [[5000, 'body'], [33, 'body'], [5000, 'array']] as const) {
      const payload = where === 'array' ? '['.repeat(depth) + ']'.repeat(depth) : '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
      expect(Buffer.byteLength(payload)).toBeLessThan(LIMITS.jsonBodyBytes);
      const response = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: 'Bearer paid', 'content-type': 'application/json' }, payload });
      expect(response.statusCode, `${where} ${depth}`).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(touched).toHaveLength(0);
  });
  it('command text over 2000 characters is 422 and never reaches the provider', async () => {
    const provider = new FakeInterpreter();
    const app = keep(createApp({ database: commandDatabase(), identity, commands: { provider, model: 'm', allowedOwners: new Set([PAID]) } }));
    expect((await interpret(app, 'a'.repeat(2001))).statusCode).toBe(422);
    expect(provider.calls).toHaveLength(0);
  });
});

describe('DC-029 redacted access log', () => {
  const SECRET = 'PRIVATE-MARKER-7f3a';
  const collect = () => { const lines: AccessLogEntry[] = []; return { lines, sink: (entry: AccessLogEntry) => { lines.push(entry); } }; };
  const allowed = ['at', 'request_id', 'method', 'route', 'status', 'ms', 'error_code', 'error_type'];

  it('writes one allow-listed line per response; no task text, query, token, transcript, audio or error message', async () => {
    const { lines, sink } = collect();
    // A stand-in database that fails the way pg does: its message quotes the row values.
    const database: DatabaseDependency = { async ping() {}, async close() {},
      async transaction() { throw Object.assign(new Error(`duplicate key value (title)=(${SECRET})`), { detail: SECRET }); } };
    const transcriber = new FakeTranscriber([], { kind: 'text', text: `${SECRET} transcript` });
    const interpreter = new FakeInterpreter();
    const app = keep(createApp({ database, identity: { async verify(token) { if (token.includes(SECRET)) return { ownerId: PAID, sessionId: 's' }; throw new Error(SECRET); } },
      transcription: { provider: transcriber, model: 'm', allowedOwners: new Set([PAID]) },
      commands: { provider: interpreter, model: 'm', allowedOwners: new Set([PAID]) }, accessLog: sink }));
    const auth = { authorization: `Bearer token-${SECRET}` };
    const responses = [
      await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: auth, payload: { title: SECRET, notes: SECRET } }),
      await app.inject({ method: 'GET', url: `/api/v1/tasks?q=${SECRET}`, headers: auth }),
      await app.inject({ method: 'GET', url: `/api/v1/tasks/${SECRET}`, headers: auth }),
      await app.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: auth, payload: { text: `remind me ${SECRET}` } }),
      await app.inject({ method: 'GET', url: '/api/v1/identity/session', headers: { authorization: 'Bearer bad-token' } }),
      await app.inject({ method: 'GET', url: `/not-a-route/${SECRET}?secret=${SECRET}` }),
    ];
    const upload = await multipart([{ name: 'audio', bytes: wavWithMarker(1, SECRET) }]);
    const transcribed = await app.inject({ method: 'POST', url: '/api/v1/transcriptions', payload: upload.payload, headers: { ...upload.headers, ...auth } });
    expect(transcribed.json().text).toContain(SECRET); // the user gets their text; the log does not
    expect(responses.map((r) => r.statusCode)).toEqual([500, 500, 422, 500, 401, 404]);
    expect(lines).toHaveLength(7);
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain('duplicate key');
    for (const line of lines) expect(Object.keys(line).every((key) => allowed.includes(key))).toBe(true);
    expect(lines[0]).toMatchObject({ method: 'POST', route: '/api/v1/tasks', status: 500, error_code: 'INTERNAL_ERROR', error_type: 'Error', request_id: responses[0]!.json().error.requestId });
    expect(lines[1]).toMatchObject({ route: '/api/v1/tasks' });
    expect(lines[5]).toMatchObject({ route: 'unmatched', status: 404, error_code: 'NOT_FOUND' });
    expect(lines[6]).toMatchObject({ route: '/api/v1/transcriptions', status: 200 });
  });
  it('a failing sink never fails the request, and no sink means no log', async () => {
    const app = keep(createApp({ accessLog: () => { throw new Error('disk full'); } }));
    expect((await app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    const quiet = keep(createApp());
    expect((await quiet.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
  });
});

describe('DC-029 text/plain bodies share the cap', () => {
  it('a text/plain body over 64 KiB is refused like JSON', async () => {
    const app = keep(createApp({ identity }));
    const response = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: 'Bearer paid', 'content-type': 'text/plain' }, payload: 'x'.repeat(LIMITS.jsonBodyBytes + 1) });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.message).toBe('The upload is too large.');
  });
});
