/**
 * DC-066 scheduled grant worker. Grants the current monthly anniversary window to every paid subscription that has
 * access and no grant row for it yet (see modules/entitlements/grants.ts). Idempotent: run it hourly or daily, on one
 * worker or several, and each window is still created exactly once. Metering also grants lazily at first use, so a late
 * run never blocks a paying user; this job keeps the audit table and the usage screen complete.
 *   npm run jobs:entitlements:grants
 */
import { ConfigurationError } from '../config.js';
import { PostgresDatabase } from '../database.js';
import { configureLogging, logError, logEvent } from '../observability/log.js';
import { entitlementsEnabled } from '../modules/entitlements/config.js';
import { issueDueGrants } from '../modules/entitlements/grants.js';

async function main() {
  configureLogging({ service: 'entitlement-grants' });
  if (!entitlementsEnabled(process.env)) { process.stdout.write('Entitlements are off (ENTITLEMENTS_ENABLED). Nothing to do.\n'); return; }
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigurationError(['DATABASE_URL']);
  const database = new PostgresDatabase(url);
  try {
    let total = 0;
    for (;;) { // batches, until a batch creates nothing
      const created = await issueDueGrants(database, { limit: 500 });
      total += created;
      if (created === 0) break;
    }
    logEvent('entitlement_grants', { created: total });
    process.stdout.write(`Granted ${total} monthly windows.\n`);
  } finally { await database.close(); }
}

void main().catch((error: unknown) => {
  if (error instanceof ConfigurationError) process.stderr.write(`${error.message}\n`);
  else { logError('entitlement_grants_failed', error); process.stderr.write('Entitlement grants failed.\n'); }
  process.exitCode = 1;
});
