// DC-073 acceptance on a real, fully migrated scratch PostgreSQL database, through the real HTTP routes of two API replicas (two pools)
// that share only the database, with the signed store TEST double (no real Apple or Google adapter exists yet):
//   - restore unlocks owned packs on a second device or session of the same account
//   - a forged or unverifiable receipt fails and leaves no ownership row
//   - a refund blocks NEW imports of the pack and keeps every task already imported
//   - duplicate, replayed and concurrent notifications and purchases create one entitlement
//   - a purchase bound to another account is refused, never moved
//   - revoked, then bought again, unlocks again; a replay of the refunded purchase does not
//   - erasing the account erases the rows; the AI allowance is separate in both directions
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/api/src/app.ts';
import { AI_ALLOWANCE_NOTICE } from '../../apps/api/src/modules/template-packs/disclosure.ts';
import { TemplatePackService } from '../../apps/api/src/modules/template-packs/service.ts';
import { signTestPack } from '../../apps/api/src/modules/template-packs/test-adapter.ts';
import { counts, createEnv, iso, importBody, PACK_A, PACK_B, proof, refOf, refundNotice, WORK } from './helpers.mjs';

let env;
beforeAll(async () => { env = await createEnv(); }, 180000);
afterAll(async () => { await env?.close(); });
beforeEach(async () => { await env.reset(); });

const buy = (who, token, app) => env.call(who.owner, 'POST', '/template-packs/purchases', { platform: 'apple', token }, app);
const packs = async (who, app) => (await env.call(who.owner, 'GET', '/template-packs', undefined, app)).body;
const rows = (table, owner) => env.sql(`SELECT * FROM ${table} WHERE owner_id = $1 ORDER BY 1`, [owner]);
const ownership = (owner) => env.sql('SELECT pack_id, status, purchase_digest, revoked_at FROM template_pack_ownership WHERE owner_id = $1 ORDER BY pack_id', [owner]);
const tasksOf = (owner) => env.sql('SELECT id, title, version, status, due_at FROM tasks WHERE owner_id = $1 ORDER BY id', [owner]);
const flip = (token) => token.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));

describe('purchase and restore', () => {
  it('a verified purchase unlocks the pack for the account; another device and another replica see it; a free pack needs nothing', async () => {
    const me = await env.person();
    const before = await env.call(me.owner, 'GET', '/templates');
    expect(before.body.items.filter((item) => item.locked).map((item) => item.slug)).toEqual(['paid-fixture-a', 'paid-fixture-b']);
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);

    const bought = await buy(me, proof(me.binding));
    expect(bought.status).toBe(200);
    expect(bought.body).toMatchObject({ outcome: 'granted', pack_id: PACK_A, ai_allowance_notice: AI_ALLOWANCE_NOTICE });
    expect(bought.body.items.map((item) => [item.pack_id, item.status])).toEqual([[PACK_A, 'owned']]);

    // "Device 2": another session on the other replica of the SAME account reads the same ownership, with no proof at all.
    const second = await packs(me, env.apps[1]);
    expect(second.items.map((item) => [item.pack_id, item.status])).toEqual([[PACK_A, 'owned']]);
    expect(second.ai_allowance_notice).toBe(AI_ALLOWANCE_NOTICE);
    const listed = await env.call(me.owner, 'GET', '/templates', undefined, env.apps[1]);
    expect(listed.body.items.filter((item) => item.locked).map((item) => item.slug)).toEqual(['paid-fixture-b']);
    expect(listed.body.ai_allowance_notice).toBe(AI_ALLOWANCE_NOTICE);
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A), env.apps[1])).status).toBe(201);
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(WORK))).status).toBe(201); // a free pack never needed a purchase

    // Another account owns nothing.
    const stranger = await env.person();
    expect((await packs(stranger)).items).toEqual([]);
    expect((await env.call(stranger.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);
  });

  it('restore re-verifies the store proofs and unlocks every pack the account bought, also ones the app never reported', async () => {
    const me = await env.person();
    const a = proof(me.binding, { product: 'test.pack.a' });
    const b = proof(me.binding, { product: 'test.pack.b' });
    // Neither purchase was ever reported to the server (a crash after the store charged). A reinstall restores both.
    expect((await packs(me)).items).toEqual([]);
    const restored = await env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: a }, { platform: 'apple', token: b }] }, env.apps[1]);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ restored: 2, skipped: 0, ai_allowance_notice: AI_ALLOWANCE_NOTICE });
    expect(restored.body.items.map((item) => item.pack_id).sort()).toEqual([PACK_A, PACK_B].sort());
    // Restore again, from the first replica: nothing new, the same list.
    const again = await env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: a }] });
    expect(again.body).toMatchObject({ restored: 1, skipped: 0 });
    expect(again.body.items).toHaveLength(2);
    expect((await ownership(me.owner)).map((row) => row.status)).toEqual(['owned', 'owned']);
    expect(await rows('template_pack_purchases', me.owner)).toHaveLength(2);
    for (const pack of [PACK_A, PACK_B]) expect((await env.call(me.owner, 'POST', '/template-imports', importBody(pack), env.apps[1])).status).toBe(201);
  });

  it('restore skips a forged proof and one bound to another account, and fails when nothing links', async () => {
    const me = await env.person();
    const other = await env.person();
    const good = proof(me.binding, { product: 'test.pack.a' });
    const forged = flip(proof(me.binding, { product: 'test.pack.b' }));
    const foreign = proof(other.binding, { product: 'test.pack.b' });
    const mixed = await env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: forged }, { platform: 'apple', token: foreign }, { platform: 'apple', token: good }] });
    expect(mixed.status).toBe(200);
    expect(mixed.body).toMatchObject({ restored: 1, skipped: 2 });
    expect(mixed.body.items.map((item) => item.pack_id)).toEqual([PACK_A]);
    const none = await env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: forged }, { platform: 'apple', token: foreign }] });
    expect(none.status).toBe(422);
    expect(none.body.error.code).toBe('VALIDATION_ERROR');
    expect(await ownership(other.owner)).toEqual([]);
    expect((await ownership(me.owner)).map((row) => row.pack_id)).toEqual([PACK_A]);
  });

  it('the store acknowledge: Google on the server, Apple on the device, a failure keeps the unlock and retries on the next proof', async () => {
    const me = await env.person();
    const google = proof(me.binding, { product: 'test.pack.a' });
    const done = await env.call(me.owner, 'POST', '/template-packs/purchases', { platform: 'google', token: google });
    expect(done.body).toMatchObject({ outcome: 'granted', store_finish: 'done' });
    expect(env.adapters.google.finished).toEqual([refOf(google)]);
    const apple = await buy(me, proof(me.binding, { product: 'test.pack.b' }));
    expect(apple.body).toMatchObject({ outcome: 'granted', store_finish: 'on_device' });

    const other = await env.person();
    env.adapters.google.finishFails = true;
    const flaky = proof(other.binding, { product: 'test.pack.a' });
    const first = await env.call(other.owner, 'POST', '/template-packs/purchases', { platform: 'google', token: flaky });
    expect(first.body).toMatchObject({ outcome: 'granted', store_finish: 'retrying' });
    expect((await ownership(other.owner)).map((row) => row.status)).toEqual(['owned']); // the unlock stands
    env.adapters.google.finishFails = false;
    const retry = await env.call(other.owner, 'POST', '/template-packs/purchases', { platform: 'google', token: flaky });
    expect(retry.body).toMatchObject({ outcome: 'duplicate', store_finish: 'done' });
    expect(env.adapters.google.finished).toContain(refOf(flaky));
  });

  it('a pending purchase unlocks nothing; the store being down answers 503 and changes nothing', async () => {
    const me = await env.person();
    const pending = await buy(me, proof(me.binding, { state: 'pending' }));
    expect(pending.body).toMatchObject({ outcome: 'pending', store_finish: 'not_needed' });
    expect(await ownership(me.owner)).toEqual([]);
    env.adapters.apple.down = true;
    const down = await buy(me, proof(me.binding));
    expect(down.status).toBe(503);
    expect(down.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(await ownership(me.owner)).toEqual([]);
  });
});

describe('forged and unverifiable receipts', () => {
  it('every forged or unusable proof is refused with the shared error envelope and writes no row', async () => {
    const me = await env.person();
    const good = proof(me.binding);
    const [body, signature] = good.split('.');
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const forgeries = {
      'a changed signature': flip(good),
      'a changed body with the old signature': `${Buffer.from(JSON.stringify({ ...claims, product: 'test.pack.b' })).toString('base64url')}.${signature}`,
      'signed with another key': signTestPack('some-other-key', { ref: 'x', product: 'test.pack.a', purchasedAt: iso(Date.now() - 1000), binding: me.binding }),
      'no signature': body,
      'not a proof': 'not-a-proof',
      'a product that is not a pack': proof(me.binding, { product: 'test.topup.ai50' }),
      'a canceled purchase': proof(me.binding, { state: 'canceled' }),
      'a purchase dated in the future': proof(me.binding, { purchasedAt: iso(Date.now() + 3_600_000) }),
      'no account binding': proof(null),
      'a binding that belongs to nobody': proof(randomUUID()),
    };
    for (const [name, token] of Object.entries(forgeries)) {
      const refused = await buy(me, token);
      expect(refused.status, name).toBe(422);
      expect(refused.body.error.code, name).toBe('VALIDATION_ERROR');
      expect(refused.body.error.requestId, name).toBeTruthy();
    }
    expect(await ownership(me.owner)).toEqual([]);
    expect(await rows('template_pack_purchases', me.owner)).toEqual([]);
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);
    // A malformed request is the same shared envelope.
    expect((await env.call(me.owner, 'POST', '/template-packs/purchases', { platform: 'apple' })).status).toBe(422);
    expect((await env.call(me.owner, 'POST', '/template-packs/purchases', { platform: 'windows', token: 'x' })).status).toBe(422);
    // No identity, no answer.
    const anonymous = await env.apps[0].inject({ method: 'POST', url: '/api/v1/template-packs/purchases', payload: { platform: 'apple', token: good } });
    expect(anonymous.statusCode).toBe(401);
  });

  it('with no store adapter configured a purchase answers 503 and the list still reads', async () => {
    const me = await env.person();
    const database = env.replicas[0];
    const bare = createApp({
      database: { transaction: (run) => database.transaction(run), ping: () => database.ping(), ownsResource: (...a) => database.ownsResource(...a), deletionPending: (...a) => database.deletionPending(...a), async close() {} },
      identity: { async verify(ownerId) { return { ownerId, sessionId: 's' }; } },
      templatePacks: new TemplatePackService(database),
    });
    const headers = { authorization: `Bearer ${me.owner}` };
    const refused = await bare.inject({ method: 'POST', url: '/api/v1/template-packs/purchases', headers, payload: { platform: 'apple', token: proof(me.binding) } });
    expect(refused.statusCode).toBe(503);
    expect((await bare.inject({ method: 'GET', url: '/api/v1/template-packs', headers })).statusCode).toBe(200);
    await bare.close();
  });
});

describe('refund and revocation', () => {
  it('a refund blocks new imports of the pack and keeps every task already imported', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    const imported = await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A));
    expect(imported.status).toBe(201);
    // The person edits an imported task.
    const first = imported.body.task_ids[0];
    const fetched = (await env.call(me.owner, 'GET', `/tasks/${first}`)).body.task;
    expect((await env.call(me.owner, 'PATCH', `/tasks/${first}`, { expected_version: fetched.version, title: 'My own title', duration_minutes: 60, due_at: null })).status).toBe(200);
    const tasksBefore = await tasksOf(me.owner);
    const importsBefore = await rows('template_imports', me.owner);
    expect(tasksBefore.length).toBeGreaterThan(1);

    const refunded = await env.webhook('apple', refundNotice(refOf(token)));
    expect(refunded).toEqual({ status: 200, body: { received: true, outcome: 'revoked' } });

    const list = await packs(me, env.apps[1]);
    expect(list.items).toMatchObject([{ pack_id: PACK_A, status: 'revoked' }]);
    expect(list.items[0].revoked_at).toBeTruthy();
    // New imports are refused with a clear code, before anything is created.
    const refused = await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A, { repeat: true }), env.apps[1]);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('TEMPLATE_PACK_NOT_OWNED');
    expect((await env.call(me.owner, 'GET', '/templates')).body.items.find((item) => item.slug === 'paid-fixture-a').locked).toBe(true);
    // Nothing already imported was deleted or changed.
    expect(await tasksOf(me.owner)).toEqual(tasksBefore);
    expect(await rows('template_imports', me.owner)).toEqual(importsBefore);
    expect((await env.call(me.owner, 'GET', `/tasks/${first}`)).body.task.title).toBe('My own title');
    // A retry of the import that already happened returns that same set (it creates nothing).
    const replay = await env.call(me.owner, 'POST', '/template-imports', { ...importBody(PACK_A), idempotency_key: importsBefore[0].idempotency_key });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(importsBefore[0].id);
    expect((await counts(env, me.owner)).tasks).toBe(tasksBefore.length);
    // A free pack is untouched by any of this.
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(WORK))).status).toBe(201);
  });

  it('a refund before the purchase was bound is remembered: the later proof unlocks nothing', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    const early = await env.webhook('apple', refundNotice(refOf(token)));
    expect(early.body).toEqual({ received: true, outcome: 'noticed' });
    const bought = await buy(me, token);
    expect(bought.body).toMatchObject({ outcome: 'refunded', store_finish: 'not_needed' });
    expect(await ownership(me.owner)).toEqual([]);
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);
    // A proof the store already reports as refunded behaves the same.
    expect((await buy(me, proof(me.binding, { state: 'refunded' }))).body.outcome).toBe('refunded');
    expect(await ownership(me.owner)).toEqual([]);
  });

  it('a refund is applied from a later proof when its notification was lost', async () => {
    const me = await env.person();
    const ref = `txn-lost-${randomUUID().slice(0, 8)}`;
    await buy(me, proof(me.binding, { ref }));
    expect((await ownership(me.owner))[0].status).toBe('owned');
    const restore = await env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: proof(me.binding, { ref, state: 'refunded' }) }] });
    expect(restore.status).toBe(422); // a refunded proof does not link
    expect((await ownership(me.owner))[0].status).toBe('revoked'); // the revocation was committed before the call answered 422
  });

  it('reconciliation applies the refunds the store reports once, and repeating it changes nothing', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    env.adapters.apple.refunds.push({ platform: 'apple', eventId: 'report-1', eventTime: new Date(), purchaseRef: refOf(token) });
    expect(await env.services[1].reconcile()).toMatchObject({ stores: 2, events: 1, revoked: 1, unreachable: 0 });
    expect((await ownership(me.owner))[0].status).toBe('revoked');
    expect(await env.services[0].reconcile()).toMatchObject({ events: 1, revoked: 0 });
    env.adapters.google.down = true;
    expect(await env.services[0].reconcile()).toMatchObject({ unreachable: 1 });
  });

  it('a notification that is forged is refused; one that is not about a pack changes nothing', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    const forged = refundNotice(refOf(token));
    forged.headers['x-test-signature'] = 'aa'.repeat(32);
    expect((await env.webhook('apple', forged)).status).toBe(401);
    expect((await ownership(me.owner))[0].status).toBe('owned');
    const other = await env.webhook('apple', refundNotice(refOf(token), { type: 'SUBSCRIPTION' }));
    expect(other.status).not.toBe(500);
    expect(other.body?.outcome).not.toBe('revoked');
    expect((await ownership(me.owner))[0].status).toBe('owned');
  });
});

describe('duplicates and concurrency', () => {
  it('the same proof sent again is one purchase and one ownership row', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    expect((await buy(me, token)).body.outcome).toBe('granted');
    expect((await buy(me, token, env.apps[1])).body.outcome).toBe('duplicate');
    expect((await buy(me, token)).body.outcome).toBe('duplicate');
    expect(await rows('template_pack_purchases', me.owner)).toHaveLength(1);
    expect(await ownership(me.owner)).toHaveLength(1);
  });

  it('twelve identical purchases racing on two replicas create exactly one entitlement', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => buy(me, token, env.apps[i % 2])));
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(results.filter((result) => result.body.outcome === 'granted')).toHaveLength(1);
    expect(results.filter((result) => result.body.outcome === 'duplicate')).toHaveLength(11);
    expect(await rows('template_pack_purchases', me.owner)).toHaveLength(1);
    expect(await ownership(me.owner)).toHaveLength(1);
  });

  it('a notification repeated, replayed and racing revokes once; other event ids for the same refund change nothing', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    const notice = refundNotice(refOf(token));
    const same = await Promise.all(Array.from({ length: 8 }, (_, i) => env.webhook('apple', notice, env.apps[i % 2])));
    expect(same.every((result) => result.status === 200)).toBe(true);
    expect(same.filter((result) => result.body.outcome === 'revoked')).toHaveLength(1);
    expect(same.filter((result) => result.body.outcome === 'duplicate')).toHaveLength(7);
    expect((await env.sql('SELECT count(*)::int AS n FROM template_pack_events'))[0].n).toBe(1);
    const different = await Promise.all(Array.from({ length: 6 }, (_, i) => env.webhook('apple', refundNotice(refOf(token)), env.apps[i % 2])));
    expect(different.every((result) => result.body.outcome === 'duplicate')).toBe(true);
    expect(await ownership(me.owner)).toHaveLength(1);
    expect((await ownership(me.owner))[0].status).toBe('revoked');
  });

  it('a refund racing the purchase of the same transaction never leaves the pack unlocked', async () => {
    for (let round = 0; round < 6; round++) {
      const me = await env.person();
      const token = proof(me.binding);
      await Promise.all([buy(me, token, env.apps[0]), env.webhook('apple', refundNotice(refOf(token)), env.apps[1])]);
      expect((await ownership(me.owner)).filter((row) => row.status === 'owned'), `round ${round}`).toEqual([]);
    }
  });

  it('a restore racing the refund of one of two purchases of the same pack never answers 500 (lock order: profile, purchase, ownership)', async () => {
    for (let round = 0; round < 60; round++) {
      const me = await env.person();
      const older = proof(me.binding, { product: 'test.pack.a' });
      const newer = proof(me.binding, { product: 'test.pack.a' });
      expect((await buy(me, older)).body.outcome).toBe('granted');
      const [restored, refunded] = await Promise.all([
        env.call(me.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: newer }, { platform: 'apple', token: older }] }, env.apps[0]),
        env.webhook('apple', refundNotice(refOf(older)), env.apps[1]),
      ]);
      expect(restored.status, `restore, round ${round}`).toBe(200);
      expect(refunded.status, `refund, round ${round}`).toBe(200);
    }
  });

  it('two different transactions for the same pack on two stores: one entitlement, kept until BOTH are refunded', async () => {
    const me = await env.person();
    const apple = proof(me.binding, { product: 'test.pack.a' });
    const google = proof(me.binding, { product: 'test.pack.a' });
    expect((await buy(me, apple)).body.outcome).toBe('granted');
    const second = await env.call(me.owner, 'POST', '/template-packs/purchases', { platform: 'google', token: google });
    expect(second.body.outcome).toBe('duplicate');
    expect(await ownership(me.owner)).toHaveLength(1);
    expect(await rows('template_pack_purchases', me.owner)).toHaveLength(2);
    expect((await env.webhook('apple', refundNotice(refOf(apple)))).body.outcome).toBe('revoked');
    expect((await ownership(me.owner))[0].status).toBe('owned'); // the Google purchase still backs it
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(201);
    expect((await env.webhook('google', refundNotice(refOf(google)))).body.outcome).toBe('revoked');
    expect((await ownership(me.owner))[0].status).toBe('revoked');
  });
});

describe('account binding', () => {
  it('a purchase bound to another account is refused and never moved', async () => {
    const owner1 = await env.person();
    const owner2 = await env.person();
    const token = proof(owner1.binding);
    expect((await buy(owner1, token)).body.outcome).toBe('granted');
    // The second account replays the first account's proof: it carries the first account's token.
    const stolen = await buy(owner2, token);
    expect(stolen.status).toBe(422);
    expect(stolen.body.error.code).toBe('VALIDATION_ERROR');
    expect(await ownership(owner2.owner)).toEqual([]);
    expect((await env.call(owner2.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);
    // Even a proof carrying the second account's token cannot take the same transaction: that digest is bound to the first account.
    expect((await buy(owner2, proof(owner2.binding, { ref: refOf(token) }))).status).toBe(422);
    expect(await ownership(owner2.owner)).toEqual([]);
    expect((await ownership(owner1.owner)).map((row) => row.status)).toEqual(['owned']);
    expect((await env.sql('SELECT owner_id FROM template_pack_purchases')).map((row) => row.owner_id)).toEqual([owner1.owner]);
  });

  it('only this account\'s own binding token is accepted, also for restore', async () => {
    const owner1 = await env.person();
    const owner2 = await env.person();
    const restoreForeign = await env.call(owner2.owner, 'POST', '/template-packs/restore', { proofs: [{ platform: 'apple', token: proof(owner1.binding) }] });
    expect(restoreForeign.status).toBe(422);
    expect(await ownership(owner2.owner)).toEqual([]);
    expect(await ownership(owner1.owner)).toEqual([]);
  });
});

describe('revoked and bought again', () => {
  it('a new purchase unlocks the pack again; a replay of the refunded purchase does not', async () => {
    const me = await env.person();
    const first = proof(me.binding);
    await buy(me, first);
    await env.webhook('apple', refundNotice(refOf(first)));
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);

    expect((await buy(me, first)).body.outcome).toBe('refunded');
    expect((await ownership(me.owner))[0].status).toBe('revoked');

    const second = proof(me.binding);
    expect((await buy(me, second, env.apps[1])).body.outcome).toBe('granted');
    expect((await ownership(me.owner))[0]).toMatchObject({ pack_id: PACK_A, status: 'owned', revoked_at: null });
    expect((await env.call(me.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(201);

    // The old refund arrives again, and the old proof is replayed: the new purchase is not affected.
    expect((await env.webhook('apple', refundNotice(refOf(first)))).body.outcome).toBe('duplicate');
    expect((await buy(me, first)).body.outcome).toBe('refunded');
    expect((await ownership(me.owner))[0].status).toBe('owned');
    // Refunding the new purchase revokes again.
    expect((await env.webhook('apple', refundNotice(refOf(second)))).body.outcome).toBe('revoked');
    expect((await ownership(me.owner))[0].status).toBe('revoked');
  });
});

describe('the AI allowance is separate', () => {
  it('a pack purchase gives no AI units and a plan or bought units do not unlock a pack', async () => {
    const me = await env.person();
    await buy(me, proof(me.binding));
    for (const table of ['usage_wallets', 'plan_usage', 'plan_usage_ledger', 'store_subscriptions']) {
      expect((await env.sql(`SELECT count(*)::int AS n FROM ${table} WHERE owner_id = $1`, [me.owner]))[0].n, table).toBe(0);
    }
    expect((await env.call(me.owner, 'GET', '/wallet')).body.balances).toEqual({ ai_job: 0, audio_second: 0 });

    const other = await env.person();
    await env.sql(`INSERT INTO store_subscriptions(platform, subscription_ref, owner_id, product_id, tier, state, auto_renew, period_end, last_event_at, last_event_id)
      VALUES ('apple', $1, $2, 'planpal.pro.monthly', 'pro_plus', 'active', true, now() + interval '20 days', now(), $1)`, [`sub-${randomUUID()}`, other.owner]);
    await env.sql("INSERT INTO usage_wallets(owner_id, source_digest, unit, granted) VALUES ($1, $2, 'ai_job', 500)", [other.owner, 'ab'.repeat(32)]);
    expect((await env.call(other.owner, 'POST', '/template-imports', importBody(PACK_A))).status).toBe(403);
    expect((await packs(other)).items).toEqual([]);
  });
});

describe('privacy and deletion', () => {
  it('erasing the account erases its ownership and purchase rows; the notification tables hold no account id', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    await buy(me, proof(me.binding, { product: 'test.pack.b' }));
    await env.webhook('apple', refundNotice(refOf(token)));
    expect((await rows('template_pack_ownership', me.owner)).length).toBe(2);
    expect((await env.sql('SELECT count(*)::int AS n FROM template_pack_events'))[0].n).toBe(1);
    await env.sql('DELETE FROM user_profiles WHERE owner_id = $1', [me.owner]);
    expect(await rows('template_pack_ownership', me.owner)).toEqual([]);
    expect(await rows('template_pack_purchases', me.owner)).toEqual([]);
    const columns = await env.sql("SELECT column_name FROM information_schema.columns WHERE table_name IN ('template_pack_events','template_pack_refund_notices') AND table_schema = current_schema()");
    expect(columns.map((column) => column.column_name).filter((name) => /owner|user|account/.test(name))).toEqual([]);
  });

  it('stores digests, never the purchase reference or the proof', async () => {
    const me = await env.person();
    const token = proof(me.binding);
    await buy(me, token);
    const dump = JSON.stringify(await env.sql('SELECT * FROM template_pack_purchases'));
    expect(dump).not.toContain(refOf(token));
    expect(dump).not.toContain(token.split('.')[1]);
    expect((await env.sql('SELECT purchase_digest FROM template_pack_purchases'))[0].purchase_digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

void PACK_B;
