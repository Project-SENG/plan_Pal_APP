// DC-058 review (reviewer A): the customer-credit release and the wallet gate, through the real HTTP routes and
// the real job worker, on scratch PostgreSQL. A unit-level settle(…, false) test cannot catch a route that always
// reports "delivered", or a gate that ignores bought units; these tests can.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { classifyEvidence } from '../../apps/api/src/modules/classification/adapter.ts';
import { AI_SHARING_DOCUMENT_VERSION } from '../../apps/api/src/modules/consent/consent.ts';
import { EntitlementService } from '../../apps/api/src/modules/entitlements/service.ts';
import { runNext } from '../../apps/api/src/modules/jobs/worker.ts';
import { UsageGovernor } from '../../apps/api/src/modules/usage/governor.ts';
import { PlanMeter } from '../../apps/api/src/modules/usage/plan.ts';
import { FakeProvider, testConfig } from '../integration/classification/fakeProvider.ts';
import { consentGranted, createReplicas, identity, limits, multipartAudio, shared, wav } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createReplicas(); }, 180000);
afterAll(async () => { await env?.drop(); });
beforeEach(async () => {
  await env.reset();
  await env.sql('DELETE FROM plan_usage_ledger; DELETE FROM usage_wallets; DELETE FROM plan_usage; DELETE FROM store_subscriptions; DELETE FROM command_drafts; DELETE FROM jobs;');
});

const POLICY = { pro: { ai_job: 3, audio_second: 60 }, pro_plus: { ai_job: 6, audio_second: 120 } };
const as = (owner) => ({ authorization: `Bearer ${owner}` });
let refCounter = 0;
async function subscribe(owner, tier = 'pro') {
  await env.sql('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
  const ref = `route-sub-${++refCounter}-${Date.now()}`;
  await env.sql(`INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, auto_renew, period_end, last_event_at, last_event_id)
    VALUES ('apple', $1, $2, $3, $4, 'active', true, now() + interval '20 days', now(), $1)`,
  [ref, owner, tier === 'pro' ? 'planpal.pro.monthly' : 'planpal.pro-plus.monthly', tier]);
}
const ledger = (owner) => env.sql('SELECT source, state, unit FROM plan_usage_ledger WHERE owner_id = $1 ORDER BY created_at', [owner]);
const planUsed = async (owner, unit = 'ai_job') => Number((await env.sql('SELECT coalesce(sum(used), 0)::int AS used FROM plan_usage WHERE owner_id = $1 AND unit = $2', [owner, unit]))[0].used);
const usageEvents = async (owner, unit) => Number((await env.sql('SELECT count(*)::int AS n FROM usage_events WHERE owner_id = $1 AND unit = $2', [owner, unit]))[0].n);
const wallet = async (owner) => (await env.sql('SELECT unit, granted::int, consumed::int FROM usage_wallets WHERE owner_id = $1 ORDER BY unit', [owner]));

function server(database, { commands, voice } = {}) {
  const usage = new UsageGovernor(database, limits(), { plan: new PlanMeter(database, POLICY) });
  const entitlements = new EntitlementService(database);
  return createApp({ database: shared(database), identity, consent: consentGranted,
    ...(commands ? { commands: { provider: commands, model: 'test-model', allowedOwners: new Set(), entitlements, usage, perMinute: 1000, perDay: 10_000, timeoutMs: 2000 } } : {}),
    ...(voice ? { transcription: { provider: voice, model: 'whisper-test', allowedOwners: new Set(), entitlements, usage, limits: { perMinute: 100, perDay: 1000 } } } : {}),
  });
}
const interpreter = (answer) => {
  const seen = [];
  return { seen, async interpret(request) { seen.push(request.input); return typeof answer === 'function' ? answer() : answer; } };
};
const transcriber = (answer) => {
  const seen = [];
  return { seen, async transcribe(request) { seen.push(request.audio.length); return typeof answer === 'function' ? answer() : answer; } };
};
const OUTPUT = { kind: 'output', text: 'not json', usage: { inputTokens: 50, outputTokens: 10 } };
const interpret = (app, owner) => app.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: as(owner), payload: { text: 'Add buy bread tomorrow' } });
const upload = async (app, owner, seconds) => {
  const { payload, headers } = await multipartAudio(wav(seconds));
  return app.inject({ method: 'POST', url: '/api/v1/transcriptions', headers: { ...headers, ...as(owner) }, payload });
};

describe('a failed provider call releases the customer units at the route, and keeps the provider cost', () => {
  for (const [name, answer] of [['times out', { kind: 'timeout' }], ['returns an error', { kind: 'error', httpStatus: 500 }], ['throws', () => { throw new Error('provider down'); }]]) {
    it(`commands: the provider ${name} → 503, plan counter back to 0, every ledger row released, usage_events kept`, async () => {
      const owner = randomUUID();
      await subscribe(owner);
      const provider = interpreter(answer);
      const app = server(env.replicas[0], { commands: provider });
      const response = await interpret(app, owner);
      expect(response.statusCode).toBeGreaterThanOrEqual(500);
      if (name !== 'throws') {
        expect(response.statusCode).toBe(503);
        expect(response.json().error.code).toBe('PROVIDER_UNAVAILABLE');
      }
      expect(provider.seen.length).toBeGreaterThanOrEqual(1);
      expect(await planUsed(owner)).toBe(0);
      const rows = await ledger(owner);
      expect(rows).toHaveLength(provider.seen.length); // one reservation per provider attempt
      expect(rows.every((row) => row.source === 'plan' && row.state === 'released')).toBe(true);
      expect(await usageEvents(owner, 'ai_job')).toBe(provider.seen.length); // the incurred cost stays metered
      await app.close();
    });
  }

  it('commands: a delivered answer stays counted (control)', async () => {
    const owner = randomUUID();
    await subscribe(owner);
    const app = server(env.replicas[1], { commands: interpreter(OUTPUT) });
    expect((await interpret(app, owner)).statusCode).toBe(200);
    expect(await planUsed(owner)).toBe(1);
    expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'committed', unit: 'ai_job' }]);
    await app.close();
  });

  for (const [name, answer] of [['times out', { kind: 'timeout' }], ['returns an error', { kind: 'error', httpStatus: 500 }]]) {
    it(`voice: the provider ${name} → 503, voice seconds back to 0, ledger released, usage_events kept`, async () => {
      const owner = randomUUID();
      await subscribe(owner);
      const provider = transcriber(answer);
      const app = server(env.replicas[0], { voice: provider });
      const response = await upload(app, owner, 4);
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('PROVIDER_UNAVAILABLE');
      expect(provider.seen).toHaveLength(1);
      expect(await planUsed(owner, 'audio_second')).toBe(0);
      expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'released', unit: 'audio_second' }]);
      expect(await usageEvents(owner, 'audio_second')).toBe(1);
      await app.close();
    });
  }

  it('voice: a transcript stays counted (control)', async () => {
    const owner = randomUUID();
    await subscribe(owner);
    const app = server(env.replicas[1], { voice: transcriber({ kind: 'text', text: 'hello' }) });
    expect((await upload(app, owner, 4)).statusCode).toBe(200);
    expect(await planUsed(owner, 'audio_second')).toBe(4);
    expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'committed', unit: 'audio_second' }]);
    await app.close();
  });
});

describe('the classification worker releases plan units when the extractor fails', () => {
  const output = { value: 'unknown', quotes: [], reason: '' };
  const jobsConfig = { allowedOwners: new Set(), paidEntitlements: true }; // a paying subscriber, not a funded test account
  async function queuedJob(owner) {
    await subscribe(owner);
    const app = createApp({ database: shared(env.replicas[0]), classification: jobsConfig, identity });
    await app.inject({ method: 'GET', url: '/api/v1/me', headers: as(owner) });
    await env.sql('INSERT INTO consents(owner_id, ai_sharing, document_version, granted_at) VALUES ($1, true, $2, now()) ON CONFLICT DO NOTHING', [owner, AI_SHARING_DOCUMENT_VERSION]);
    expect((await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: as(owner), payload: { title: 'Study calculus' } })).statusCode).toBe(201);
    await app.close();
    expect((await env.sql("SELECT count(*)::int AS n FROM jobs WHERE owner_id = $1 AND state = 'queued'", [owner]))[0].n).toBe(1);
  }
  const worker = (extractEvidence) => ({
    database: env.replicas[1], config: jobsConfig, extractEvidence, random: () => 0, model: 'test-model',
    usage: new UsageGovernor(env.replicas[1], limits(), { plan: new PlanMeter(env.replicas[1], POLICY) }),
  });

  it('a throwing extractor: the job is not done, the plan counter is back to 0, the ledger row is released, the cost is kept', async () => {
    const owner = randomUUID();
    await queuedJob(owner);
    let calls = 0;
    expect(await runNext(worker(async () => { calls += 1; throw new Error('provider down'); }))).not.toBe('succeeded');
    expect(calls).toBe(1);
    expect(await planUsed(owner)).toBe(0);
    expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'released', unit: 'ai_job' }]);
    expect(await usageEvents(owner, 'ai_job')).toBe(1);
  });

  it('evidence returned: the classification stays counted (control)', async () => {
    const owner = randomUUID();
    await queuedJob(owner);
    const evidence = { critical_obligation: output, explicit_low_impact: output, time_sensitive_consequence: output, goal_matches: [], date_mentions: [], duration_mentions: [], questions: [] };
    expect(await runNext(worker((input) => classifyEvidence(input, { provider: FakeProvider.returning(evidence), config: testConfig })))).toBe('succeeded');
    expect(await planUsed(owner)).toBe(1);
    expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'committed', unit: 'ai_job' }]);
  });
});

describe('bought units open the paid routes only for what was bought (wallet gate)', () => {
  it('a Free account with bought AI units may use /commands/interpret; the units are spent from the wallet', async () => {
    const owner = randomUUID();
    await new PlanMeter(env.replicas[0], POLICY).grantWallet({ owner, platform: 'test', purchaseRef: `ai-${owner}`, unit: 'ai_job', units: 2 });
    const provider = interpreter(OUTPUT);
    const app = server(env.replicas[0], { commands: provider });
    expect((await interpret(app, owner)).statusCode).toBe(200);
    expect((await interpret(app, owner)).statusCode).toBe(200);
    expect(provider.seen).toHaveLength(2);
    expect(await wallet(owner)).toEqual([{ unit: 'ai_job', granted: 2, consumed: 2 }]);
    const empty = await interpret(app, owner); // wallet used up and no plan: the gate closes again
    expect(empty.statusCode).toBe(429);
    expect(empty.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(provider.seen).toHaveLength(2);
    await app.close();
  });

  it('bought AI units do not open voice: 429 before any provider call, nothing spent', async () => {
    const owner = randomUUID();
    await new PlanMeter(env.replicas[0], POLICY).grantWallet({ owner, platform: 'test', purchaseRef: `ai-${owner}`, unit: 'ai_job', units: 5 });
    const provider = transcriber({ kind: 'text', text: 'hello' });
    const app = server(env.replicas[0], { voice: provider });
    const response = await upload(app, owner, 3);
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(response.json().error.message).toMatch(/paid plans/);
    expect(provider.seen).toEqual([]);
    expect(await wallet(owner)).toEqual([{ unit: 'ai_job', granted: 5, consumed: 0 }]);
    expect(await ledger(owner)).toEqual([]);
    await app.close();
  });

  it('a Free account with bought voice seconds may use the voice route; the seconds are spent from the wallet', async () => {
    const owner = randomUUID();
    await new PlanMeter(env.replicas[0], POLICY).grantWallet({ owner, platform: 'test', purchaseRef: `voice-${owner}`, unit: 'audio_second', units: 30 });
    const provider = transcriber({ kind: 'text', text: 'hello' });
    const app = server(env.replicas[1], { voice: provider });
    expect((await upload(app, owner, 4)).statusCode).toBe(200);
    expect(provider.seen).toHaveLength(1);
    expect(await wallet(owner)).toEqual([{ unit: 'audio_second', granted: 30, consumed: 4 }]);
    expect(await ledger(owner)).toEqual([{ source: 'wallet', state: 'committed', unit: 'audio_second' }]);
    await app.close();
  });
});
