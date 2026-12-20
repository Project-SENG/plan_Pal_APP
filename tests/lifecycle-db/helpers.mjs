import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { EntitlementService } from '../../apps/api/src/modules/entitlements/service.ts';
import { TestStoreAdapter } from '../../apps/api/src/modules/entitlements/test-adapter.ts';
import { PlanMeter } from '../../apps/api/src/modules/usage/plan.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';
export { DAY, HOUR, iso, notification, proof, SECRET, identity, consentGranted, shared } from '../entitlements-db/helpers.mjs';
import { SECRET } from '../entitlements-db/helpers.mjs';

/** All four approved products on both stores: Pro and Pro Plus, monthly and annual. Product ids are TEST ids, not store ids. */
export const PRODUCTS = new Map();
export const PERIODS = new Map();
for (const platform of ['apple', 'google']) {
  for (const [id, tier, period] of [
    ['planpal.pro.monthly', 'pro', 'monthly'], ['planpal.pro.annual', 'pro', 'annual'],
    ['planpal.pro-plus.monthly', 'pro_plus', 'monthly'], ['planpal.pro-plus.annual', 'pro_plus', 'annual'],
  ]) { PRODUCTS.set(`${platform}:${id}`, tier); PERIODS.set(`${platform}:${id}`, period); }
}
/** Small allowances so a test can exhaust one. ASSUMED test values, not the product defaults. */
export const POLICY = { pro: { ai_job: 3, audio_second: 60 }, pro_plus: { ai_job: 6, audio_second: 120 } };

/** One scratch database migrated with every repository migration, two replicas (two pools), each with a service and a meter. */
export async function createEnv() {
  const scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  const replicas = [new PostgresDatabase(scratch.url.href), new PostgresDatabase(scratch.url.href)];
  const admin = new pg.Pool({ connectionString: scratch.url.href, max: 2 });
  const adapters = { apple: new TestStoreAdapter('apple', SECRET), google: new TestStoreAdapter('google', SECRET) };
  const services = replicas.map((database) => new EntitlementService(database, { adapters: Object.values(adapters), products: PRODUCTS, periods: PERIODS }));
  const meters = replicas.map((database) => new PlanMeter(database, POLICY));
  return {
    replicas, services, meters, adapters, url: scratch.url, admin,
    sql: async (text, params) => (await admin.query(text, params)).rows,
    /** One metered provider reservation through replica `index`, exactly as DC-058 does it. */
    take: (index, owner, quantity = 1, feature = 'command') => replicas[index].transaction((client) =>
      meters[index].take(client, { owner, feature, quantity, operationId: randomUUID(), funded: false, spendWallet: false })),
    async reset() {
      await admin.query(`DELETE FROM plan_usage_ledger; DELETE FROM plan_usage; DELETE FROM entitlement_transitions; DELETE FROM entitlement_grants;
        DELETE FROM store_events; DELETE FROM store_subscriptions; DELETE FROM store_account_bindings;`);
      adapters.apple.store.clear(); adapters.google.store.clear();
    },
    async drop() {
      await Promise.all(replicas.map((database) => database.close()));
      await admin.end();
      await dropScratchDatabase(scratch.name);
    },
  };
}
