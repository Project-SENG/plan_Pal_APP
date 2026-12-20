// DC-067 on a real, fully migrated scratch PostgreSQL database, over two API replicas. Every purchase, store id and amount below is a fixture.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { DEFAULT_PLAN_POLICY, walletDigest } from '../../apps/api/src/modules/usage/plan.ts';
import { readTopUpCatalog } from '../../apps/api/src/modules/wallet/config.ts';
import {
  CATALOG, HOUR, again, consentGranted, createWalletEnv, identity, iso, owners, refOf, refundNotice, request, REQUEST_MICROS, roomy, shared, subscribe, topUp,
} from './helpers.mjs';

let env;
beforeAll(async () => { env = await createWalletEnv(); env.quiet(); }, 180000);
afterAll(async () => { await env?.drop(); });
beforeEach(async () => { await env.reset(); });

const n = async (text, params) => Number((await env.sql(text, params))[0].n);
const wallets = (owner) => env.sql('SELECT granted::int, consumed::int, revoked::int, state FROM usage_wallets WHERE owner_id = $1 ORDER BY granted_at, id', [owner]);
const balance = async (owner, unit = 'ai_job') => (await env.services[0].read(owner)).balances[unit];
const buy = async (owner, overrides = {}, platform = 'google', replica = 0) =>
  env.services[replica].purchase(owner, platform, topUp(await env.binding(owner), overrides));
const refuses = (promise) => promise.then(() => null, (error) => error);

describe('a verified purchase grants its catalog units exactly once', () => {
  it('grants what the catalog says for the product, and a repeat of the same proof adds nothing', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    const first = await env.services[0].purchase(owner, 'google', proof);
    expect(first).toMatchObject({ outcome: 'granted', store_finish: 'done', wallet: { balances: { ai_job: 50, audio_second: 0 } } });
    for (let i = 0; i < 3; i++) expect(await env.services[i % 2].purchase(owner, 'google', again(proof))).toMatchObject({ outcome: 'duplicate', wallet: { balances: { ai_job: 50 } } });
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 0, revoked: 0, state: 'active' }]);
    expect(await n('SELECT count(*)::int AS n FROM wallet_purchases WHERE owner_id = $1', [owner])).toBe(1);
  });

  it('twenty simultaneous callbacks for one purchase, spread over two replicas, grant once', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner), { product: 'planpal.topup.voice600' });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => env.services[i % 2].purchase(owner, 'apple', proof)));
    expect(results.filter((r) => r.outcome === 'granted')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'duplicate')).toHaveLength(19);
    expect(await balance(owner, 'audio_second')).toBe(600);
    expect(await n('SELECT count(*)::int AS n FROM usage_wallets WHERE owner_id = $1', [owner])).toBe(1);
  });

  it('refuses a product that is not in the catalog, a forged proof and a canceled purchase, and grants nothing', async () => {
    const [owner] = owners(1);
    const binding = await env.binding(owner);
    for (const token of [topUp(binding, { product: 'planpal.topup.unknown' }), `${topUp(binding)}x`, 'garbage', topUp(binding, { state: 'canceled' }),
      topUp(binding, { purchasedAt: iso(Date.now() + 2 * HOUR) })]) {
      expect((await refuses(env.services[0].purchase(owner, 'google', token)))?.status ?? 'granted').toBe(422);
    }
    expect(await n('SELECT count(*)::int AS n FROM usage_wallets WHERE owner_id = $1', [owner])).toBe(0);
  });

  it('a pending purchase grants nothing, and the same purchase grants once it is paid', async () => {
    const [owner] = owners(1);
    const binding = await env.binding(owner);
    const ref = `order-pending-${randomUUID()}`;
    expect(await env.services[0].purchase(owner, 'google', topUp(binding, { ref, state: 'pending' }))).toMatchObject({ outcome: 'pending', store_finish: 'not_needed', wallet: { balances: { ai_job: 0 } } });
    expect(await env.services[1].purchase(owner, 'google', topUp(binding, { ref }))).toMatchObject({ outcome: 'granted', wallet: { balances: { ai_job: 50 } } });
  });

  it('a store that cannot be reached answers 503 and changes nothing', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    env.adapters.google.down = true;
    expect((await refuses(env.services[0].purchase(owner, 'google', proof)))?.status).toBe(503);
    expect(await balance(owner)).toBe(0);
    env.adapters.google.down = false;
    expect(await env.services[0].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'granted' });
  });
});

describe('a purchase belongs to one account', () => {
  it('needs the account\'s own binding token: none, or another account\'s, is refused', async () => {
    const [a, b] = owners(2);
    const bindingA = await env.binding(a);
    await env.binding(b);
    for (const binding of [null, bindingA, randomUUID()]) {
      expect((await refuses(env.services[0].purchase(b, 'google', topUp(binding))))?.status).toBe(422);
    }
    expect(await balance(b)).toBe(0);
  });

  it('is never moved: the same purchase presented by a second account is refused and the first keeps its units', async () => {
    const [a, b] = owners(2);
    const proofA = topUp(await env.binding(a));
    await env.services[0].purchase(a, 'google', proofA);
    // B's own token on A's purchase ref: the store would have bound it to A, but even a forged claim cannot move it.
    const stolen = topUp(await env.binding(b), { ref: refOf(proofA) });
    expect((await refuses(env.services[1].purchase(b, 'google', stolen)))?.status).toBe(422);
    expect(await balance(a)).toBe(50);
    expect(await balance(b)).toBe(0);
  });

  it('keeps the balance across a reinstall: another device or replica reads the same units, and resending the old proof adds nothing', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    expect(await env.services[1].read(owner)).toMatchObject({ balances: { ai_job: 50 } }); // "new device": nothing local, same account
    expect(await env.services[1].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'duplicate', wallet: { balances: { ai_job: 50 } } });
  });
});

describe('telling the store the purchase was delivered', () => {
  it('Google is consumed by the server once; Apple is finished by the app', async () => {
    const [owner] = owners(1);
    const google = topUp(await env.binding(owner));
    expect(await env.services[0].purchase(owner, 'google', google)).toMatchObject({ store_finish: 'done' });
    expect(await env.services[0].purchase(owner, 'google', google)).toMatchObject({ outcome: 'duplicate', store_finish: 'done' });
    expect(env.adapters.google.finished).toEqual([refOf(google)]); // once
    expect(await env.services[0].purchase(owner, 'apple', topUp(await env.binding(owner)))).toMatchObject({ outcome: 'granted', store_finish: 'on_device' });
    expect(env.adapters.apple.finished).toEqual([]);
  });

  it('a failed consume keeps the grant and is retried when the app resends the proof', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    env.adapters.google.finishFails = true;
    expect(await env.services[0].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'granted', store_finish: 'retrying', wallet: { balances: { ai_job: 50 } } });
    expect(await n('SELECT count(*)::int AS n FROM wallet_purchases WHERE store_finished_at IS NULL')).toBe(1);
    env.adapters.google.finishFails = false;
    expect(await env.services[1].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'duplicate', store_finish: 'done' });
    expect(env.adapters.google.finished).toEqual([refOf(proof)]);
    expect(await balance(owner)).toBe(50);
  });

  it('stores no store reference, receipt or token anywhere', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    await env.services[0].handleNotification('google', ...Object.values(refundNotice(refOf(proof) + '-other')));
    const dump = JSON.stringify([await env.sql('SELECT * FROM wallet_purchases'), await env.sql('SELECT * FROM wallet_events'), await env.sql('SELECT * FROM wallet_refund_notices'), await env.sql('SELECT * FROM usage_wallets')]);
    expect(dump).not.toContain(refOf(proof));
    expect(dump).not.toContain(proof.split('.')[1]);
  });
});

describe('refunds', () => {
  it('revoke the units still unused and keep the ones already used', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    const [g] = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY);
    for (let i = 0; i < 3; i++) { const r = await g.reserve(request(owner)); expect(r.ok).toBe(true); await g.settle(r.ticket, { inputTokens: 1000, outputTokens: 400 }, true); }
    const { rawBody, headers } = refundNotice(refOf(proof));
    expect(await env.services[1].handleNotification('google', rawBody, headers)).toBe('refunded');
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 3, revoked: 47, state: 'refunded' }]);
    expect(await balance(owner)).toBe(0);
    expect((await g.reserve(request(owner))).refusal.reason).toBe('wallet_empty');
  });

  it('a repeated callback, or a second notification for the same purchase, changes nothing', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    const first = refundNotice(refOf(proof));
    expect(await env.services[0].handleNotification('google', first.rawBody, first.headers)).toBe('refunded');
    expect(await env.services[1].handleNotification('google', first.rawBody, first.headers)).toBe('duplicate');
    const second = refundNotice(refOf(proof));
    expect(await env.services[1].handleNotification('google', second.rawBody, second.headers)).toBe('duplicate');
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 0, revoked: 50, state: 'refunded' }]);
  });

  it('arriving before the purchase is bound: remembered, and applied the moment the purchase is bound', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    const early = refundNotice(refOf(proof));
    expect(await env.services[0].handleNotification('google', early.rawBody, early.headers)).toBe('noticed');
    expect(await env.services[1].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'refunded', wallet: { balances: { ai_job: 0 } } });
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 0, revoked: 50, state: 'refunded' }]);
    expect(await env.services[0].purchase(owner, 'google', proof)).toMatchObject({ outcome: 'refunded' });
  });

  it('a purchase the store already reports as refunded grants nothing, now or later', async () => {
    const [owner] = owners(1);
    const binding = await env.binding(owner);
    const ref = `order-refunded-${randomUUID()}`;
    expect(await env.services[0].purchase(owner, 'google', topUp(binding, { ref, state: 'refunded' }))).toMatchObject({ outcome: 'refunded', wallet: { balances: { ai_job: 0 } } });
    expect(await env.services[0].purchase(owner, 'google', topUp(binding, { ref }))).toMatchObject({ outcome: 'refunded', wallet: { balances: { ai_job: 0 } } });
  });

  it('refuse a forged notification, and pass on one that is not about a top-up', async () => {
    const proof = topUp(await env.binding(randomUUID()));
    const { rawBody, headers } = refundNotice(refOf(proof));
    expect((await refuses(env.services[0].handleNotification('google', rawBody + ' ', headers)))?.status).toBe(401);
    expect((await refuses(env.services[0].handleNotification('google', rawBody, {})))?.status).toBe(401);
    const sub = refundNotice('whatever', { type: 'SUBSCRIPTION' });
    expect(await env.services[0].handleNotification('google', sub.rawBody, sub.headers)).toBe('not_topup');
  });

  it('reconciliation applies a refund whose notification was lost, once, and reports an unreachable store', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    env.adapters.google.refunds.push({ platform: 'google', eventId: 'voided-1', eventTime: new Date(), purchaseRef: refOf(proof) });
    expect(await env.services[0].reconcile()).toMatchObject({ refunded: 1, unreachable: 0 });
    expect(await env.services[1].reconcile()).toMatchObject({ refunded: 0 });
    expect(await balance(owner)).toBe(0);
    env.adapters.apple.down = true;
    expect(await env.services[0].reconcile()).toMatchObject({ unreachable: 1 });
  });
});

describe('the ledger', () => {
  it('lists credit_grant, debit and revoke entries that add up to the balance, to the unit', async () => {
    const [owner] = owners(1);
    const proof = topUp(await env.binding(owner));
    await env.services[0].purchase(owner, 'google', proof);
    const [g] = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY);
    const a = await g.reserve(request(owner)); await g.settle(a.ticket, { inputTokens: 1000, outputTokens: 400 }, true);
    const b = await g.reserve(request(owner)); await g.settle(b.ticket, null, false); // failed call: the unit goes back, so it is not a debit
    const c = await g.reserve(request(owner)); // still held: counts as a debit until settled
    const sum = async () => (await env.sql(`SELECT coalesce(sum(CASE kind WHEN 'grant' THEN units ELSE -units END), 0)::int AS n FROM wallet_ledger WHERE owner_id = $1`, [owner]))[0].n;
    expect(await sum()).toBe(48);
    expect(await balance(owner)).toBe(48);
    expect((await env.services[0].read(owner)).entries.map((e) => `${e.kind}:${e.units}`).sort()).toEqual(['debit:1', 'debit:1', 'grant:50']);
    await g.settle(c.ticket, null, false);
    const refund = refundNotice(refOf(proof));
    await env.services[0].handleNotification('google', refund.rawBody, refund.headers);
    expect(await sum()).toBe(0);
    expect(await balance(owner)).toBe(0);
    expect((await env.services[0].read(owner)).entries.map((e) => e.kind).sort()).toEqual(['debit', 'grant', 'revoke']);
    // A unit released after the refund is not handed back to the revoked purchase: still zero on both sides.
    const d = await g.reserve(request(owner));
    expect(d.ok).toBe(false);
  });

  it('shows one account\'s entries to that account only', async () => {
    const [a, b] = owners(2);
    await buy(a);
    expect((await env.services[0].read(b)).entries).toEqual([]);
    expect(await env.services[0].read(b)).toMatchObject({ balances: { ai_job: 0, audio_second: 0 } });
  });
});

describe('spending (explicit order, never overdrawn)', () => {
  const take = async (owner, options = {}) => {
    const plan = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY)[0].plan;
    return env.replicas[0].transaction((client) => plan.take(client, { owner, feature: 'command', quantity: 1, operationId: randomUUID(), funded: false, spendWallet: true, ...options }));
  };
  const walletOrder = async (owner) => (await env.sql(`SELECT w.granted::int AS granted FROM plan_usage_ledger l JOIN usage_wallets w ON w.id = l.wallet_id WHERE l.owner_id = $1 ORDER BY l.created_at, l.operation_id`, [owner])).map((r) => r.granted);

  it('uses the plan allowance first, then bought units; the wallet is untouched until the plan is used up', async () => {
    const [owner] = owners(1);
    await subscribe(env.sql, owner, 'pro');
    await env.services[0].purchase(owner, 'google', topUp(await env.binding(owner)));
    const plan = { pro: { ai_job: 2, audio_second: 60 }, pro_plus: { ai_job: 9, audio_second: 90 } };
    const [g] = env.ledgerGovernors(roomy(), {}, plan);
    const sources = [];
    for (let i = 0; i < 4; i++) { const r = await g.reserve(request(owner)); sources.push(r.ticket.plan.source); await g.settle(r.ticket, { inputTokens: 1000, outputTokens: 400 }, true); }
    expect(sources).toEqual(['plan', 'plan', 'wallet', 'wallet']);
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 2, revoked: 0, state: 'active' }]);
  });

  it('spends the wallet that expires soonest first, no expiry last, then the oldest purchase', async () => {
    const [owner] = owners(1);
    const grant = (units, expiresAt) => g0.plan.grantWallet({ owner, platform: 'test', purchaseRef: `order-${randomUUID()}`, unit: 'ai_job', units, expiresAt });
    const [g0] = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY);
    await grant(4, null);                                      // oldest, never expires
    await grant(3, new Date(Date.now() + 10 * 24 * HOUR));     // expires in 10 days
    await grant(2, new Date(Date.now() + 2 * 24 * HOUR));      // expires in 2 days
    await grant(1, null);                                      // newest, never expires
    for (let i = 0; i < 10; i++) expect((await take(owner)).ok).toBe(true);
    expect((await take(owner)).ok).toBe(false);
    expect(await walletOrder(owner)).toEqual([2, 2, 3, 3, 3, 4, 4, 4, 4, 1]);
  });

  it('never lets background work spend bought units, and an expired wallet buys nothing', async () => {
    const [owner] = owners(1);
    const [g] = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY);
    await g.plan.grantWallet({ owner, platform: 'test', purchaseRef: `order-${randomUUID()}`, unit: 'ai_job', units: 5 });
    expect((await take(owner, { spendWallet: false })).ok).toBe(false);
    await env.sql("UPDATE usage_wallets SET expires_at = now() - interval '1 second' WHERE owner_id = $1", [owner]);
    expect((await take(owner)).ok).toBe(false);
    expect(await balance(owner)).toBe(0);
  });

  it('thirty simultaneous spends over two replicas never go below zero: exactly the bought units are used', async () => {
    const [owner] = owners(1);
    await env.services[0].purchase(owner, 'google', topUp(await env.binding(owner)));
    await env.sql('UPDATE usage_wallets SET granted = 7 WHERE owner_id = $1', [owner]);
    const governors = env.ledgerGovernors(roomy(), {}, DEFAULT_PLAN_POLICY);
    const results = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      const r = await governors[i % 2].reserve(request(owner));
      if (r.ok) await governors[i % 2].settle(r.ticket, { inputTokens: 1000, outputTokens: 400 }, true);
      return r;
    }));
    // Exactly the 7 bought units are admitted, and every other call is refused because the wallet is empty.
    expect(results.filter((r) => r.ok)).toHaveLength(7);
    expect(results.filter((r) => !r.ok).map((r) => r.refusal.reason)).toEqual(Array(23).fill('wallet_empty'));
    expect(await wallets(owner)).toEqual([{ granted: 7, consumed: 7, revoked: 0, state: 'active' }]);
  });

  it('the daily money ceiling still blocks paid-wallet spending, and a refused call takes no unit', async () => {
    const [owner] = owners(1);
    await env.services[0].purchase(owner, 'google', topUp(await env.binding(owner)));
    const [g] = env.ledgerGovernors(roomy({ owner: { moneyMicrosPerDay: REQUEST_MICROS * 2 } }), {}, DEFAULT_PLAN_POLICY);
    for (let i = 0; i < 2; i++) { const r = await g.reserve(request(owner)); expect(r.ok).toBe(true); await g.settle(r.ticket, { inputTokens: 1000, outputTokens: 400 }, true); }
    expect(await g.reserve(request(owner))).toMatchObject({ ok: false, refusal: { reason: 'owner_money_day' } });
    expect(await wallets(owner)).toEqual([{ granted: 50, consumed: 2, revoked: 0, state: 'active' }]);
    expect(await balance(owner)).toBe(48); // the units are kept for tomorrow
  });
});

describe('account erasure', () => {
  it('removes the wallet, its purchase records and its ledger entries with the account', async () => {
    const [owner] = owners(1);
    await buy(owner);
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [owner]);
    for (const table of ['usage_wallets', 'wallet_purchases']) expect(await n(`SELECT count(*)::int AS n FROM ${table} WHERE owner_id = $1`, [owner])).toBe(0);
    expect(await n('SELECT count(*)::int AS n FROM wallet_ledger WHERE owner_id = $1', [owner])).toBe(0);
  });
});

describe('configuration', () => {
  it('reads the catalog from STORE_TOPUPS, has no built-in product, and names only the variable on a bad entry', () => {
    expect(readTopUpCatalog({}).size).toBe(0);
    expect(readTopUpCatalog({ STORE_TOPUPS: 'apple:planpal.topup.ai50=ai_job:50, google:planpal.topup.voice600=audio_second:600' })).toEqual(new Map([
      ['apple:planpal.topup.ai50', { unit: 'ai_job', units: 50 }], ['google:planpal.topup.voice600', { unit: 'audio_second', units: 600 }]]));
    for (const bad of ['apple:x', 'steam:x=ai_job:5', 'apple:x=tokens:5', 'apple:x=ai_job:0', 'apple:x=ai_job:100001', 'apple:x=ai_job:5.5']) {
      expect(() => readTopUpCatalog({ STORE_TOPUPS: bad })).toThrow(/STORE_TOPUPS/);
      try { readTopUpCatalog({ STORE_TOPUPS: bad }); } catch (error) { expect(String(error.message)).not.toContain(bad); }
    }
    expect(CATALOG.size).toBe(4);
  });
});

describe('through the HTTP routes', () => {
  const app = (index = 0) => createApp({ database: shared(env.replicas[index]), identity, consent: consentGranted, wallet: env.services[index], entitlements: env.entitlements[index] });
  const as = (owner) => ({ authorization: 'Bearer ' + owner });

  it('require sign-in, accept only a proof (never units, a product or a price), and answer the contract shape', async () => {
    const a = app();
    expect((await a.inject({ method: 'GET', url: '/api/v1/wallet' })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: '/api/v1/wallet/purchases', payload: { platform: 'google', token: 'x' } })).statusCode).toBe(401);
    const owner = randomUUID();
    const empty = await a.inject({ method: 'GET', url: '/api/v1/wallet', headers: as(owner) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ balances: { ai_job: 0, audio_second: 0 }, entries: [] });
    for (const payload of [{ platform: 'google', token: 'x', units: 1000 }, { platform: 'google', token: 'x', product: 'planpal.topup.ai50' }, { platform: 'google', token: 'x', price: 1 },
      { platform: 'steam', token: 'x' }, { platform: 'google', token: '' }, {}]) {
      expect((await a.inject({ method: 'POST', url: '/api/v1/wallet/purchases', headers: as(owner), payload })).statusCode).toBe(422);
    }
    expect((await a.inject({ method: 'POST', url: '/api/v1/wallet/purchases', headers: as(owner), payload: { platform: 'google', token: 'forged' } })).statusCode).toBe(422);
    await a.close();
  });

  it('buy, read, then a refund on the store webhook, while subscription events still reach the entitlement service', async () => {
    const a = app();
    const owner = randomUUID();
    const proof = topUp(await env.binding(owner));
    const bought = await a.inject({ method: 'POST', url: '/api/v1/wallet/purchases', headers: as(owner), payload: { platform: 'google', token: proof } });
    expect(bought.statusCode).toBe(200);
    expect(bought.json()).toMatchObject({ outcome: 'granted', store_finish: 'done', wallet: { balances: { ai_job: 50, audio_second: 0 } } });
    expect((await a.inject({ method: 'GET', url: '/api/v1/wallet', headers: as(owner) })).json().entries).toMatchObject([{ kind: 'grant', unit: 'ai_job', units: 50 }]);
    const hook = (notice) => a.inject({ method: 'POST', url: '/webhooks/store/google', headers: { 'content-type': 'application/json', ...notice.headers }, payload: notice.rawBody });
    const refund = await hook(refundNotice(refOf(proof)));
    expect(refund.json()).toEqual({ received: true, outcome: 'refunded' });
    expect((await a.inject({ method: 'GET', url: '/api/v1/wallet', headers: as(owner) })).json().balances.ai_job).toBe(0);
    // A subscription notification takes the DC-056 path (nobody bound that subscription yet, so it is kept as unbound).
    const { signTestNotification } = await import('../../apps/api/src/modules/entitlements/test-adapter.ts');
    const subscription = signTestNotification(SECRET_FOR_SUBS, { id: `evt-${randomUUID()}`, type: 'SUBSCRIPTION_RENEWED', time: iso(Date.now()), ref: 'sub-x' });
    const sub = await hook(subscription);
    expect(sub.statusCode).toBe(200);
    expect(sub.json()).toMatchObject({ received: true, outcome: 'unbound' });
    // A forged notification is refused by whichever service reads it.
    expect((await a.inject({ method: 'POST', url: '/webhooks/store/google', headers: { 'content-type': 'application/json', 'x-test-signature': '00' }, payload: '{}' })).statusCode).toBe(401);
    await a.close();
  });
});
const SECRET_FOR_SUBS = (await import('./helpers.mjs')).SECRET;
void walletDigest;
