/**
 * DC-056 scheduled reconciliation. Re-reads the store's truth for subscriptions nothing has touched for a while
 * and drops unclaimed notifications older than 30 days. Run it from a scheduler (for example every 15 minutes):
 *   npm run jobs:entitlements:reconcile
 * It needs a real store adapter; with none configured it reports `unreachable` and changes nothing.
 */
import { ConfigurationError } from '../config.js';
import { PostgresDatabase } from '../database.js';
import { configureLogging, logError, logEvent } from '../observability/log.js';
import { assertTestAdapterAllowed, entitlementsEnabled, readProductMap, readProductPeriods } from '../modules/entitlements/config.js';
import { EntitlementService } from '../modules/entitlements/service.js';
import { TestStoreAdapter } from '../modules/entitlements/test-adapter.js';
import type { StoreAdapter } from '../modules/entitlements/adapter.js';

async function main() {
  configureLogging({ service: 'entitlement-reconcile' });
  if (!entitlementsEnabled(process.env)) { process.stdout.write('Entitlements are off (ENTITLEMENTS_ENABLED). Nothing to do.\n'); return; }
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigurationError(['DATABASE_URL']);
  const database = new PostgresDatabase(url);
  try {
    const adapters: StoreAdapter[] = [];
    const testSecret = process.env.STORE_TEST_ADAPTER_SECRET?.trim();
    if (testSecret) {
      assertTestAdapterAllowed(process.env);
      adapters.push(new TestStoreAdapter('apple', testSecret), new TestStoreAdapter('google', testSecret));
    }
    const service = new EntitlementService(database, { adapters, products: readProductMap(process.env), periods: readProductPeriods(process.env) });
    const result = await service.reconcile();
    const purged = await service.purgeUnboundEvents();
    logEvent('entitlement_reconcile', { ...result, purged_unbound_events: purged });
    process.stdout.write(`Reconciled ${result.checked} subscriptions: ${result.changed} changed, ${result.unreachable} unreachable.\n`);
  } finally { await database.close(); }
}

void main().catch((error: unknown) => {
  if (error instanceof ConfigurationError) process.stderr.write(`${error.message}\n`);
  else { logError('entitlement_reconcile_failed', error); process.stderr.write('Entitlement reconciliation failed.\n'); }
  process.exitCode = 1;
});
