// DC-073 test environment: two API replicas (two pools) on one fully migrated scratch PostgreSQL database, a signed store double per
// platform shared by both replicas, and a catalog made of the shipped packs plus two PAID fixture packs that exist only in these tests.
// Every product id below is a TEST/ASSUMED value. No real Apple or Google product, price or credential is involved.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createApp } from '../../apps/api/src/app.ts';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { TemplatePackService } from '../../apps/api/src/modules/template-packs/service.ts';
import { signTestPack, signTestPackNotification, TestPackAdapter } from '../../apps/api/src/modules/template-packs/test-adapter.ts';
import { buildCatalog, contentHash, DEFAULT_CATALOG_DIR, loadCatalog, readLock } from '../../apps/api/src/modules/templates/catalog.ts';
import { validateManifest } from '../../apps/api/src/modules/templates/manifest.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';

export const SECRET = 'test-only-signing-secret-for-dc073'; // a test double's key; protects nothing
export const NOW = new Date('2026-11-02T06:00:00Z');
export const TODAY = '2026-11-02';
export const WORK = '7c595442-e5e2-4dbe-b9ad-0baf428fa142'; // a shipped FREE pack
export const PACK_A = randomUUID();
export const PACK_B = randomUUID();
/** TEST/ASSUMED product ids. The real ones are the owner's decision (DC-055). */
export const PRODUCTS = new Map([
  ['apple:test.pack.a', PACK_A], ['google:test.pack.a', PACK_A], ['apple:test.pack.b', PACK_B],
]);
export const iso = (ms) => new Date(ms).toISOString();

const shipped = loadCatalog();
const fixture = (id, slug) => validateManifest({ ...shipped.byId.get(WORK).latest, id, slug, title: `Paid fixture ${slug}`, access: 'paid' });
const paidA = fixture(PACK_A, 'paid-fixture-a');
const paidB = fixture(PACK_B, 'paid-fixture-b');
const lock = readLock(DEFAULT_CATALOG_DIR);
export const catalog = buildCatalog([...shipped.packs.flatMap((pack) => pack.versions), paidA, paidB],
  { ...lock, versions: { ...lock.versions, 'paid-fixture-a@1': contentHash(paidA), 'paid-fixture-b@1': contentHash(paidB) } });

const identity = { async verify(ownerId) { return { ownerId, sessionId: 'dc073-session' }; } };
const shared = (database) => ({ transaction: (run) => database.transaction(run), ping: () => database.ping(), poolStats: () => database.poolStats?.(),
  ownsResource: (...a) => database.ownsResource(...a), deletionPending: (...a) => database.deletionPending(...a), async close() {} });

export async function createEnv() {
  const scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  const replicas = [new PostgresDatabase(scratch.url.href), new PostgresDatabase(scratch.url.href)];
  const admin = new pg.Pool({ connectionString: scratch.url.href, max: 4 });
  const adapters = { apple: new TestPackAdapter('apple', SECRET), google: new TestPackAdapter('google', SECRET) };
  const services = replicas.map((database) => new TemplatePackService(database, { adapters: Object.values(adapters), products: PRODUCTS }));
  const apps = replicas.map((database, index) => createApp({ database: shared(database), identity, templates: { catalog, now: () => NOW }, templatePacks: services[index] }));
  const sql = async (text, params) => (await admin.query(text, params)).rows;
  const call = async (owner, method, url, payload, app = apps[0]) => {
    const response = await app.inject({ method, url: '/api/v1' + url, headers: { authorization: 'Bearer ' + owner }, payload });
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  const webhook = async (platform, signed, app = apps[0]) => {
    const response = await app.inject({ method: 'POST', url: `/webhooks/store/${platform}`, headers: { 'content-type': 'application/json', ...signed.headers }, payload: signed.rawBody });
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  return {
    scratch, replicas, admin, adapters, services, apps, sql, call, webhook,
    async reset() {
      await sql('DELETE FROM user_profiles; DELETE FROM template_pack_events; DELETE FROM template_pack_refund_notices; DELETE FROM store_account_bindings;');
      for (const adapter of Object.values(adapters)) { adapter.refunds.length = 0; adapter.finished.length = 0; adapter.down = false; adapter.finishFails = false; }
    },
    /** A new account with its profile and its own store binding token (what the app reads from GET /entitlements). */
    async person() {
      const owner = randomUUID();
      expectOk((await call(owner, 'GET', '/me')).status);
      await sql('UPDATE user_profiles SET timezone = $2 WHERE owner_id = $1', [owner, 'Europe/Istanbul']);
      const entitlements = await call(owner, 'GET', '/entitlements');
      expectOk(entitlements.status);
      return { owner, binding: entitlements.body.account_binding_token };
    },
    async close() {
      await Promise.all(apps.map((app) => app.close()));
      await Promise.all(replicas.map((database) => database.close()));
      await admin.end();
      await dropScratchDatabase(scratch.name);
    },
  };
}
function expectOk(status) { if (status !== 200) throw new Error(`setup call answered ${status}`); }

let counter = 0;
/** A signed pack purchase proof. `binding` is the account's token (null: made for no account). */
export const proof = (binding, overrides = {}) => signTestPack(SECRET, {
  ref: `txn-${++counter}-${randomUUID().slice(0, 8)}`, product: 'test.pack.a', state: 'purchased', purchasedAt: iso(Date.now() - 1000), binding, ...overrides,
});
export const refOf = (token) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).ref;
/** A signed refund notification for a purchase ref. */
export const refundNotice = (ref, overrides = {}) => signTestPackNotification(SECRET, { id: `evt-${++counter}-${randomUUID().slice(0, 8)}`, type: 'PACK_REFUND', time: iso(Date.now()), ref, ...overrides });
export const importBody = (templateId, patch = {}) => ({ template_id: templateId, version: 1, start_date: TODAY, list_id: null, repeat: false, idempotency_key: `k-${randomUUID()}`, ...patch });
export const counts = async (env, owner) => (await env.sql(`SELECT (SELECT count(*)::int FROM tasks WHERE owner_id = $1) AS tasks,
  (SELECT count(*)::int FROM task_lists WHERE owner_id = $1 AND NOT is_inbox) AS lists, (SELECT count(*)::int FROM template_imports WHERE owner_id = $1) AS imports`, [owner]))[0];
