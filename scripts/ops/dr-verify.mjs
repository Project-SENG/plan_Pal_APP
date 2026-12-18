// DC-050 post-restore verification. Run it against a RESTORED database, after the erasure log was replayed
// and before the application is pointed at it:
//
//   DATABASE_URL=<restored database> npm run dr:verify -- --log erasure-log.json [--min-profiles N]
//
// It reads, never writes. It needs only the database: erased accounts are matched by the digests in
// account_erasure_tombstones, so no owner ID or email is needed. The erasure log is MANDATORY on the command line:
// without it an old backup that still holds an account erased later could pass. --min-profiles N fails a database
// with fewer than N profiles (a wrong or empty restore target). Exit code 1 means do not reopen the service.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseClient, reportDatabaseFailure } from '../db/shared.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const quote = name => `"${name.replaceAll('"', '""')}"`;
const DIGEST = /^[a-f0-9]{64}$/;

/** Returns [{ name, pass, detail }]. `logDigests` is the list of owner digests from an erasure log export, or null.
 *  `minProfiles` (optional) is the fewest user profiles a correct restore must hold. */
export async function verifyRestore(client, { logDigests = null, migrationFiles = null, minProfiles = null } = {}) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });

  const hasFunction = (await client.query("SELECT to_regprocedure('dc040_owner_digest(uuid)') IS NOT NULL AS ok")).rows[0].ok;
  const hasTombstones = (await client.query("SELECT to_regclass('account_erasure_tombstones') IS NOT NULL AS ok")).rows[0].ok;
  add('the erasure log schema (DC-040) exists in this database', hasFunction && hasTombstones, hasFunction && hasTombstones ? 'dc040_owner_digest and account_erasure_tombstones found' : 'this backup predates DC-040: run npm run db:migrate, then replay the erasure log, then verify again');
  if (!(hasFunction && hasTombstones)) return checks;

  const { rows: tables } = await client.query(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'owner_id' ORDER BY c.table_name COLLATE "C"`);
  const resurrected = {};
  for (const { table_name: table } of tables) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE owner_id IS NOT NULL
      AND dc040_owner_digest(owner_id) IN (SELECT owner_digest FROM account_erasure_tombstones)`);
    if (rows[0].n > 0) resurrected[table] = rows[0].n;
  }
  add('no erased account has rows in any owner table', Object.keys(resurrected).length === 0, Object.keys(resurrected).length ? `rows found: ${JSON.stringify(resurrected)}; replay the erasure log` : `${tables.length} owner tables checked`);

  const trigger = (await client.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'block_erased_owner' AND NOT tgisinternal")).rows[0].n;
  add('the trigger that refuses an erased account is present', trigger === 1, `${trigger} trigger`);

  const orphans = (await client.query(`SELECT (SELECT count(*) FROM schedule_blocks b LEFT JOIN tasks t ON t.owner_id = b.owner_id AND t.id = b.task_id WHERE t.id IS NULL)::int AS blocks,
    (SELECT count(*) FROM tasks t LEFT JOIN task_lists l ON l.owner_id = t.owner_id AND l.id = t.list_id WHERE l.id IS NULL)::int AS tasks`)).rows[0];
  add('task, list and schedule-block relations are intact', orphans.blocks === 0 && orphans.tasks === 0, `orphan blocks ${orphans.blocks}, orphan tasks ${orphans.tasks}`);

  const migrations = (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
  if (migrationFiles !== null) {
    add('the database has no migration newer than this code', migrations <= migrationFiles, `${migrations} applied, ${migrationFiles} in the repository${migrations < migrationFiles ? ' (older backup: run npm run db:migrate before reopening)' : ''}`);
  }

  if (minProfiles !== null) {
    const profiles = (await client.query('SELECT count(*)::int AS n FROM user_profiles')).rows[0].n;
    add('the database holds at least the expected number of profiles', profiles >= minProfiles, `${profiles} profiles, at least ${minProfiles} expected${profiles < minProfiles ? ': wrong or empty restore target?' : ''}`);
  }

  if (logDigests) {
    const present = new Set((await client.query('SELECT owner_digest FROM account_erasure_tombstones')).rows.map(row => row.owner_digest));
    const missing = logDigests.filter(digest => !present.has(digest)).length;
    add('every entry of the erasure log is in this database', missing === 0, `${logDigests.length} entries, ${missing} missing: replay the log`);
  }
  return checks;
}

export function readLogDigests(file) {
  const log = JSON.parse(readFileSync(file, 'utf8'));
  if (log?.format !== 'planpal-erasure-log/1' || !Array.isArray(log.entries) || log.entries.some(entry => !DIGEST.test(entry?.owner_digest ?? ''))) {
    throw new Error('Unsupported erasure log.');
  }
  return log.entries.map(entry => entry.owner_digest);
}

export const countMigrationFiles = () => readdirSync(path.join(root, 'db/migrations')).filter(name => /^\d{3}_.*\.sql$/.test(name)).length;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let client;
  try {
    const args = process.argv.slice(2);
    const usage = 'Usage: dr-verify.mjs --log <erasure-log.json> [--min-profiles <n>]. The erasure log is required.';
    let logFile = null;
    let minProfiles = null;
    for (let index = 0; index < args.length; index += 2) {
      const value = args[index + 1];
      if (args[index] === '--log' && value && logFile === null) logFile = value;
      else if (args[index] === '--min-profiles' && /^\d{1,9}$/.test(value ?? '') && minProfiles === null) minProfiles = Number(value);
      else throw new Error(usage);
    }
    if (logFile === null) throw new Error(usage);
    const logDigests = readLogDigests(logFile);
    client = createDatabaseClient();
    await client.connect();
    const checks = await verifyRestore(client, { logDigests, migrationFiles: countMigrationFiles(), minProfiles });
    for (const check of checks) process.stdout.write(`${check.pass ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}\n`);
    const failed = checks.filter(check => !check.pass).length;
    process.stdout.write(failed ? `RESTORE NOT VERIFIED: ${failed} check(s) failed. Do not reopen the service.\n` : 'RESTORE VERIFIED: safe to point the service at this database.\n');
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    reportDatabaseFailure('Restore verification', error);
    if (error instanceof Error && /^(Usage|Unsupported)/.test(error.message)) process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    await client?.end().catch(() => {});
  }
}
