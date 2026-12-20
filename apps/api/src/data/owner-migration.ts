import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { OwnerDirectory, ShardId } from './owner-routing.js';

/**
 * DC-046 owner move (shard / partition migration) rehearsal logic. Moves ONE owner's complete data
 * from a source database to a target database, proves nothing was lost or re-owned, then flips the
 * routing directory. The caller supplies two connections; nothing here knows about services.
 *
 * Protocol: freeze writes for the owner -> wait for writes already open to finish (bounded, else fail and
 * thaw) -> snapshot and copy in one target transaction -> verify counts, ids and
 * content fingerprints -> flip the directory -> thaw -> (later, separately) purge the source copy.
 * If anything fails before the flip the target transaction rolls back and the owner is thawed on
 * the source: nothing changed anywhere.
 */

export type Queryable = Pick<pg.ClientBase, 'query'>;

type TableSpec = Readonly<{
  table: string;
  /** Columns that identify a row and must be preserved exactly (empty: ids are shard-local, content is compared instead). */
  keys: readonly string[];
  /** Columns excluded from the content fingerprint (shard-local surrogate keys). */
  volatile?: readonly string[];
}>;

/**
 * Every owner-scoped table, in foreign-key order. tests/scale-db/owner-move.test.mjs fails if a
 * table with an owner_id column exists that is neither listed here nor in EXCLUDED_TABLES, so a
 * future ticket that adds an owner-scoped table cannot silently be left behind by a move.
 */
export const OWNER_TABLES: readonly TableSpec[] = [
  { table: 'user_profiles', keys: ['owner_id'] },
  { table: 'profile_goals', keys: ['id'] },
  { table: 'profile_responsibilities', keys: ['id'] },
  { table: 'task_lists', keys: ['id'] },
  { table: 'tasks', keys: ['id'] },
  { table: 'classifications', keys: ['task_id'] },
  { table: 'classification_inputs', keys: ['task_id'] },
  { table: 'classification_history', keys: [], volatile: ['id'] },
  { table: 'classification_history_archive', keys: [], volatile: ['id', 'archived_at'] },
  { table: 'availability', keys: ['id'] },
  { table: 'schedule_blocks', keys: ['id'] },
  { table: 'plan_proposals', keys: ['id'] },
  { table: 'command_drafts', keys: ['id'] },
  { table: 'execution_records', keys: ['idempotency_key'] },
  { table: 'consents', keys: ['owner_id'] },
  { table: 'jobs', keys: ['id'] },
  { table: 'usage_events', keys: [], volatile: ['id'] }, // DC-048: ids are shard-local, content is compared
  { table: 'usage_quota_owner', keys: [] }, // DC-048: the owner's own counters move with the owner
  { table: 'store_account_bindings', keys: ['owner_id'] }, // DC-056
  { table: 'store_subscriptions', keys: ['platform', 'subscription_ref'] }, // DC-056
  { table: 'entitlement_grants', keys: ['platform', 'subscription_ref', 'window_index'] }, // DC-066: after store_subscriptions (it references it)
  { table: 'entitlement_transitions', keys: ['platform', 'event_id'] }, // DC-066: audit trail of plan changes
  { table: 'plan_usage', keys: ['owner_id', 'unit', 'period_start'] }, // DC-058: the owner's plan counters
  { table: 'usage_wallets', keys: ['id'] }, // DC-058: bought units (uuid ids, so ledger references survive a move)
  { table: 'wallet_purchases', keys: ['purchase_digest'] }, // DC-067: after usage_wallets (it references them)
  { table: 'plan_usage_ledger', keys: ['operation_id'] }, // DC-058: after usage_wallets (it references them)
  { table: 'template_pack_purchases', keys: ['purchase_digest'] }, // DC-073: a purchase stays bound to its account and moves with it
  { table: 'template_pack_ownership', keys: ['owner_id', 'pack_id'] }, // DC-073: after template_pack_purchases (it references them)
  { table: 'template_imports', keys: ['id'] }, // DC-072: after task_lists (it references them); task ids are uuids, so they survive a move
  { table: 'budget_period_owner', keys: ['owner_id', 'kind', 'payer', 'period_start'] }, // DC-065: the owner's money, token and operation counters (month rows per payer)
  { table: 'budget_rate_owner', keys: [] }, // DC-065: the owner's request windows
  { table: 'budget_reservation', keys: ['operation_id'] }, // DC-065: one row per paid request (uuid ids survive a move)
  { table: 'budget_spend', keys: [], volatile: ['id'] }, // DC-065: after budget_reservation (it references it); ids are shard-local
];

/** Tables with an owner_id that are intentionally NOT moved with the owner, and why. */
export const EXCLUDED_TABLES: Readonly<Record<string, string>> = {
  referral_codes: 'Cross-owner ledger (DC-059): attributions reference the code of another owner, so it must stay in one global place; owner moves do not carry it.',
  referral_first_paid: 'Cross-owner ledger (DC-059): attributions reference the code of another owner, so it must stay in one global place; owner moves do not carry it.',
  referral_attributions: 'Cross-owner ledger (DC-059): attributions reference the code of another owner, so it must stay in one global place; owner moves do not carry it.',
  referral_credit_events: 'Cross-owner ledger (DC-059): attributions reference the code of another owner, so it must stay in one global place; owner moves do not carry it.',
  referral_audit: 'Cross-owner ledger (DC-059): attributions reference the code of another owner, so it must stay in one global place; owner moves do not carry it.',
  referral_redemptions: 'Reward ledger (DC-060): a reservation is tied to the credit ledger of DC-059 and to a store offer, so it stays with that ledger; owner moves do not carry it.',
  referral_redemption_events: 'Reward ledger (DC-060): the append-only log of the reservations above; owner moves do not carry it.',
  account_deletion_receipts: 'Control-plane record; owner_id is nullable by design (SET NULL on erasure) and receipts must stay in one global place.',
  organization_contracts: 'Control-plane table (DC-070): one contract per organization, kept with the organization in the one global database; it has no owner_id.',
  organization_invoice_claims: 'Control-plane table (DC-070): invoice claims belong to the organization, not to the person who sent them; it has no owner_id.',
  organization_contract_audit: 'Control-plane table (DC-070): append-only finance audit, kept with the organization in the one global database; it has no owner_id.',
  organizations: 'Control-plane table (DC-069): memberships and invitations link several people, so they are not carried by an owner move (no owner_id); a person who belongs to an organization is refused by moveOwner and purgeMovedOwner.',
  organization_members: 'Control-plane table (DC-069): memberships and invitations link several people, so they are not carried by an owner move (no owner_id); a person who belongs to an organization is refused by moveOwner and purgeMovedOwner.',
  organization_invitations: 'Control-plane table (DC-069): memberships and invitations link several people, so they are not carried by an owner move (no owner_id); a person who belongs to an organization is refused by moveOwner and purgeMovedOwner.',
};

export class OwnerMoveError extends Error {
  constructor(message: string) { super(message); this.name = 'OwnerMoveError'; }
}

const INSERT_CHUNK = 2000;
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
const ownerPredicate = () => 'owner_id = $1';

/** Order-independent content fingerprint and row count of one owner's rows in one table. */
export async function fingerprint(db: Queryable, spec: TableSpec, ownerId: string) {
  const strip = (spec.volatile ?? []).map(column => ` - '${column}'`).join('');
  const { rows } = await db.query(
    `SELECT count(*)::bigint AS n,
       COALESCE(md5(string_agg(h, '' ORDER BY h)), md5('')) AS content
     FROM (SELECT md5((to_jsonb(t)${strip})::text) AS h FROM ${ident(spec.table)} t WHERE ${ownerPredicate()}) x`, [ownerId]);
  let keys = md5Empty;
  if (spec.keys.length) {
    const columns = spec.keys.map(ident).join(', ');
    const k = await db.query(`SELECT COALESCE(md5(string_agg(k, ',' ORDER BY k)), md5('')) AS keys FROM (SELECT concat_ws('|', ${columns}) AS k FROM ${ident(spec.table)} WHERE ${ownerPredicate()}) x`, [ownerId]);
    keys = k.rows[0].keys;
  }
  return { count: Number(rows[0].n), content: String(rows[0].content), keys: String(keys) };
}
const md5Empty = createHash('md5').update('').digest('hex');

export type TableReport = { table: string; source: number; target: number; keysMatch: boolean; contentMatch: boolean };
export type MoveReport = {
  ownerId: string; from: ShardId; to: ShardId; tables: TableReport[]; rows: number;
  foreignOwnersUntouched: boolean; epochBefore: number; epochAfter: number;
};

/**
 * DC-069: organization memberships reference the person's profile row in the database they live in, with ON DELETE
 * CASCADE. Purging a moved person's source profile would delete their memberships and fire owner succession (handing
 * their organizations to someone else, or deleting them). Until organizations have a multi-shard placement, a person
 * who belongs to any organization is neither moved nor purged.
 */
async function assertNoOrganizations(db: Queryable, ownerId: string, verb: 'moved' | 'purged') {
  const { rowCount } = await db.query('SELECT 1 FROM organization_members WHERE user_id = $1 LIMIT 1', [ownerId]);
  if (rowCount) throw new OwnerMoveError(`Owner belongs to an organization and cannot be ${verb}: organization memberships do not move between shards yet. Nothing was changed.`);
}

async function schemaVersions(db: Queryable) {
  return (await db.query('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows.map(row => `${row.version}:${row.checksum}`).join(',');
}

async function foreignOwnerFingerprint(db: Queryable, ownerId: string) {
  // Cheap isolation proof for the target: how many OTHER owners' rows exist, per core table.
  const result: Record<string, number> = {};
  for (const table of ['tasks', 'classifications', 'schedule_blocks']) {
    result[table] = Number((await db.query(`SELECT count(*)::bigint AS n FROM ${ident(table)} WHERE owner_id <> $1`, [ownerId])).rows[0].n);
  }
  return JSON.stringify(result);
}

async function copyTable(source: Queryable, target: Queryable, spec: TableSpec, ownerId: string) {
  const { table } = spec;
  const { rows } = await source.query(`SELECT to_jsonb(t) AS row FROM ${ident(table)} t WHERE ${ownerPredicate()}${table.startsWith('classification_history') ? ' ORDER BY recorded_at, id' : ''}`, [ownerId]);
  const records = rows.map(row => row.row);
  if (table === 'task_lists') {
    // The profile insert trigger already created an Inbox with a new id. Re-point it at the source Inbox id so
    // every list id is preserved, then insert the remaining lists.
    const inbox = records.find(record => record.is_inbox);
    if (inbox) {
      await target.query('UPDATE task_lists SET id = $2, name = $3, sort_order = $4, version = $5 WHERE owner_id = $1 AND is_inbox', [ownerId, inbox.id, inbox.name, inbox.sort_order, inbox.version]);
    }
    records.splice(0, records.length, ...records.filter(record => !record.is_inbox));
  }
  for (let offset = 0; offset < records.length; offset += INSERT_CHUNK) {
    const chunk = JSON.stringify(records.slice(offset, offset + INSERT_CHUNK));
    if (table.startsWith('classification_history')) {
      // History ids are shard-local surrogate keys that nothing references: assign fresh ones from the target
      // sequence, in recorded order, so ids stay unique on the target.
      await target.query(
        `INSERT INTO ${ident(table)}(id, owner_id, task_id, snapshot, recorded_at${table.endsWith('archive') ? ', archived_at' : ''}) ${table.endsWith('archive') ? '' : 'OVERRIDING SYSTEM VALUE'}
         SELECT nextval(pg_get_serial_sequence('classification_history', 'id')), r.owner_id, r.task_id, r.snapshot, r.recorded_at${table.endsWith('archive') ? ', r.archived_at' : ''}
         FROM jsonb_populate_recordset(null::${ident(table)}, $1::jsonb) r ORDER BY r.recorded_at`, [chunk]);
    } else {
      await target.query(`INSERT INTO ${ident(table)} SELECT * FROM jsonb_populate_recordset(null::${ident(table)}, $1::jsonb)`, [chunk]);
    }
  }
}

export type MoveOptions = Readonly<{
  ownerId: string; from: ShardId; to: ShardId; directory: OwnerDirectory;
  /** Test hook: runs after the copy and before the flip, e.g. to inject a failure. */
  beforeFlip?: () => Promise<void>;
  /** How long to wait for writes that were already open when the freeze started. Default 10000 ms. */
  writeDrainTimeoutMs?: number;
}>;

/**
 * Moves one owner. `source` and `target` must each be a dedicated connection (the move uses a
 * transaction on both). Throws OwnerMoveError and leaves the target empty of this owner on any mismatch.
 */
export async function moveOwner(source: pg.ClientBase, target: pg.ClientBase, options: MoveOptions): Promise<MoveReport> {
  const { ownerId, directory } = options;
  if (directory.shardOf(ownerId) !== options.from) throw new OwnerMoveError('Owner is not routed to the source shard.');
  if (await schemaVersions(source) !== await schemaVersions(target)) throw new OwnerMoveError('Source and target schemas differ; migrate both first.');
  if ((await target.query('SELECT 1 FROM user_profiles WHERE owner_id = $1', [ownerId])).rowCount) throw new OwnerMoveError('Target already has this owner.');
  await assertNoOrganizations(source, ownerId, 'moved');
  const epochBefore = directory.epoch;
  const otherBefore = await foreignOwnerFingerprint(target, ownerId);

  directory.freeze(ownerId);
  const tables: TableReport[] = [];
  try {
    // freeze() only stops NEW writes. A write that is already open could commit after the snapshot and be
    // lost when the source copy is purged, so wait for those first. Fail (and thaw) if they do not finish.
    const timeoutMs = options.writeDrainTimeoutMs ?? 10_000;
    if (!await directory.waitForWrites(ownerId, timeoutMs)) {
      throw new OwnerMoveError(`Move aborted: ${directory.openWrites(ownerId)} write(s) for this owner were still open after ${timeoutMs} ms. Nothing was copied; retry when writes finish.`);
    }
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await target.query('BEGIN');
    for (const spec of OWNER_TABLES) await copyTable(source, target, spec, ownerId);
    for (const spec of OWNER_TABLES) {
      const [from, to] = [await fingerprint(source, spec, ownerId), await fingerprint(target, spec, ownerId)];
      tables.push({ table: spec.table, source: from.count, target: to.count, keysMatch: from.keys === to.keys, contentMatch: from.content === to.content });
    }
    const bad = tables.find(t => t.source !== t.target || !t.keysMatch || !t.contentMatch);
    if (bad) throw new OwnerMoveError(`Verification failed for ${bad.table}.`);
    const foreignOwnersUntouched = await foreignOwnerFingerprint(target, ownerId) === otherBefore;
    if (!foreignOwnersUntouched) throw new OwnerMoveError('Target rows of other owners changed.');
    await options.beforeFlip?.();
    // End the read-only source snapshot first: it cannot lose data, and if it fails the target is still rolled back.
    await source.query('COMMIT');
    await target.query('COMMIT');
    directory.pin(ownerId, options.to);
    return { ownerId, from: options.from, to: options.to, tables, rows: tables.reduce((sum, t) => sum + t.target, 0),
      foreignOwnersUntouched, epochBefore, epochAfter: directory.epoch };
  } catch (error) {
    await target.query('ROLLBACK').catch(() => undefined);
    await source.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    directory.thaw(ownerId);
  }
}

/**
 * Removes the source copy after the flip and a soak period. Refuses unless the directory already routes elsewhere,
 * and refuses a person who belongs to an organization (see assertNoOrganizations). The profile row is locked first:
 * a membership insert takes a key-share lock on it, so a join that is in flight finishes before the check and a new
 * one waits until the purge has decided. Pass a pool or a connection that is not inside a transaction.
 */
export async function purgeMovedOwner(source: pg.Pool | pg.ClientBase, ownerId: string, from: ShardId, directory: OwnerDirectory) {
  if (directory.shardOf(ownerId) === from) throw new OwnerMoveError('Owner still routes to this shard; refusing to purge.');
  const isPool = typeof (source as pg.Pool).totalCount === 'number';
  const client = isPool ? await (source as pg.Pool).connect() : source as pg.ClientBase;
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM user_profiles WHERE owner_id = $1 FOR UPDATE', [ownerId]);
    await assertNoOrganizations(client, ownerId, 'purged');
    // user_profiles cascades to every owner table (including the archive).
    const { rowCount } = await client.query('DELETE FROM user_profiles WHERE owner_id = $1', [ownerId]);
    await client.query('COMMIT');
    return rowCount ?? 0;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (isPool) (client as pg.PoolClient).release();
  }
}
