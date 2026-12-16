import pg from 'pg';
import { ownsResource, type OwnedResource } from './modules/identity/ownership.js';
import type { Identity } from './modules/identity/auth.js';

const { Pool } = pg;

export function reportBackgroundDatabaseError(error: unknown) {
  // pg emits `error` for idle clients when their connection fails in the
  // background. EventEmitter terminates the process when that event has no
  // listener, so keep this listener installed and never expose connection
  // details that may contain credentials.
  void error;
  process.stderr.write('Database connection failed in the background. Readiness will be checked again.\n');
}

export type DatabaseDependency = Readonly<{
  transaction?<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  ping(): Promise<void>;
  close(): Promise<void>;
  ownsResource?(identity: Identity, kind: OwnedResource, id: string): Promise<boolean>;
  /** DC-040: true once this owner's deletion is confirmed but not yet finished. */
  deletionPending?(ownerId: string): Promise<boolean>;
}>;

export class PostgresDatabase implements DatabaseDependency {
  readonly #pool: pg.Pool;

  constructor(connectionString: string) {
    this.#pool = new Pool({
      connectionString,
      connectionTimeoutMillis: 1000,
      max: 5,
      application_name: 'planpal-api',
    });
    this.#pool.on('error', reportBackgroundDatabaseError);
  }

  async transaction<T>(run: (client: pg.PoolClient) => Promise<T>) {
    const client = await this.#pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); }
      catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async ping() {
    await this.#pool.query('SELECT 1');
  }

  async ownsResource(identity: Identity, kind: OwnedResource, id: string) {
    return ownsResource(this.#pool, identity, kind, id);
  }

  async deletionPending(ownerId: string) {
    const { rows } = await this.#pool.query(
      "SELECT 1 FROM account_deletion_receipts WHERE owner_id=$1 AND state='processing' LIMIT 1", [ownerId]);
    return rows.length > 0;
  }

  async close() {
    await this.#pool.end();
  }
}

export const unavailableDatabase: DatabaseDependency = Object.freeze({
  async ping() {
    throw new Error('Database dependency was not configured.');
  },
  async close() {},
});
