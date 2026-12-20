// DC-073: STORE_TEMPLATE_PACKS parsing, the paid-pack startup check, the signed store double, and the one disclosure text.
// Product ids and pack ids below are TEST/ASSUMED values. No real store product exists yet.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigurationError } from '../../apps/api/src/config.js';
import { assertPackProducts, packProductKey, readPackProducts } from '../../apps/api/src/modules/template-packs/config.js';
import { AI_ALLOWANCE_NOTICE } from '../../apps/api/src/modules/template-packs/disclosure.js';
import { signTestPack, signTestPackNotification, TestPackAdapter } from '../../apps/api/src/modules/template-packs/test-adapter.js';
import { buildCatalog, contentHash, DEFAULT_CATALOG_DIR, loadCatalog, readLock } from '../../apps/api/src/modules/templates/catalog.js';
import { validateManifest } from '../../apps/api/src/modules/templates/manifest.js';

const PACK = 'a1b2c3d4-0000-4000-8000-0000000000a1';
const OTHER = 'a1b2c3d4-0000-4000-8000-0000000000b2';

describe('STORE_TEMPLATE_PACKS', () => {
  it('is empty when unset or blank: nothing is built in', () => {
    expect(readPackProducts({}).size).toBe(0);
    expect(readPackProducts({ STORE_TEMPLATE_PACKS: '  ' }).size).toBe(0);
  });

  it('maps each platform product to a pack id, lower-casing the id', () => {
    const map = readPackProducts({ STORE_TEMPLATE_PACKS: ` apple:test.pack.a=${PACK.toUpperCase()} , google:test.pack.a=${PACK},apple:test.pack.b=${OTHER}` });
    expect(map.get(packProductKey('apple', 'test.pack.a'))).toBe(PACK);
    expect(map.get(packProductKey('google', 'test.pack.a'))).toBe(PACK);
    expect(map.get(packProductKey('apple', 'test.pack.b'))).toBe(OTHER);
    expect(map.size).toBe(3);
  });

  it.each([
    ['an unknown platform', `windows:test.pack.a=${PACK}`],
    ['a missing pack id', 'apple:test.pack.a='],
    ['a pack id that is not a uuid', 'apple:test.pack.a=exam-two-weeks'],
    ['a product id with a space', `apple:test pack=${PACK}`],
    ['a product id that is too long', `apple:${'x'.repeat(151)}=${PACK}`],
    ['no equals sign', 'apple:test.pack.a'],
    ['the same product listed twice', `apple:test.pack.a=${PACK},apple:test.pack.a=${OTHER}`],
    ['two products for one pack on one platform', `apple:test.pack.a=${PACK},apple:test.pack.c=${PACK}`],
  ])('refuses %s and names only the variable', (_name, value) => {
    expect(() => readPackProducts({ STORE_TEMPLATE_PACKS: value })).toThrow(ConfigurationError);
    try { readPackProducts({ STORE_TEMPLATE_PACKS: value }); } catch (error) {
      expect((error as ConfigurationError).message).toContain('STORE_TEMPLATE_PACKS');
      expect((error as ConfigurationError).message).not.toContain('test.pack');
    }
  });

  it('allows one pack on both platforms', () => {
    expect(readPackProducts({ STORE_TEMPLATE_PACKS: `apple:a=${PACK},google:b=${PACK}` }).size).toBe(2);
  });
});

describe('assertPackProducts', () => {
  const shipped = loadCatalog();
  const free = [...shipped.byId.keys()][0]!;
  const paid = validateManifest({ ...shipped.byId.get(free)!.latest, id: PACK, slug: 'paid-config-fixture', version: 1, title: 'Paid config fixture', access: 'paid' });
  const lock = readLock(DEFAULT_CATALOG_DIR);
  const catalog = buildCatalog([...shipped.packs.flatMap((pack) => pack.versions), paid], { ...lock, versions: { ...lock.versions, 'paid-config-fixture@1': contentHash(paid) } });

  it('accepts a paid pack of the catalog', () => {
    expect(() => assertPackProducts(new Map([['apple:test.pack.a', PACK]]), catalog)).not.toThrow();
  });
  it('refuses a free pack: it needs no purchase', () => {
    expect(() => assertPackProducts(new Map([['apple:test.pack.a', free]]), catalog)).toThrow(ConfigurationError);
  });
  it('refuses a pack that is not in the catalog', () => {
    expect(() => assertPackProducts(new Map([['apple:test.pack.a', OTHER]]), catalog)).toThrow(/STORE_TEMPLATE_PACKS/);
  });
});

describe('the signed store double', () => {
  const secret = 'unit-test-secret';
  const purchasedAt = new Date(Date.now() - 1000).toISOString();
  it('verifies its own proofs and rejects a changed one, another key, and a proof that is not a pack proof', async () => {
    const adapter = new TestPackAdapter('apple', secret);
    const token = signTestPack(secret, { ref: 'r1', product: 'test.pack.a', purchasedAt, binding: 'b' });
    expect(await adapter.verifyPurchase(token)).toMatchObject({ platform: 'apple', purchaseRef: 'r1', productId: 'test.pack.a', state: 'purchased', bindingToken: 'b' });
    expect(await adapter.verifyPurchase(token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a'))).toBeNull();
    expect(await adapter.verifyPurchase(signTestPack('other', { ref: 'r1', product: 'test.pack.a', purchasedAt }))).toBeNull();
    expect(await adapter.verifyPurchase('garbage')).toBeNull();
    // Same key, but a body with no pack kind (for example a top-up proof): refused.
    const body = Buffer.from(JSON.stringify({ ref: 'r1', product: 'p', purchasedAt })).toString('base64url');
    const { createHmac } = await import('node:crypto');
    expect(await adapter.verifyPurchase(`${body}.${createHmac('sha256', secret).update(body).digest('hex')}`)).toBeNull();
  });
  it('answers not_pack for another kind of notification, null for a bad signature', async () => {
    const adapter = new TestPackAdapter('google', secret);
    const refund = signTestPackNotification(secret, { id: 'e1', type: 'PACK_REFUND', time: new Date().toISOString(), ref: 'r1' });
    expect(await adapter.verifyNotification(refund.rawBody, refund.headers)).toMatchObject({ platform: 'google', eventId: 'e1', purchaseRef: 'r1' });
    const topup = signTestPackNotification(secret, { id: 'e2', type: 'TOPUP_REFUND', time: new Date().toISOString(), ref: 'r1' });
    expect(await adapter.verifyNotification(topup.rawBody, topup.headers)).toBe('not_pack');
    expect(await adapter.verifyNotification(refund.rawBody, { 'x-test-signature': 'aa'.repeat(32) })).toBeNull();
    expect(await adapter.verifyNotification(refund.rawBody, {})).toBeNull();
  });
  it('needs a secret', () => {
    expect(() => new TestPackAdapter('apple', '')).toThrow();
  });
});

describe('the AI allowance disclosure', () => {
  it('says plainly that packs and the AI allowance are separate, in both directions', () => {
    expect(AI_ALLOWANCE_NOTICE).toMatch(/separate/);
    expect(AI_ALLOWANCE_NOTICE).toMatch(/gives no AI units/);
    expect(AI_ALLOWANCE_NOTICE).toMatch(/do not unlock paid packs/);
  });
  it('is quoted word for word in the runbook', () => {
    const runbook = readFileSync(new URL('../../docs/runbooks/template-ownership.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(runbook).toContain(AI_ALLOWANCE_NOTICE);
  });
});
