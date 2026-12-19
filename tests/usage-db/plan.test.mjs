// DC-058: plan-aware metering on scratch PostgreSQL, two API replicas (two pools) sharing one database.
// Free core and paid provider access are separate; paid work is metered against the plan period or bought units.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { ConfigurationError } from '../../apps/api/src/config.ts';
import { EntitlementService } from '../../apps/api/src/modules/entitlements/service.ts';
import { UsageGovernor } from '../../apps/api/src/modules/usage/governor.ts';
import { DEFAULT_PLAN_POLICY, PlanMeter, readPlanPolicy } from '../../apps/api/src/modules/usage/plan.ts';
import { consentGranted, createReplicas, identity, limits, reservation, shared } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createReplicas(); }, 180000);
afterAll(async () => { await env?.drop(); });
beforeEach(async () => {
  await env.reset();
  await env.sql('DELETE FROM plan_usage_ledger; DELETE FROM usage_wallets; DELETE FROM plan_usage; DELETE FROM store_subscriptions; DELETE FROM command_drafts;');
});

const POLICY = { pro: { ai_job: 3, audio_second: 60 }, pro_plus: { ai_job: 6, audio_second: 120 } };
const meters = (policy = POLICY) => env.replicas.map((database) => new PlanMeter(database, policy));
const governors = (policy = POLICY) => env.replicas.map((database) => new UsageGovernor(database, limits(), { plan: new PlanMeter(database, policy) }));

let refCounter = 0;
/** A verified store subscription, written the way DC-056 stores it (no store call needed for metering). */
async function subscribe(owner, tier, { state = 'active', days = 20 } = {}) {
  await env.sql('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);
  const ref = `sub-${++refCounter}-${Date.now()}`;
  await env.sql(`INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, auto_renew, period_end, last_event_at, last_event_id)
    VALUES ('apple', $1, $2, $3, $4, $5, true, now() + make_interval(days => $6), now(), $1)`,
  [ref, owner, tier === 'pro' ? 'planpal.pro.monthly' : 'planpal.pro-plus.monthly', tier, state, days]);
  return ref;
}
const setSubscription = (ref, patch) => env.sql(`UPDATE store_subscriptions SET ${Object.keys(patch).map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE subscription_ref = $1`, [ref, ...Object.values(patch)]);
const ledger = (owner) => env.sql('SELECT source, state, quantity::int AS quantity, unit FROM plan_usage_ledger WHERE owner_id = $1 ORDER BY created_at', [owner]);
const planUsed = async (owner, unit = 'ai_job') => Number((await env.sql('SELECT coalesce(sum(used), 0)::int AS used FROM plan_usage WHERE owner_id = $1 AND unit = $2', [owner, unit]))[0].used);
const okCount = (results) => results.filter((r) => r.ok).length;

// ---- The four permission combinations, through the real HTTP routes -------------------------------------------

describe('Free core and paid provider authorization are separate', () => {
  function app(database, provider) {
    const usage = new UsageGovernor(database, limits(), { plan: new PlanMeter(database, POLICY) });
    return createApp({ database: shared(database), identity, consent: consentGranted,
      commands: { provider, model: 'test-model', allowedOwners: new Set(), entitlements: new EntitlementService(database), usage, perMinute: 1000, perDay: 10_000 } });
  }
  const interpreter = () => {
    const seen = [];
    return { seen, async interpret(request) { seen.push(request.input); return { kind: 'output', text: 'not json', usage: { inputTokens: 50, outputTokens: 10 } }; } };
  };
  const as = (owner) => ({ authorization: `Bearer ${owner}` });

  it('Free: manual work allowed, provider denied before any call and nothing metered', async () => {
    const provider = interpreter();
    const free = randomUUID();
    const server = app(env.replicas[0], provider);
    const task = await server.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...as(free), 'idempotency-key': randomUUID() }, payload: { title: 'Buy milk' } });
    expect(task.statusCode).toBe(201);
    const list = await server.inject({ method: 'GET', url: '/api/v1/tasks', headers: as(free) });
    expect(list.statusCode).toBe(200);
    const ai = await server.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: as(free), payload: { text: 'Add buy bread tomorrow' } });
    expect(ai.statusCode).toBe(429);
    expect(ai.json().error.code).toBe('QUOTA_EXHAUSTED');
    expect(ai.json().error.message).toMatch(/paid plans/);
    expect(provider.seen).toEqual([]);
    expect(await env.sql('SELECT * FROM usage_events WHERE owner_id = $1', [free])).toEqual([]);
    expect(await ledger(free)).toEqual([]);
    await server.close();
  });

  it('Paid: manual work allowed and uncounted, provider metered against the plan', async () => {
    const provider = interpreter();
    const paid = randomUUID();
    await subscribe(paid, 'pro');
    const server = app(env.replicas[1], provider);
    for (let i = 0; i < 5; i++) {
      expect((await server.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...as(paid), 'idempotency-key': randomUUID() }, payload: { title: `Task ${i}` } })).statusCode).toBe(201);
    }
    expect(await planUsed(paid)).toBe(0); // core work never touches the plan counters
    const ai = await server.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: as(paid), payload: { text: 'Add buy bread tomorrow' } });
    expect(ai.statusCode).toBe(200);
    expect(provider.seen).toHaveLength(1);
    expect(await planUsed(paid)).toBe(1);
    expect(await ledger(paid)).toEqual([{ source: 'plan', state: 'committed', quantity: 1, unit: 'ai_job' }]);
    expect((await env.sql("SELECT count(*)::int AS n FROM usage_events WHERE owner_id = $1 AND unit = 'ai_job'", [paid]))[0].n).toBe(1);
    await server.close();
  });

  it('an exhausted plan says when it renews (reset_at, Retry-After) and core work still works', async () => {
    const provider = interpreter();
    const paid = randomUUID();
    await subscribe(paid, 'pro');
    const server = app(env.replicas[0], provider);
    for (let i = 0; i < POLICY.pro.ai_job; i++) {
      expect((await server.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: as(paid), payload: { text: `Add task ${i}` } })).statusCode).toBe(200);
    }
    const over = await server.inject({ method: 'POST', url: '/api/v1/commands/interpret', headers: as(paid), payload: { text: 'One more' } });
    expect(over.statusCode).toBe(429);
    const { error } = over.json();
    expect(error.code).toBe('QUOTA_EXHAUSTED');
    expect(error.message).toMatch(/this month's commands allowance/);
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
    expect(new Date(error.reset_at).getTime()).toBe(nextMonth.getTime());
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect(provider.seen).toHaveLength(POLICY.pro.ai_job);
    expect((await server.inject({ method: 'POST', url: '/api/v1/tasks', headers: { ...as(paid), 'idempotency-key': randomUUID() }, payload: { title: 'Still works' } })).statusCode).toBe(201);
    await server.close();
  });
});

// ---- Atomic counters and concurrency ------------------------------------------------------------------------

describe('parallel requests cannot pass the allowance', () => {
  it('40 parallel reservations on two replicas admit exactly the plan allowance', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [a, b] = governors();
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner))));
    expect(okCount(results)).toBe(POLICY.pro.ai_job);
    expect(results.filter((r) => !r.ok).every((r) => r.refusal.scope === 'plan' && r.refusal.reason === 'plan_allowance')).toBe(true);
    expect(await planUsed(owner)).toBe(POLICY.pro.ai_job);
    expect((await ledger(owner)).length).toBe(POLICY.pro.ai_job);
    // A refused plan reservation also returns the DC-048 counters it took in the same transaction.
    expect(Number((await env.sql("SELECT used FROM usage_quota_owner WHERE owner_id = $1 AND unit = 'ai_job'", [owner]))[0].used)).toBe(POLICY.pro.ai_job);
  });

  it('voice seconds: parallel recordings never exceed the seconds allowance', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro'); // 60 seconds
    const [a, b] = governors();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner, { feature: 'voice', audioSeconds: 7, inputTokens: 0, outputTokens: 0 }))));
    expect(okCount(results)).toBe(8); // 8 x 7 = 56 <= 60 < 63
    expect(await planUsed(owner, 'audio_second')).toBe(56);
  });

  it('a new period starts at zero; the old period keeps its count (database clock, calendar month UTC)', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [g] = governors();
    for (let i = 0; i < 3; i++) expect((await g.reserve(reservation(owner))).ok).toBe(true);
    expect((await g.reserve(reservation(owner))).ok).toBe(false);
    // Make the used period last month's, as if the month had turned.
    await env.sql("UPDATE plan_usage SET period_start = period_start - interval '1 month', period_end = period_start WHERE owner_id = $1", [owner]);
    await env.sql("UPDATE plan_usage_ledger SET period_start = period_start - interval '1 month' WHERE owner_id = $1", [owner]);
    expect((await g.reserve(reservation(owner))).ok).toBe(true);
    expect((await env.sql('SELECT used::int AS used FROM plan_usage WHERE owner_id = $1 ORDER BY period_start', [owner])).map((r) => r.used)).toEqual([3, 1]);
  });
});

// ---- Upgrade, downgrade, store refund ---------------------------------------------------------------------

describe('plan changes', () => {
  it('upgrade raises the allowance at once; downgrade lowers it; used units stay counted', async () => {
    const owner = randomUUID();
    const ref = await subscribe(owner, 'pro');
    const [g] = governors();
    for (let i = 0; i < 3; i++) expect((await g.reserve(reservation(owner))).ok).toBe(true);
    expect((await g.reserve(reservation(owner))).refusal.reason).toBe('plan_allowance');
    await setSubscription(ref, { tier: 'pro_plus', product_id: 'planpal.pro-plus.monthly' });
    expect(okCount(await Promise.all(Array.from({ length: 10 }, () => g.reserve(reservation(owner)))))).toBe(3); // 6 - 3 already used
    await setSubscription(ref, { tier: 'pro', product_id: 'planpal.pro.monthly' });
    const down = await g.reserve(reservation(owner));
    expect(down.ok).toBe(false);
    expect(down.refusal.reason).toBe('plan_allowance'); // 6 used > 3 allowed: nothing until the period resets
    expect(await planUsed(owner)).toBe(6);
  });

  it('a store refund or expiry returns the account to Free at once and removes no data', async () => {
    const owner = randomUUID();
    const ref = await subscribe(owner, 'pro_plus');
    const [g] = governors();
    expect((await g.reserve(reservation(owner))).ok).toBe(true);
    await setSubscription(ref, { state: 'refunded' });
    const refunded = await g.reserve(reservation(owner));
    expect(refunded.ok).toBe(false);
    expect(refunded.refusal).toMatchObject({ scope: 'plan', reason: 'free_plan', retryAfterSeconds: null, resetAt: null });
    expect(await planUsed(owner)).toBe(1); // history kept
    expect(await ledger(owner)).toHaveLength(1);
    await setSubscription(ref, { state: 'active', period_end: new Date(Date.now() - 1000) }); // period over, "expired" notice never came
    expect((await g.reserve(reservation(owner))).refusal.reason).toBe('free_plan');
  });

  it('grace keeps paid access until grace_end', async () => {
    const owner = randomUUID();
    const ref = await subscribe(owner, 'pro');
    await setSubscription(ref, { state: 'grace', period_end: new Date(Date.now() - 1000), grace_end: new Date(Date.now() + 86_400_000) });
    const [g] = governors();
    expect((await g.reserve(reservation(owner))).ok).toBe(true);
  });
});

// ---- Customer-credit refund for failed calls, incurred cost preserved -------------------------------------

describe('a failed provider call gives the customer the units back and keeps the provider cost', () => {
  it('plan units: released once, cost still metered, a repeat settle changes nothing', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [g] = governors();
    const r = await g.reserve(reservation(owner));
    await g.settle(r.ticket, null, false);
    expect(await planUsed(owner)).toBe(0);
    expect(await ledger(owner)).toEqual([{ source: 'plan', state: 'released', quantity: 1, unit: 'ai_job' }]);
    const cost = await env.sql('SELECT unit, basis, cost_micros::int AS cost FROM usage_events WHERE owner_id = $1 ORDER BY unit', [owner]);
    expect(cost.map((row) => row.unit)).toEqual(['ai_job', 'input_token', 'output_token']);
    expect(cost.every((row) => row.cost >= 0)).toBe(true);
    await g.settle(r.ticket, null, false); // retried settle
    await g.settle(r.ticket, null, true);  // or a late "delivered"
    expect(await planUsed(owner)).toBe(0);
    expect((await ledger(owner))[0].state).toBe('released');
  });

  it('a delivered call stays counted', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [g] = governors();
    const r = await g.reserve(reservation(owner));
    await g.settle(r.ticket, { inputTokens: 10, outputTokens: 5 }, true);
    expect(await planUsed(owner)).toBe(1);
    expect((await ledger(owner))[0].state).toBe('committed');
  });
});

// ---- Purchased wallets --------------------------------------------------------------------------------------

describe('purchased wallets grant only their paid units', () => {
  it('a Free account with 3 bought AI units gets exactly 3, in parallel on two replicas, then a clear refusal', async () => {
    const owner = randomUUID();
    const [m] = meters();
    expect((await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-1', unit: 'ai_job', units: 3 })).outcome).toBe('granted');
    expect((await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-1', unit: 'ai_job', units: 3 })).outcome).toBe('duplicate'); // replayed grant adds nothing
    const [a, b] = governors();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).reserve(reservation(owner))));
    expect(okCount(results)).toBe(3);
    expect(results.find((r) => !r.ok).refusal.reason).toBe('wallet_empty');
    expect((await env.sql('SELECT granted::int, consumed::int, revoked::int FROM usage_wallets WHERE owner_id = $1', [owner]))).toEqual([{ granted: 3, consumed: 3, revoked: 0 }]);
    expect(await planUsed(owner)).toBe(0); // no plan: nothing on a plan counter
  });

  it('bought AI units do not open voice, and background classification never spends them', async () => {
    const owner = randomUUID();
    const [m] = meters();
    await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-2', unit: 'ai_job', units: 5 });
    expect(await m.hasWalletBalance(owner, 'ai')).toBe(true);
    expect(await m.hasWalletBalance(owner, 'voice')).toBe(false);
    const [g] = governors();
    expect((await g.reserve(reservation(owner, { feature: 'voice', audioSeconds: 5 }))).refusal.reason).toBe('free_plan');
    const background = await g.reserve(reservation(owner, { feature: 'classification', background: true }));
    expect(background.ok).toBe(false);
    expect((await env.sql('SELECT consumed::int FROM usage_wallets WHERE owner_id = $1', [owner]))[0].consumed).toBe(0);
  });

  it('a subscriber spends the plan first, then bought units; the plan reset does not touch the wallet', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [m] = meters();
    await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-3', unit: 'ai_job', units: 2 });
    const [g] = governors();
    const sources = [];
    for (let i = 0; i < 6; i++) { const r = await g.reserve(reservation(owner)); sources.push(r.ok ? r.ticket.plan.source : r.refusal.reason); }
    expect(sources).toEqual(['plan', 'plan', 'plan', 'wallet', 'wallet', 'plan_allowance']);
  });

  it('a store refund revokes unused units at once, keeps used ones used, and a failed call after it gives nothing back', async () => {
    const owner = randomUUID();
    const [m] = meters();
    await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-4', unit: 'ai_job', units: 5 });
    const [g] = governors();
    const r1 = await g.reserve(reservation(owner));
    const r2 = await g.reserve(reservation(owner));
    await g.settle(r1.ticket, null, true);
    expect(await m.refundWallet('test', 'pack-4')).toEqual({ outcome: 'refunded', revoked: 3, consumed: 2 });
    expect(await m.refundWallet('test', 'pack-4')).toMatchObject({ outcome: 'duplicate' });
    expect(await m.refundWallet('test', 'unknown-pack')).toEqual({ outcome: 'unknown', revoked: 0, consumed: 0 });
    expect(await m.hasWalletBalance(owner, 'ai')).toBe(false);
    expect((await g.reserve(reservation(owner))).refusal.reason).toBe('wallet_empty');
    await g.settle(r2.ticket, null, false); // the in-flight call failed after the refund
    expect((await env.sql('SELECT consumed::int, revoked::int, state FROM usage_wallets WHERE owner_id = $1', [owner]))[0]).toEqual({ consumed: 2, revoked: 3, state: 'refunded' });
  });

  it('one purchase belongs to one account', async () => {
    const [m] = meters();
    await m.grantWallet({ owner: randomUUID(), platform: 'test', purchaseRef: 'pack-5', unit: 'ai_job', units: 1 });
    await expect(m.grantWallet({ owner: randomUUID(), platform: 'test', purchaseRef: 'pack-5', unit: 'ai_job', units: 1 })).rejects.toMatchObject({ status: 422 });
  });

  it('stores no purchase reference, only its SHA-256', async () => {
    const [m] = meters();
    await m.grantWallet({ owner: randomUUID(), platform: 'test', purchaseRef: 'GPA.1234-SECRET-ORDER', unit: 'ai_job', units: 1 });
    expect(JSON.stringify(await env.sql('SELECT * FROM usage_wallets'))).not.toContain('GPA.1234');
  });
});

// ---- Unchanged behavior and configuration -------------------------------------------------------------------

describe('unchanged paths and configuration', () => {
  it('funded test accounts keep the DC-048 daily limits only (no plan counter)', async () => {
    const owner = randomUUID();
    const [g] = governors();
    const r = await g.reserve(reservation(owner, { funded: true }));
    expect(r.ok).toBe(true);
    expect(r.ticket.plan.source).toBe('funded');
    await g.settle(r.ticket, null, true);
    expect(await ledger(owner)).toEqual([]);
  });

  it('a governor without a plan meter behaves as before DC-058', async () => {
    const owner = randomUUID();
    const g = new UsageGovernor(env.replicas[0], limits());
    const r = await g.reserve(reservation(owner));
    expect(r.ok).toBe(true);
    expect(r.ticket.plan).toBeNull();
  });

  it('summary reports plan, period, allowance, use and bought units (numbers only)', async () => {
    const owner = randomUUID();
    await subscribe(owner, 'pro');
    const [m] = meters();
    await m.grantWallet({ owner, platform: 'test', purchaseRef: 'pack-6', unit: 'audio_second', units: 30 });
    const [g] = governors();
    await g.reserve(reservation(owner));
    const s = await m.summary(owner);
    expect(s.tier).toBe('pro');
    expect(s.units.ai_job).toEqual({ allowance: 3, used: 1, wallet: 0 });
    expect(s.units.audio_second).toEqual({ allowance: 60, used: 0, wallet: 30 });
    expect(s.periodEnd.getTime()).toBeGreaterThan(s.periodStart.getTime());
  });

  it('reads PLAN_* overrides and refuses bad values by name only', () => {
    expect(readPlanPolicy({})).toEqual(DEFAULT_PLAN_POLICY);
    expect(readPlanPolicy({ PLAN_PRO_AI_JOBS_PER_MONTH: '50', PLAN_PRO_PLUS_AI_JOBS_PER_MONTH: '500' }).pro.ai_job).toBe(50);
    expect(() => readPlanPolicy({ PLAN_PRO_AI_JOBS_PER_MONTH: 'lots' })).toThrow(ConfigurationError);
    expect(() => readPlanPolicy({ PLAN_PRO_AI_JOBS_PER_MONTH: '5000' })).toThrow(/PLAN_PRO_PLUS_AI_JOBS_PER_MONTH/); // Pro Plus may not be below Pro
  });
});
