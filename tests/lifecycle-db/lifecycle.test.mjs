// DC-066 on PostgreSQL: Free, Pro and Pro Plus resolve to verified permissions and the right monthly allowances, for monthly
// and annual billing. The store is a signed test double (see handoff.md): this proves the server's rules, not Apple's or
// Google's formats. All product ids and allowances here are TEST values.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { issueDueGrants } from '../../apps/api/src/modules/entitlements/grants.ts';
import { mayRequestAds } from '../../apps/api/src/modules/entitlements/lifecycle.ts';
import { consentGranted, createEnv, DAY, HOUR, identity, iso, notification, proof, shared } from './helpers.mjs';

let env, svc, svc2;
beforeAll(async () => { env = await createEnv(); [svc, svc2] = env.services; }, 180000);
afterAll(async () => { await env?.drop(); });
beforeEach(async () => { await env.reset(); });

const newOwner = () => randomUUID();
const tokenOf = async (owner, service = svc) => (await service.read(owner)).account_binding_token;
let seq = 0;
/** A verified purchase. `ago` is how long ago the store observed it (ms): later purchases for one subscription must be newer. */
const buy = async (owner, { product = 'planpal.pro.monthly', ref = 'orig-1', ago = 0, platform = 'apple', days = 30, ...rest } = {}, service = svc) =>
  service.verifyPurchase(owner, platform, proof(await tokenOf(owner, service), {
    ref, product, observedAt: iso(Date.now() - ago), periodEnd: iso(Date.now() + days * DAY), proofId: `p-${++seq}`, ...rest }));
const note = (type, time, overrides = {}, service = svc, platform = 'apple') => {
  const { rawBody, headers } = notification(type, time, overrides);
  return service.handleNotification(platform, rawBody, headers);
};
const sub = async (ref = 'orig-1') => (await env.sql('SELECT * FROM store_subscriptions WHERE subscription_ref = $1', [ref]))[0];
const grants = (ref = 'orig-1') => env.sql('SELECT window_index, tier, billing_period, window_start, window_end FROM entitlement_grants WHERE subscription_ref = $1 ORDER BY window_index', [ref]);
const transitions = async (ref = 'orig-1') => (await env.sql('SELECT kind, from_tier, to_tier FROM entitlement_transitions WHERE subscription_ref = $1 ORDER BY occurred_at, recorded_at', [ref]));
const kinds = async (ref) => (await transitions(ref)).map((row) => row.kind);
/** Moves the subscription's anchor back, which models time passing: `months` whole months and `days` days into the window. */
const ageAnchor = async (ref, months, days = 0) => {
  await env.sql(`UPDATE store_subscriptions SET anchor_at = now() - make_interval(months => $2, days => $3) WHERE subscription_ref = $1`, [ref, months, days]);
  // Time passing also ends the owner's running metering window (the window belongs to the owner, not the anchor).
  await env.sql(`UPDATE plan_usage SET period_end = now() - interval '1 second' WHERE period_end > now()
    AND owner_id = (SELECT owner_id FROM store_subscriptions WHERE subscription_ref = $1)`, [ref]);
};
const used = async (owner, unit = 'ai_job') => Number((await env.sql('SELECT coalesce(sum(used), 0)::int AS used FROM plan_usage WHERE owner_id = $1 AND unit = $2', [owner, unit]))[0].used);
const allowed = (results) => results.filter((result) => result.ok).length;

describe('catalog: both paid tiers, both billing periods', () => {
  for (const [product, tier, period] of [
    ['planpal.pro.monthly', 'pro', 'monthly'], ['planpal.pro.annual', 'pro', 'annual'],
    ['planpal.pro-plus.monthly', 'pro_plus', 'monthly'], ['planpal.pro-plus.annual', 'pro_plus', 'annual'],
  ]) {
    it(`${tier} ${period}: verified purchase grants ${tier}, AI, voice and ad-free; anchor is the start of the paid period`, async () => {
      const owner = newOwner();
      const view = await buy(owner, { product, days: period === 'annual' ? 360 : 30 });
      expect(view).toMatchObject({ tier, state: 'active', billing_period: period });
      expect(view.entitlements).toEqual(['ad_free', 'ai', 'voice']); // both tiers share the same capabilities
      const [row] = await env.sql(`SELECT billing_period, anchor_at = ((period_end AT TIME ZONE 'UTC') - ${period === 'annual' ? "interval '1 year'" : "interval '1 month'"}) AT TIME ZONE 'UTC' AS anchored FROM store_subscriptions WHERE subscription_ref = 'orig-1'`);
      expect(row).toEqual({ billing_period: period, anchored: true });
    });
  }
  it('a client cannot select a tier: the product is mapped by the server and an unlisted product grants nothing', async () => {
    const owner = newOwner();
    const app = createApp({ database: shared(env.replicas[0]), identity, consent: consentGranted, entitlements: svc });
    const binding = await tokenOf(owner);
    const headers = { authorization: `Bearer ${owner}` };
    // A claim of Pro Plus riding on a Pro purchase is refused (strict body) or ignored: the answer is Pro either way.
    const claim = await app.inject({ method: 'POST', url: '/api/v1/entitlements/verify', headers,
      payload: { platform: 'apple', token: proof(binding, { product: 'planpal.pro.monthly', observedAt: iso(Date.now()) }), tier: 'pro_plus', entitlements: ['ai'] } });
    if (claim.statusCode === 200) expect(claim.json().tier).toBe('pro'); else expect(claim.statusCode).toBe(422);
    expect((await svc.read(owner)).tier).toBe(claim.statusCode === 200 ? 'pro' : 'free');
    const other = newOwner();
    await expect(buy(other, { product: 'planpal.pro-plus.lifetime', ref: 'orig-x' })).rejects.toMatchObject({ status: 422 });
    expect((await svc.read(other)).tier).toBe('free');
  });
});

describe('monthly allowances per tier', () => {
  it('Pro gets its allowance and Pro Plus the larger one; Free gets none', async () => {
    const [free, pro, plus] = [newOwner(), newOwner(), newOwner()];
    await buy(pro, { ref: 'p1' }); await buy(plus, { ref: 'p2', product: 'planpal.pro-plus.monthly' });
    await ageAnchor('p1', 0, 3); await ageAnchor('p2', 0, 3);
    expect(allowed(await Promise.all(Array.from({ length: 8 }, () => env.take(0, pro))))).toBe(3);
    expect(allowed(await Promise.all(Array.from({ length: 8 }, () => env.take(1, plus))))).toBe(6);
    const refused = await env.take(0, free);
    expect(refused).toMatchObject({ ok: false, refusal: { reason: 'free_plan' } });
  });
  it('uses the subscription anniversary window, not the calendar month', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro.annual', days: 300 });
    await ageAnchor('orig-1', 4, 10);
    const taken = await env.take(0, owner);
    expect(taken.ok).toBe(true);
    const [window] = await grants();
    expect(window.window_index).toBe(4);
    expect(taken.hold.periodEnd.getTime()).toBe(window.window_end.getTime());
    const [ledger] = await env.sql('SELECT period_start FROM plan_usage_ledger WHERE owner_id = $1', [owner]);
    expect(ledger.period_start.getTime()).toBe(window.window_start.getTime());
  });
});

describe('annual plan: monthly replenishment, granted exactly once', () => {
  it('window index and start follow the anchor, with end-of-month clamping and exact boundaries (UTC)', async () => {
    const q = async (at) => (await env.sql(`SELECT entitlement_window_index('2026-01-31 10:00:00+00', $1) AS k`, [at]))[0].k;
    expect(await q('2026-01-31T10:00:00Z')).toBe(0);
    expect(await q('2026-02-28T09:59:59Z')).toBe(0);
    expect(await q('2026-02-28T10:00:00Z')).toBe(1); // Feb has no 31st: the window starts on the 28th
    expect(await q('2026-03-31T09:59:59Z')).toBe(1);
    expect(await q('2026-03-31T10:00:00Z')).toBe(2); // and is the 31st again in March (counted from the anchor, not from February)
    expect(await q('2027-01-31T10:00:00Z')).toBe(12);
    expect(await q('2025-12-01T00:00:00Z')).toBe(0); // never negative
    const [w] = await env.sql(`SELECT entitlement_window_start('2026-01-31 10:00:00+00', 1) AS a, entitlement_window_start('2026-01-31 10:00:00+00', 2) AS b`);
    expect([w.a.toISOString(), w.b.toISOString()]).toEqual(['2026-02-28T10:00:00.000Z', '2026-03-31T10:00:00.000Z']);
  });
  it('twelve months of grants: each window once, however often the worker runs', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro-plus.annual', days: 360 });
    await env.sql(`UPDATE store_subscriptions SET anchor_at = '2026-01-10 10:00:00+00', period_end = '2028-01-01' WHERE subscription_ref = 'orig-1'`);
    let created = 0;
    for (const month of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      const when = new Date(Date.UTC(2026, month, 20, 12, 0, 0)); // ten days into window `month` (anchor is the 10th), so it is unambiguous
      for (let run = 0; run < 3; run += 1) created += await issueDueGrants(env.replicas[run % 2], { at: when });
    }
    expect(created).toBe(12);
    const rows = await grants();
    expect(rows.map((row) => row.window_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(new Set(rows.map((row) => row.billing_period))).toEqual(new Set(['annual']));
  });
  it('a fresh allowance every month: used up in month 3, available again in month 4, and the used count does not carry over', async () => {
    const owner = newOwner();
    await buy(owner, { ref: 'a1', product: 'planpal.pro.annual', days: 330 });
    await ageAnchor('a1', 3, 2);
    expect(allowed(await Promise.all(Array.from({ length: 6 }, (_, i) => env.take(i % 2, owner))))).toBe(3);
    expect(await env.take(0, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    const refusal = (await env.take(1, owner)).refusal;
    expect(refusal.resetAt.getTime()).toBeGreaterThan(Date.now()); // says when the next window opens
    await ageAnchor('a1', 4, 2); // one month later by the clock of the window
    expect(allowed(await Promise.all(Array.from({ length: 6 }, (_, i) => env.take(i % 2, owner))))).toBe(3);
    expect((await grants('a1')).map((row) => row.window_index)).toEqual([3, 4]);
  });
  it('concurrent workers and replicas create one grant for the window and never raise the allowance', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro-plus.annual', days: 360 });
    await ageAnchor('orig-1', 2, 3);
    const results = await Promise.all([
      ...Array.from({ length: 12 }, (_, i) => issueDueGrants(env.replicas[i % 2])),
      ...Array.from({ length: 12 }, (_, i) => env.take(i % 2, owner)),
    ]);
    expect(results.slice(0, 12).reduce((sum, n) => sum + n, 0) + (await grants()).length).toBeGreaterThanOrEqual(1);
    expect(await grants()).toHaveLength(1);
    expect(allowed(results.slice(12))).toBe(6); // Pro Plus test allowance, once
    expect(await used(owner)).toBe(6);
  });
  it('no backlog: a long gap or a restore of an old subscription grants only the current window', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro.annual', days: 360 });
    await ageAnchor('orig-1', 9, 1);
    expect(await issueDueGrants(env.replicas[0])).toBe(1);
    expect((await grants()).map((row) => row.window_index)).toEqual([9]);
    expect(await issueDueGrants(env.replicas[1])).toBe(0);
  });
  it('a subscription without an anchor (pre-DC-066 row) keeps the DC-058 calendar month and gets no grant row', async () => {
    const owner = newOwner();
    await buy(owner);
    await env.sql(`UPDATE store_subscriptions SET anchor_at = NULL, billing_period = NULL WHERE subscription_ref = 'orig-1'`);
    const taken = await env.take(0, owner);
    expect(taken.ok).toBe(true);
    const [period] = await env.sql(`SELECT period_start = date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS calendar FROM plan_usage WHERE owner_id = $1`, [owner]);
    expect(period.calendar).toBe(true);
    expect(await grants()).toHaveLength(0);
    expect((await svc.read(owner)).billing_period).toBe('monthly');
  });
});

describe('transitions: renewal, upgrade, downgrade, grace, refund, replay', () => {
  it('annual renewal extends the period, keeps the anchor and the window, and grants nothing twice', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro.annual', days: 20, ago: 2 * HOUR });
    await ageAnchor('orig-1', 11, 5);
    await env.take(0, owner);
    const before = await sub();
    const renewed = await note('DID_RENEW', Date.now() - HOUR, { product: 'planpal.pro.annual', periodEnd: iso(Date.now() + 365 * DAY) });
    expect(renewed).toBe('applied');
    const after = await sub();
    expect(after.anchor_at.getTime()).toBe(before.anchor_at.getTime());
    expect(after.period_end.getTime()).toBeGreaterThan(before.period_end.getTime());
    expect(await env.take(1, owner)).toMatchObject({ ok: true });
    expect((await grants()).map((row) => row.window_index)).toEqual([11]);
    expect(await used(owner)).toBe(2);
    expect(await kinds('orig-1')).toEqual(['start', 'renewal']);
  });
  it('replaying a notification, in any order, changes nothing and records one transition', async () => {
    const owner = newOwner();
    await buy(owner, { days: 20, ago: 3 * HOUR });
    const renewal = notification('DID_RENEW', Date.now() - HOUR, { periodEnd: iso(Date.now() + 40 * DAY) });
    const [a, b, c] = await Promise.all([svc, svc2, svc].map((service) => service.handleNotification('apple', renewal.rawBody, renewal.headers)));
    expect([a, b, c].sort()).toEqual(['applied', 'duplicate', 'duplicate']);
    expect(await svc.handleNotification('apple', renewal.rawBody, renewal.headers)).toBe('duplicate');
    expect(await kinds('orig-1')).toEqual(['start', 'renewal']);
    expect(await env.sql('SELECT 1 FROM store_events WHERE event_type = $1', ['DID_RENEW'])).toHaveLength(1);
    await ageAnchor('orig-1', 0, 2);
    await env.take(0, owner); await env.take(1, owner);
    expect(await grants()).toHaveLength(1);
  });
  it('upgrade Pro to Pro Plus: the larger allowance applies at once, usage stays counted, no second grant', async () => {
    const owner = newOwner();
    await buy(owner, { ago: 3 * HOUR });
    await ageAnchor('orig-1', 0, 4);
    expect(allowed(await Promise.all(Array.from({ length: 5 }, () => env.take(0, owner))))).toBe(3); // Pro: 3
    const view = await buy(owner, { product: 'planpal.pro-plus.monthly', ago: HOUR }); // same store subscription, new product
    expect(view).toMatchObject({ tier: 'pro_plus', state: 'active' });
    expect(allowed(await Promise.all(Array.from({ length: 6 }, () => env.take(1, owner))))).toBe(3); // 6 in total minus 3 already used
    expect(await used(owner)).toBe(6);
    expect(await grants()).toHaveLength(1);
    expect(await kinds('orig-1')).toEqual(['start', 'upgrade']);
  });
  it('downgrade Pro Plus to Pro: the smaller allowance applies at once; used above the smaller allowance means refused until the next window, never a negative balance', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro-plus.monthly', ago: 3 * HOUR });
    await ageAnchor('orig-1', 0, 4);
    for (let i = 0; i < 4; i += 1) expect((await env.take(0, owner)).ok).toBe(true);
    await buy(owner, { ago: HOUR });
    expect(await env.take(1, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    expect(await used(owner)).toBe(4);
    expect(await kinds('orig-1')).toEqual(['start', 'downgrade']);
    await ageAnchor('orig-1', 1, 4);
    expect((await env.take(0, owner)).ok).toBe(true); // next window: a fresh Pro allowance
  });
  it('grace keeps access and the same window until it ends; after it the account is Free, and recovery restores it without a new grant', async () => {
    const owner = newOwner();
    await buy(owner, { days: 1, ago: 3 * HOUR });
    await ageAnchor('orig-1', 0, 2);
    await note('DID_FAIL_TO_RENEW:GRACE_PERIOD', Date.now() - 2 * HOUR, { periodEnd: iso(Date.now() - HOUR), graceEnd: iso(Date.now() + 2 * DAY) });
    expect((await svc.read(owner))).toMatchObject({ tier: 'pro', state: 'grace' });
    expect((await env.take(0, owner)).ok).toBe(true);
    await env.sql(`UPDATE store_subscriptions SET grace_end = now() - interval '1 minute' WHERE subscription_ref = 'orig-1'`);
    expect((await svc.read(owner))).toMatchObject({ tier: 'free', state: 'expired' });
    expect(await env.take(0, owner)).toMatchObject({ ok: false, refusal: { reason: 'free_plan' } });
    await note('DID_RENEW', Date.now() - 1000, { periodEnd: iso(Date.now() + 30 * DAY) });
    expect((await svc.read(owner)).tier).toBe('pro');
    expect((await env.take(1, owner)).ok).toBe(true);
    expect(await grants()).toHaveLength(1);
    expect(await used(owner)).toBe(2);
    expect(await kinds('orig-1')).toEqual(['start', 'grace', 'recover']);
  });
  it('refund removes access at once; buying again in the same window does not mint a new allowance', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro-plus.annual', days: 360, ago: 4 * HOUR });
    await ageAnchor('orig-1', 1, 2);
    for (let i = 0; i < 6; i += 1) expect((await env.take(i % 2, owner)).ok).toBe(true);
    expect(await note('REFUND', Date.now() - 3 * HOUR)).toBe('applied');
    expect(await svc.read(owner)).toMatchObject({ tier: 'free', state: 'refunded', entitlements: [] });
    expect(await env.take(0, owner)).toMatchObject({ ok: false, refusal: { reason: 'free_plan' } });
    expect(await note('SUBSCRIBED', Date.now() - 2 * HOUR, { periodEnd: iso(Date.now() + 360 * DAY), product: 'planpal.pro-plus.annual' })).toBe('applied');
    expect(await env.take(1, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    expect(await grants()).toHaveLength(1);
    expect(await used(owner)).toBe(6);
    expect(await kinds('orig-1')).toEqual(['start', 'refund', 'start']);
  });
  it('out-of-order callbacks: an older event never regresses the state or records a transition', async () => {
    const owner = newOwner();
    await buy(owner, { ago: 5 * HOUR });
    expect(await note('DID_RENEW', Date.now() - HOUR, { periodEnd: iso(Date.now() + 60 * DAY) })).toBe('applied');
    expect(await note('EXPIRED', Date.now() - 2 * HOUR)).toBe('stale');
    expect((await svc.read(owner)).tier).toBe('pro');
    expect(await kinds('orig-1')).toEqual(['start', 'renewal']);
  });
});

describe('one metering window per owner, whatever the subscription id', () => {
  const rows = (owner) => env.sql('SELECT period_start, period_end, used::int AS used FROM plan_usage WHERE owner_id = $1 AND unit = $2 ORDER BY period_start', [owner, 'ai_job']);
  it('a new purchase token inside a running window keeps the used count: Pro 3/3, revoke, buy again with a new ref, still refused', async () => {
    const owner = newOwner();
    await buy(owner, { platform: 'google', ref: 'tok-1', ago: 5 * HOUR });
    await ageAnchor('tok-1', 0, 4);
    expect(allowed(await Promise.all(Array.from({ length: 5 }, (_, i) => env.take(i % 2, owner))))).toBe(3);
    expect(await note('SUBSCRIPTION_REVOKED', Date.now() - 4 * HOUR, { ref: 'tok-1' }, svc, 'google')).toBe('applied');
    expect(await env.take(0, owner)).toMatchObject({ ok: false, refusal: { reason: 'free_plan' } });
    await buy(owner, { platform: 'google', ref: 'tok-2', ago: HOUR }); // a Google re-buy has a new purchase token, so a new anchor
    expect(await sub('tok-2')).toMatchObject({ tier: 'pro', state: 'active' });
    expect(await env.take(1, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    expect(await used(owner)).toBe(3);
    expect(await rows(owner)).toHaveLength(1);
    expect(await grants('tok-2')).toHaveLength(1); // the new subscription's own grant row is still written exactly once
  });
  it('once the running window has ended, the new subscription opens its own window with a fresh allowance', async () => {
    const owner = newOwner();
    await buy(owner, { ref: 'tok-1', ago: 5 * HOUR });
    await ageAnchor('tok-1', 0, 4);
    for (let i = 0; i < 3; i += 1) expect((await env.take(0, owner)).ok).toBe(true);
    await note('REFUND', Date.now() - 4 * HOUR, { ref: 'tok-1' });
    await buy(owner, { ref: 'tok-2', ago: HOUR });
    expect(await env.take(0, owner)).toMatchObject({ ok: false });
    await env.sql(`UPDATE plan_usage SET period_end = now() - interval '1 second' WHERE owner_id = $1`, [owner]); // the clock passes the end
    expect(allowed(await Promise.all(Array.from({ length: 5 }, (_, i) => env.take(i % 2, owner))))).toBe(3);
    expect(await rows(owner)).toHaveLength(2);
  });
  it('upgrade to Pro Plus on a different subscription mid-window: the larger allowance applies, the used count stays', async () => {
    const owner = newOwner();
    await buy(owner, { ref: 'tok-1', ago: 5 * HOUR });
    await ageAnchor('tok-1', 0, 4);
    for (let i = 0; i < 3; i += 1) expect((await env.take(0, owner)).ok).toBe(true);
    expect(await env.take(0, owner)).toMatchObject({ ok: false });
    await buy(owner, { platform: 'google', ref: 'tok-9', product: 'planpal.pro-plus.monthly', ago: HOUR }); // other store, other anchor
    expect(allowed(await Promise.all(Array.from({ length: 6 }, (_, i) => env.take(i % 2, owner))))).toBe(3); // 6 in total minus 3 used
    expect(await used(owner)).toBe(6);
    expect(await rows(owner)).toHaveLength(1);
    expect((await svc.read(owner)).tier).toBe('pro_plus');
  });
  it('the summary reads the same running window, so a new subscription does not show a reset counter', async () => {
    const owner = newOwner();
    await buy(owner, { platform: 'google', ref: 'tok-1', ago: 5 * HOUR });
    await ageAnchor('tok-1', 0, 4);
    for (let i = 0; i < 2; i += 1) await env.take(0, owner);
    await note('SUBSCRIPTION_REVOKED', Date.now() - 4 * HOUR, { ref: 'tok-1' }, svc, 'google');
    await buy(owner, { platform: 'google', ref: 'tok-2', ago: HOUR });
    const view = await env.meters[0].summary(owner);
    expect(view.units.ai_job).toMatchObject({ allowance: 3, used: 2 });
  });
  it('a subscriber without an anchor keeps the used count when an auto-renew-off event gives the row an anchor', async () => {
    const owner = newOwner();
    await buy(owner, { ago: 5 * HOUR });
    await env.sql(`UPDATE store_subscriptions SET anchor_at = NULL, billing_period = NULL WHERE subscription_ref = 'orig-1'`); // a pre-DC-066 row
    for (let i = 0; i < 3; i += 1) expect((await env.take(0, owner)).ok).toBe(true);
    expect(await env.take(0, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    expect(await note('DID_CHANGE_RENEWAL_STATUS:AUTO_RENEW_DISABLED', Date.now() - HOUR, { periodEnd: iso(Date.now() + 25 * DAY) })).toBe('applied');
    expect((await sub()).anchor_at).not.toBeNull(); // the event gave the row an anchor
    expect(await env.take(1, owner)).toMatchObject({ ok: false, refusal: { reason: 'plan_allowance' } });
    expect(await used(owner)).toBe(3);
    expect(await rows(owner)).toHaveLength(1);
  });
  it('concurrent first uses open exactly one window row, on both replicas', async () => {
    const owner = newOwner();
    await buy(owner, { product: 'planpal.pro-plus.annual', days: 360, ago: HOUR });
    await ageAnchor('orig-1', 5, 3);
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => env.take(i % 2, owner)));
    expect(allowed(results)).toBe(6);
    expect(await rows(owner)).toHaveLength(1);
    expect(await used(owner)).toBe(6);
  });
  it('concurrent first uses across two different subscriptions of one owner still open one window', async () => {
    const owner = newOwner();
    await buy(owner, { platform: 'google', ref: 'tok-1', ago: 5 * HOUR });
    await buy(owner, { platform: 'apple', ref: 'orig-2', ago: 4 * HOUR, days: 20 });
    await env.sql(`UPDATE store_subscriptions SET anchor_at = now() - interval '3 days' WHERE subscription_ref = 'tok-1'`);
    await env.sql(`UPDATE store_subscriptions SET anchor_at = now() - interval '9 days' WHERE subscription_ref = 'orig-2'`);
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => env.take(i % 2, owner)));
    expect(allowed(results)).toBe(3);
    expect(await rows(owner)).toHaveLength(1);
  });
});

describe('ads: both paid tiers request zero ads', () => {
  it('Pro and Pro Plus, monthly and annual, hold ad_free; only a verified Free account may be asked to show ads', async () => {
    const results = [];
    for (const [i, product] of ['planpal.pro.monthly', 'planpal.pro.annual', 'planpal.pro-plus.monthly', 'planpal.pro-plus.annual'].entries()) {
      const owner = newOwner();
      const view = await buy(owner, { product, ref: `ads-${i}`, days: product.endsWith('annual') ? 360 : 30 });
      results.push([product, view.entitlements.includes('ad_free'), mayRequestAds(view), await svc.allows(owner, 'ad_free')]);
    }
    expect(results).toEqual([
      ['planpal.pro.monthly', true, false, true], ['planpal.pro.annual', true, false, true],
      ['planpal.pro-plus.monthly', true, false, true], ['planpal.pro-plus.annual', true, false, true],
    ]);
    expect(mayRequestAds(await svc.read(newOwner()))).toBe(true); // Free
    expect(mayRequestAds(null)).toBe(false); // unknown: fail closed
  });
  it('a refunded or expired account is Free again and may be shown ads; a grace account still may not', async () => {
    const [refunded, grace] = [newOwner(), newOwner()];
    await buy(refunded, { ref: 'r1', ago: 3 * HOUR });
    await note('REFUND', Date.now() - HOUR, { ref: 'r1' });
    expect(mayRequestAds(await svc.read(refunded))).toBe(true);
    await buy(grace, { ref: 'g1', ago: 3 * HOUR });
    await note('DID_FAIL_TO_RENEW:GRACE_PERIOD', Date.now() - HOUR, { ref: 'g1', periodEnd: iso(Date.now() - 1000), graceEnd: iso(Date.now() + DAY) });
    expect(mayRequestAds(await svc.read(grace))).toBe(false);
  });
});

describe('downgrade preserves Free data', () => {
  it('tasks made while subscribed stay readable and editable after a refund, and Free can keep adding tasks', async () => {
    const owner = newOwner();
    const app = createApp({ database: shared(env.replicas[0]), identity, consent: consentGranted, entitlements: svc });
    const headers = (extra = {}) => ({ authorization: `Bearer ${owner}`, ...extra });
    await buy(owner, { product: 'planpal.pro-plus.annual', days: 360, ago: 3 * HOUR });
    const created = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: headers({ 'idempotency-key': randomUUID() }), payload: { title: 'Written while Pro Plus' } });
    expect(created.statusCode).toBe(201);
    await note('REFUND', Date.now() - HOUR);
    expect((await svc.read(owner)).tier).toBe('free');
    const list = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: headers() });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).toContain('Written while Pro Plus');
    const more = await app.inject({ method: 'POST', url: '/api/v1/tasks', headers: headers({ 'idempotency-key': randomUUID() }), payload: { title: 'Written on Free' } });
    expect(more.statusCode).toBe(201);
    expect((await env.sql('SELECT count(*)::int AS n FROM tasks WHERE owner_id = $1', [owner]))[0].n).toBe(2);
  });
});
