import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresDatabase } from '../../apps/api/src/database.ts';
import { OrganizationService } from '../../apps/api/src/modules/organizations/service.ts';
import { ContractService } from '../../apps/api/src/modules/organizations/contracts.ts';
import { createApp } from '../../apps/api/src/app.ts';
import { createScratchDatabase, dropScratchDatabase, migrate } from '../../scripts/db/dc046-lib.mjs';

export const sessionId = randomUUID();
export const identity = { async verify(ownerId) { return { ownerId, sessionId }; } };
export const shared = (database) => ({ transaction: (run) => database.transaction(run), ping: () => database.ping(), poolStats: () => database.poolStats?.(), ownsResource: (...a) => database.ownsResource(...a), deletionPending: (...a) => database.deletionPending(...a), async close() {} });
export const person = () => randomUUID();
/** SIMULATED finance operator: a made-up account id the test deployment lists in FINANCE_OPERATOR_IDS. Real ids come from the environment. */
export const FINANCE = randomUUID();

/** One scratch database and two independent pools, each with its own service: two API replicas that share only PostgreSQL. */
export async function createEnv() {
  const scratch = await createScratchDatabase('planpal_dc046');
  migrate(scratch.url);
  const replicas = [new PostgresDatabase(scratch.url.href), new PostgresDatabase(scratch.url.href)];
  const admin = new pg.Pool({ connectionString: scratch.url.href, max: 2 });
  const services = replicas.map((database) => new OrganizationService(database));
  const contracts = replicas.map((database) => new ContractService(database, { operators: new Set([FINANCE]) }));
  const apps = replicas.map((database, i) => createApp({ database: shared(database), identity, organizations: services[i], contracts: contracts[i] }));
  return {
    replicas, services, apps, admin,
    sql: async (text, params) => (await admin.query(text, params)).rows,
    async drop() {
      await Promise.all(apps.map((app) => app.close()));
      await Promise.all(replicas.map((database) => database.close()));
      await admin.end();
      await dropScratchDatabase(scratch.name);
    },
  };
}

export const call = async (app, owner, method, url, payload) => {
  const response = await app.inject({ method, url: '/api/v1' + url, headers: { authorization: 'Bearer ' + owner }, payload });
  return { status: response.statusCode, body: response.body ? response.json() : undefined };
};
