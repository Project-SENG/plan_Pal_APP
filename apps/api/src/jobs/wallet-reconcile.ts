/**
 * DC-067 scheduled reconciliation of top-up purchases. Asks each store for the refunds and voids it reports for the last 72 hours and applies
 * those not seen yet (a lost notification would otherwise leave refunded units spendable), then drops old event records. Run it from a scheduler,
 * for example every 30 minutes:
 *   npm run jobs:wallet:reconcile
 * It needs a real store adapter; with none configured it reports nothing to do and changes nothing.
 */
import { ConfigurationError } from '../config.js';
import { PostgresDatabase } from '../database.js';
import { configureLogging, logError, logEvent } from '../observability/log.js';
import { assertTestAdapterAllowed, entitlementsEnabled } from '../modules/entitlements/config.js';
import { PlanMeter } from '../modules/usage/plan.js';
import type { TopUpAdapter } from '../modules/wallet/adapter.js';
import { readTopUpCatalog } from '../modules/wallet/config.js';
import { TopUpService } from '../modules/wallet/service.js';
import { TestTopUpAdapter } from '../modules/wallet/test-adapter.js';

async function main() {
  configureLogging({ service: 'wallet-reconcile' });
  if (!entitlementsEnabled(process.env)) { process.stdout.write('Entitlements are off (ENTITLEMENTS_ENABLED). Nothing to do.\n'); return; }
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigurationError(['DATABASE_URL']);
  const database = new PostgresDatabase(url);
  try {
    const adapters: TopUpAdapter[] = [];
    const testSecret = process.env.STORE_TEST_ADAPTER_SECRET?.trim();
    if (testSecret) {
      assertTestAdapterAllowed(process.env);
      adapters.push(new TestTopUpAdapter('apple', testSecret), new TestTopUpAdapter('google', testSecret));
    }
    const service = new TopUpService(database, new PlanMeter(database), { adapters, catalog: readTopUpCatalog(process.env) });
    const result = await service.reconcile();
    logEvent('wallet_reconcile', result);
    process.stdout.write(`Checked ${result.stores} stores: ${result.events} refund reports, ${result.refunded} newly refunded, ${result.unreachable} unreachable.\n`);
  } finally { await database.close(); }
}

void main().catch((error: unknown) => {
  if (error instanceof ConfigurationError) process.stderr.write(`${error.message}\n`);
  else { logError('wallet_reconcile_failed', error); process.stderr.write('Wallet reconciliation failed.\n'); }
  process.exitCode = 1;
});
