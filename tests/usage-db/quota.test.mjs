// DC-048: distributed quotas, metering, provider protection and erasure on real PostgreSQL.
// Two independent connection pools stand in for two API replicas. No network, no provider, no secrets.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { AccountErasure } from '../../apps/api/src/modules/account/erasure.ts';
import { classifyEvidence } from '../../apps/api/src/modules/classification/adapter.ts';
import { AI_SHARING_DOCUMENT_VERSION } from '../../apps/api/src/modules/consent/consent.ts';
import { runNext } from '../../apps/api/src/modules/jobs/worker.ts';
import { configureLogging } from '../../apps/api/src/observability/log.ts';
import { PRICE_BOOK } from '../../apps/api/src/modules/usage/pricing.ts';
import { checkSpend, spendByDay } from '../../apps/api/src/modules/usage/report.ts';
import { FakeProvider, testConfig } from '../integration/classification/fakeProvider.ts';
import { createReplicas, identity, limits, reservation, shared } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createReplicas(); }, 180000);
afterAll(async () => { configureLogging({ service: 'api', sink: null }); await env?.drop(); });
beforeEach(async () => { await env.reset(); });

const owners = n => Array.from({ length: n }, () => randomUUID());
const used = async (owner, unit) => Number((await env.sql("SELECT COALESCE(sum(used),0)::text AS n FROM usage_quota_owner WHERE owner_id=$1 AND unit=$2", [owner, unit]))[0].n);
const globalUsed = async unit => Number((await env.sql('SELECT COALESCE(sum(used),0)::text AS n FROM usage_quota_global WHERE unit=$1', [unit]))[0].n);

describe('one quota across replicas', () => {
  it('lets exactly the allowed number of concurrent AI jobs through two replicas, and refuses the rest', async () => {
    const [owner] = owners(1);
    const [a, b] = env.governors({ owner: { aiJobsPerDay: 5 } });
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner))));
    expect(results.filter(r => r.ok)).toHaveLength(5);
    const refused = results.filter(r => !r.ok);
    expect(refused).toHaveLength(35);
    expect(refused.every(r => r.refusal.scope === 'owner' && r.refusal.unit === 'ai_job' && r.refusal.retryAfterSeconds >= 1)).toBe(true);
    expect(await used(owner, 'ai_job')).toBe(5);
  });

  it('counts tokens and audio seconds in the same shared way', async () => {
    const [owner] = owners(1);
    const [a, b] = env.governors({ owner: { tokensPerDay: 1000, audioSecondsPerDay: 10 } });
    const tokens = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner, { inputTokens: 300, outputTokens: 100 }))));
    expect(tokens.filter(r => r.ok)).toHaveLength(2); // 400 each, 1000 allowed
    expect(await used(owner, 'token')).toBe(800);
    const audio = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner, { feature: 'voice', inputTokens: 0, outputTokens: 0, audioSeconds: 3 }))));
    expect(audio.filter(r => r.ok)).toHaveLength(3); // 3 s each, 10 s allowed
    expect(await used(owner, 'audio_second')).toBe(9);
  });

  it('shares the global budget between owners and replicas', async () => {
    const people = owners(6);
    const [a, b] = env.governors({ global: { aiJobsPerDay: 7 } });
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).reserve(reservation(people[i % 6]))));
    expect(results.filter(r => r.ok)).toHaveLength(7);
    expect(results.filter(r => !r.ok).every(r => r.refusal.scope === 'global')).toBe(true);
    expect(await globalUsed('ai_job')).toBe(7);
  });

  it('keeps one owner from using another owner\'s quota', async () => {
    const [x, y] = owners(2);
    const [a] = env.governors({ owner: { aiJobsPerDay: 2 } });
    for (let i = 0; i < 2; i++) expect((await a.reserve(reservation(x))).ok).toBe(true);
    expect((await a.reserve(reservation(x))).ok).toBe(false);
    expect((await a.reserve(reservation(y))).ok).toBe(true);
  });

  it('reserves nothing at all when any limit refuses (all or nothing)', async () => {
    const [owner] = owners(1);
    const [a] = env.governors({ owner: { tokensPerDay: 100 } });
    const refused = await a.reserve(reservation(owner, { inputTokens: 90, outputTokens: 90 })); // global job + token counters pass first, the owner token limit refuses
    expect(refused).toMatchObject({ ok: false, refusal: { scope: 'owner', unit: 'token' } });
    expect(await globalUsed('ai_job')).toBe(0);
    expect(await globalUsed('token')).toBe(0);
    expect(await globalUsed('provider_call')).toBe(0);
    expect(await used(owner, 'ai_job')).toBe(0);
  });

  it('refuses a request larger than the whole limit on the very first use', async () => {
    const [owner] = owners(1);
    const [a] = env.governors({ owner: { tokensPerDay: 100 } });
    expect((await a.reserve(reservation(owner, { inputTokens: 500, outputTokens: 0 }))).ok).toBe(false);
    expect(await used(owner, 'token')).toBe(0);
  });
});

describe('metering', () => {
  it('records owner, unit, quantity, provider, model, price version and cost for each billable unit, and replaces the estimate with the reported tokens', async () => {
    const [owner] = owners(1);
    const [a] = env.governors();
    const reserved = await a.reserve(reservation(owner, { inputTokens: 1000, outputTokens: 800 }));
    expect(reserved.ok).toBe(true);
    expect(await used(owner, 'token')).toBe(1800);
    await a.settle(reserved.ticket, { inputTokens: 120, outputTokens: 30 });
    expect(await used(owner, 'token')).toBe(150); // actual use replaced the reservation
    expect(await globalUsed('token')).toBe(150);
    const rows = await env.sql('SELECT owner_id, feature, unit, quantity::int AS quantity, basis, provider, model, price_version, cost_micros::int AS cost FROM usage_events ORDER BY unit');
    expect(rows.map(r => [r.unit, r.quantity, r.basis, r.cost])).toEqual([
      ['ai_job', 1, 'reported', 0], ['input_token', 120, 'reported', 300], ['output_token', 30, 'reported', 300],
    ]);
    expect(rows.every(r => r.owner_id === owner && r.feature === 'command' && r.provider === 'openai' && r.model === 'test-model' && r.price_version === PRICE_BOOK.version)).toBe(true);
  });

  it('marks tokens as estimated when the provider reported none', async () => {
    const [owner] = owners(1);
    const [a] = env.governors();
    const reserved = await a.reserve(reservation(owner, { inputTokens: 400, outputTokens: 100 }));
    await a.settle(reserved.ticket, null);
    const rows = await env.sql("SELECT unit, quantity::int AS quantity, basis FROM usage_events WHERE unit LIKE '%token' ORDER BY unit");
    expect(rows).toEqual([{ unit: 'input_token', quantity: 400, basis: 'estimated' }, { unit: 'output_token', quantity: 100, basis: 'estimated' }]);
  });

  it('can only hold labels and numbers: the table has no free-text column and checks the label shapes', async () => {
    const columns = await env.sql("SELECT column_name, data_type FROM information_schema.columns WHERE table_name='usage_events' ORDER BY ordinal_position");
    expect(columns.map(c => c.column_name)).toEqual(['id', 'owner_id', 'feature', 'unit', 'quantity', 'basis', 'provider', 'model', 'price_version', 'cost_micros', 'occurred_at']);
    await env.sql("INSERT INTO user_profiles(owner_id) VALUES ('90000000-0000-4000-8000-000000000001') ON CONFLICT DO NOTHING");
    await expect(env.sql(`INSERT INTO usage_events(owner_id, feature, unit, quantity, basis, provider, model, price_version, cost_micros)
      VALUES ('90000000-0000-4000-8000-000000000001','command','ai_job',1,'reported','openai','Buy milk for Anna tomorrow','v1',0)`)).rejects.toMatchObject({ code: '23514' });
    await expect(env.sql(`INSERT INTO usage_events(owner_id, feature, unit, quantity, basis, provider, model, price_version, cost_micros)
      VALUES ('90000000-0000-4000-8000-000000000001','my own text','ai_job',1,'reported','openai','m','v1',0)`)).rejects.toMatchObject({ code: '23514' });
    await env.sql("DELETE FROM user_profiles WHERE owner_id='90000000-0000-4000-8000-000000000001'");
  });

  it('shows spend per day and model and raises the spend alert only when today is over the threshold', async () => {
    const [owner] = owners(1);
    const [a] = env.governors();
    const lines = [];
    configureLogging({ service: 'test', sink: line => lines.push(line) });
    const reserved = await a.reserve(reservation(owner));
    await a.settle(reserved.ticket, { inputTokens: 1_000_000, outputTokens: 100_000 }); // 2.5 + 1.0 assumed currency units
    const rows = await spendByDay(env.replicas[0], 7);
    expect(rows.filter(r => r.model === 'test-model').map(r => [r.unit, r.quantity, r.costMicros])).toEqual([
      ['ai_job', 1, 0], ['input_token', 1_000_000, 2_500_000], ['output_token', 100_000, 1_000_000]]);
    const under = await checkSpend(env.replicas[0], 4_000_000);
    expect(under).toMatchObject({ todayMicros: 3_500_000, overBudget: false });
    expect(lines.filter(l => l.includes('SpendOverBudget'))).toHaveLength(0);
    const over = await checkSpend(env.replicas[0], 3_000_000);
    expect(over.overBudget).toBe(true);
    const alert = lines.filter(l => l.includes('SpendOverBudget')).map(l => JSON.parse(l));
    expect(alert).toHaveLength(1);
    expect(alert[0]).toMatchObject({ event: 'spend_alert', SpendOverBudget: 1 });
    configureLogging({ service: 'test', sink: null });
  });
});

describe('provider protection', () => {
  it('trips on a spike of calls, refuses new calls, raises one alert, and clears when the window cools down', async () => {
    const [owner] = owners(1);
    const [a, b] = env.governors({ spike: { callsPerWindow: 3, windowSeconds: 3600, cooldownSeconds: 120 } });
    const lines = [];
    configureLogging({ service: 'test', sink: line => lines.push(line) });
    for (let i = 0; i < 3; i++) expect((await (i % 2 ? a : b).reserve(reservation(owner))).ok).toBe(true);
    const tripping = await a.reserve(reservation(owner));
    expect(tripping).toMatchObject({ ok: false, refusal: { scope: 'protection' } });
    for (const governor of [a, b, a]) expect(await governor.reserve(reservation(owner))).toMatchObject({ ok: false, refusal: { scope: 'protection' } });
    const state = (await env.sql("SELECT trip_count::int AS trips, last_reason, tripped_until > now() AS active FROM provider_protection"))[0];
    expect(state).toEqual({ trips: 1, last_reason: 'call_spike', active: true });
    const alerts = lines.map(l => JSON.parse(l)).filter(l => l.ProviderProtectionTrips === 1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ event: 'provider_protection', reason: 'call_spike' });
    expect(await globalUsed('provider_call')).toBe(3); // refused calls are not counted
    // The cool-down and the call window have passed: simulated by moving the database state, not by waiting an hour.
    await env.sql("UPDATE provider_protection SET tripped_until = now() - interval '1 second'");
    await env.sql("DELETE FROM usage_quota_global WHERE unit='provider_call'");
    expect((await b.reserve(reservation(owner))).ok).toBe(true);
    configureLogging({ service: 'test', sink: null });
  });

  it('stays on for the whole cool-down and ends by itself afterwards (real wait)', async () => {
    const [owner] = owners(1);
    const [a] = env.governors({ spike: { callsPerWindow: 1, windowSeconds: 3600, cooldownSeconds: 2 } });
    expect((await a.reserve(reservation(owner))).ok).toBe(true);
    expect((await a.reserve(reservation(owner))).ok).toBe(false); // trips for 2 s
    await env.sql("DELETE FROM usage_quota_global WHERE unit='provider_call'"); // the call window is gone, only the cool-down is left
    expect(await a.reserve(reservation(owner))).toMatchObject({ ok: false, refusal: { scope: 'protection' } });
    await new Promise(resolve => setTimeout(resolve, 2300));
    expect((await a.reserve(reservation(owner))).ok).toBe(true);
  });

  it('trips on a spike of recorded cost', async () => {
    const [owner] = owners(1);
    const [a] = env.governors({ spike: { costMicrosPerWindow: 1_000_000, windowSeconds: 3600 } });
    const first = await a.reserve(reservation(owner));
    await a.settle(first.ticket, { inputTokens: 2_000_000, outputTokens: 0 }); // 5 assumed currency units in one window
    expect((await env.sql('SELECT last_reason FROM provider_protection'))[0].last_reason).toBe('spend_spike');
    expect(await a.reserve(reservation(owner))).toMatchObject({ ok: false, refusal: { scope: 'protection' } });
  });
});

describe('classification jobs', () => {
  const [owner] = owners(1);
  const jobsConfig = { allowedOwners: new Set([owner]) };
  const output = { value: 'unknown', quotes: [], reason: '' };
  const evidence = { critical_obligation: output, explicit_low_impact: output, time_sensitive_consequence: output, goal_matches: [], date_mentions: [], duration_mentions: [], questions: [] };
  let app;
  const calls = { n: 0 };
  const extractEvidence = async input => {
    calls.n += 1;
    return classifyEvidence(input, { provider: FakeProvider.returning(evidence), config: testConfig });
  };
  beforeAll(async () => {
    app = createApp({ database: shared(env.replicas[0]), classification: jobsConfig, identity });
    await env.sql('SELECT 1');
  });
  beforeEach(async () => {
    calls.n = 0;
    await env.sql('DELETE FROM jobs');
    await env.sql('DELETE FROM tasks');
    await env.sql('DELETE FROM consents');
    await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: 'Bearer ' + owner } });
    await env.sql("INSERT INTO consents(owner_id, ai_sharing, document_version, granted_at) VALUES ($1, true, $2, now())", [owner, AI_SHARING_DOCUMENT_VERSION]);
    const created = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: { authorization: 'Bearer ' + owner }, payload: { title: 'Study calculus' } });
    expect(created.statusCode).toBe(201);
  });
  afterAll(async () => { await app?.close(); });
  const worker = (usage) => ({ database: env.replicas[1], config: jobsConfig, extractEvidence, random: () => 0, usage, model: 'test-model' });

  it('meters a classification job and calls the provider once', async () => {
    const [, governor] = env.governors();
    expect(await runNext(worker(governor))).toBe('succeeded');
    expect(calls.n).toBe(1);
    const rows = await env.sql("SELECT unit, quantity::int AS quantity, basis, feature FROM usage_events WHERE owner_id=$1 ORDER BY unit", [owner]);
    expect(rows.map(r => [r.feature, r.unit, r.quantity, r.basis])).toEqual([
      ['classification', 'ai_job', 1, 'reported'], ['classification', 'input_token', 3000, 'estimated'], ['classification', 'output_token', 1500, 'estimated']]);
    const quota = await env.sql("SELECT unit, used::int AS used FROM usage_quota_owner WHERE owner_id=$1 ORDER BY unit", [owner]);
    expect(quota).toEqual([{ unit: 'ai_job', used: 1 }, { unit: 'token', used: 4500 }]); // settled once, not twice
  });

  it('settles the reservation once when the provider call throws: one usage row set, quota counted once', async () => {
    const [governor] = env.governors();
    const failing = { ...worker(governor), extractEvidence: async () => { calls.n += 1; throw new Error('provider down'); } };
    expect(await runNext(failing)).not.toBe('succeeded');
    expect(calls.n).toBe(1);
    const rows = await env.sql("SELECT unit, quantity::int AS quantity, basis FROM usage_events WHERE owner_id=$1 ORDER BY unit", [owner]);
    expect(rows.map(r => [r.unit, r.quantity, r.basis])).toEqual([['ai_job', 1, 'reported'], ['input_token', 3000, 'estimated'], ['output_token', 1500, 'estimated']]);
    const quota = await env.sql("SELECT unit, used::int AS used FROM usage_quota_owner WHERE owner_id=$1 ORDER BY unit", [owner]);
    expect(quota).toEqual([{ unit: 'ai_job', used: 1 }, { unit: 'token', used: 4500 }]);
  });

  it('holds the job for review without a provider call when the owner is over quota', async () => {
    const [governor] = env.governors({ owner: { aiJobsPerDay: 0 } });
    expect(await runNext(worker(governor))).toBe('held');
    expect(calls.n).toBe(0);
    const [job] = await env.sql('SELECT state, error FROM jobs');
    expect(job.state).toBe('held');
    expect(job.error.error.code).toBe('QUOTA_EXHAUSTED');
    expect(await env.sql('SELECT 1 FROM usage_events')).toEqual([]);
  });

  it('queues the job again, without a provider call, while the system is over capacity or protected', async () => {
    const [governor] = env.governors({ global: { aiJobsPerDay: 0 } });
    expect(await runNext(worker(governor))).toBe('retry');
    expect(calls.n).toBe(0);
    const job = (await env.sql('SELECT state, attempt::int AS attempt FROM jobs'))[0];
    expect(job).toEqual({ state: 'queued', attempt: 1 });
  });
});

describe('erasure', () => {
  it('removes the owner\'s usage rows and counters and leaves other owners and the global counters alone', async () => {
    const [gone, kept] = owners(2);
    const [a] = env.governors();
    for (const owner of [gone, kept]) {
      const reserved = await a.reserve(reservation(owner));
      await a.settle(reserved.ticket, { inputTokens: 10, outputTokens: 5 });
    }
    expect(Number((await env.sql('SELECT count(*) AS n FROM usage_events WHERE owner_id=$1', [gone]))[0].n)).toBe(3);
    const receipt = (await env.sql("INSERT INTO account_deletion_receipts(owner_id, state, channel) VALUES ($1,'processing','public_web') RETURNING receipt_id", [gone]))[0].receipt_id;
    const admin = { async deleteAccount() {}, async accountExists() { return false; } };
    const result = await new AccountErasure({ database: env.replicas[0], admin }).resumePending();
    expect(result).toMatchObject({ processing: 1, completed: 1 });
    expect(await env.sql('SELECT 1 FROM usage_events WHERE owner_id=$1', [gone])).toEqual([]);
    expect(await env.sql('SELECT 1 FROM usage_quota_owner WHERE owner_id=$1', [gone])).toEqual([]);
    expect(Number((await env.sql('SELECT count(*) AS n FROM usage_events WHERE owner_id=$1', [kept]))[0].n)).toBe(3);
    expect(await globalUsed('ai_job')).toBe(2); // capacity counters hold no person
    expect((await env.sql('SELECT state, owner_id FROM account_deletion_receipts WHERE receipt_id=$1', [receipt]))[0]).toEqual({ state: 'completed', owner_id: null });
    // An erased owner cannot come back by asking for a quota.
    await expect(a.reserve(reservation(gone))).rejects.toBeTruthy();
  });
});

it('keeps the limits type honest: limits() merges overrides without mutating the defaults', () => {
  const before = JSON.stringify(limits());
  limits({ owner: { aiJobsPerDay: 1 } });
  expect(JSON.stringify(limits())).toBe(before);
});
