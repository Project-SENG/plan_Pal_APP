/**
 * DC-073 scheduled reconciliation of template-pack purchases. Asks each store for the refunds and revocations it reports for the last 72
 * hours and applies those not seen yet (a lost notification would otherwise leave a refunded pack unlocked), then drops old event records.
 * Run it from a scheduler, for example every 30 minutes:
 *   npm run jobs:template-packs:reconcile
 * It needs a real store adapter; with none configured it reports nothing to do and changes nothing.
 */
import { ConfigurationError } from '../config.js';
import { PostgresDatabase } from '../database.js';
import { configureLogging, logError, logEvent } from '../observability/log.js';
import { assertTestAdapterAllowed, entitlementsEnabled } from '../modules/entitlements/config.js';
import type { PackAdapter } from '../modules/template-packs/adapter.js';
import { readPackProducts } from '../modules/template-packs/config.js';
import { TemplatePackService } from '../modules/template-packs/service.js';
import { TestPackAdapter } from '../modules/template-packs/test-adapter.js';

async function main() {
  configureLogging({ service: 'template-pack-reconcile' });
  if (!entitlementsEnabled(process.env)) { process.stdout.write('Entitlements are off (ENTITLEMENTS_ENABLED). Nothing to do.\n'); return; }
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigurationError(['DATABASE_URL']);
  const database = new PostgresDatabase(url);
  try {
    const adapters: PackAdapter[] = [];
    const testSecret = process.env.STORE_TEST_ADAPTER_SECRET?.trim();
    if (testSecret) {
      assertTestAdapterAllowed(process.env);
      adapters.push(new TestPackAdapter('apple', testSecret), new TestPackAdapter('google', testSecret));
    }
    const service = new TemplatePackService(database, { adapters, products: readPackProducts(process.env) });
    const result = await service.reconcile();
    logEvent('template_pack_reconcile', result);
    process.stdout.write(`Checked ${result.stores} stores: ${result.events} refund reports, ${result.revoked} newly revoked, ${result.unreachable} unreachable.\n`);
  } finally { await database.close(); }
}

void main().catch((error: unknown) => {
  if (error instanceof ConfigurationError) process.stderr.write(`${error.message}\n`);
  else { logError('template_pack_reconcile_failed', error); process.stderr.write('Template pack reconciliation failed.\n'); }
  process.exitCode = 1;
});
