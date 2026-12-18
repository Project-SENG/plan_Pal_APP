// DC-050 restore and disaster-recovery drill. Synthetic data only, on a disposable PostgreSQL server.
//
//   node scripts/ops/dr-drill.mjs logical --admin-url postgresql://user@127.0.0.1:5432/postgres --out report.json
//   PG_BIN=/path/to/postgres/bin node scripts/ops/dr-drill.mjs pitr --out report.json
//
// logical  backup.sh (pg_dump from one snapshot) -> writes and an erasure after the backup -> loss of the
//          database -> restore into an isolated database -> replay the erasure log -> compare invariants.
// pitr     its own throwaway cluster with WAL archiving: base backup -> writes and an erasure -> a bad change ->
//          server loss -> (1) restore to the last archived WAL, (2) point-in-time restore to just before the
//          bad change, (3) restore of the base backup alone plus erasure replay. Measures actual RPO and RTO.
//
// The script never reads a real database URL from the environment, refuses a non-loopback server unless
// --allow-remote is given, and writes only synthetic rows. Exit code 1 means an invariant failed. A missed
// objective is a recorded result, not a failure of the drill.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { countMigrationFiles, readLogDigests, verifyRestore } from './dr-verify.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TARGETS = Object.freeze({ rpoSeconds: 15 * 60, rtoSeconds: 60 * 60 });
export const FORMAT = 'planpal-dr-drill/1';
// Tables that describe the erasure itself: they legitimately differ after a replay.
const LIFECYCLE_TABLES = new Set(['account_deletion_receipts', 'account_erasure_audit', 'account_erasure_tombstones', 'deletion_verification_tokens', 'schema_migrations']);

const ownerId = index => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const seconds = (from, to) => Math.round(((to - from) / 1000) * 10) / 10;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => process.stderr.write(`[dr-drill] ${message}\n`);

export function parseArguments(argv, env = process.env) {
  const [mode, ...rest] = argv;
  const options = { mode, owners: 6, tasks: 200, out: null, adminUrl: env.DR_ADMIN_URL ?? null, pgBin: env.PG_BIN ?? null, port: 55432, archiveTimeout: 15, tailSeconds: 22, allowRemote: false };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (flag === '--allow-remote') { options.allowRemote = true; continue; }
    const value = rest[++index];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--owners') options.owners = Number(value);
    else if (flag === '--tasks') options.tasks = Number(value);
    else if (flag === '--out') options.out = value;
    else if (flag === '--admin-url') options.adminUrl = value;
    else if (flag === '--pg-bin') options.pgBin = value;
    else if (flag === '--port') options.port = Number(value);
    else if (flag === '--archive-timeout') options.archiveTimeout = Number(value);
    else if (flag === '--tail-seconds') options.tailSeconds = Number(value);
    else throw new Error(`Unknown option ${flag}`);
  }
  if (!['logical', 'pitr'].includes(mode ?? '')) throw new Error('Usage: dr-drill.mjs logical|pitr [options]');
  if (!Number.isInteger(options.owners) || options.owners < 4 || options.owners > 200) throw new Error('--owners must be an integer from 4 to 200');
  if (!Number.isInteger(options.tasks) || options.tasks < 8 || options.tasks > 20000) throw new Error('--tasks must be an integer from 8 to 20000');
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new Error('--port must be 1024-65535');
  if (!Number.isInteger(options.archiveTimeout) || options.archiveTimeout < 5 || options.archiveTimeout > 300) throw new Error('--archive-timeout must be 5-300 seconds');
  if (!Number.isInteger(options.tailSeconds) || options.tailSeconds < 1 || options.tailSeconds > 600) throw new Error('--tail-seconds must be 1-600 seconds');
  return options;
}

function databaseUrl(base, name) {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.href;
}

async function connect(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, application_name: 'planpal-dr-drill' });
  await client.connect();
  await client.query("SET timezone = 'UTC'; SET datestyle = 'ISO, YMD'; SET intervalstyle = 'postgres'; SET extra_float_digits = 1");
  return client;
}

function run(command, args, env = {}) {
  return execFileSync(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function migrate(url) {
  run(process.execPath, [path.join(root, 'scripts/db/migrate.mjs')], { DATABASE_URL: url });
}

/** Synthetic dataset: every owner has a profile (the inbox list is created with it), a goal, tasks and some schedule blocks. */
async function seed(client, owners, tasksPerOwner) {
  for (let index = 1; index <= owners; index++) {
    const owner = ownerId(index);
    await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [owner]);
    await client.query("INSERT INTO profile_goals(owner_id, title) VALUES ($1, 'Synthetic goal')", [owner]);
    await client.query(`WITH l AS (SELECT id FROM task_lists WHERE owner_id = $1 AND is_inbox)
      INSERT INTO tasks(owner_id, list_id, title, duration_minutes) SELECT $1, l.id, 'Task ' || n, 30 FROM l, generate_series(1, $2::int) n`, [owner, tasksPerOwner]);
    await client.query(`INSERT INTO schedule_blocks(owner_id, task_id, start_at, end_at, source)
      SELECT t.owner_id, t.id, timestamptz '2027-01-01 00:00:00+00' + split_part(t.title, ' ', 2)::int * interval '1 hour',
             timestamptz '2027-01-01 00:30:00+00' + split_part(t.title, ' ', 2)::int * interval '1 hour', 'auto'
      FROM tasks t WHERE t.owner_id = $1 AND split_part(t.title, ' ', 2)::int % 4 = 0`, [owner]);
  }
}

/** The same steps as AccountErasure: receipt, tombstone, then every owned row. */
async function erase(client, owner) {
  await client.query('BEGIN');
  const { rows } = await client.query("INSERT INTO account_deletion_receipts(owner_id, state) VALUES ($1, 'processing') RETURNING receipt_id", [owner]);
  const receipt = rows[0].receipt_id;
  await client.query('INSERT INTO account_erasure_tombstones(owner_digest, receipt_id) VALUES (dc040_owner_digest($1), $2)', [owner, receipt]);
  await client.query('DELETE FROM user_profiles WHERE owner_id = $1', [owner]);
  await client.query("UPDATE account_deletion_receipts SET state = 'completed', completed_at = now(), owner_id = NULL, updated_at = now() WHERE receipt_id = $1", [receipt]);
  await client.query('COMMIT');
}

async function ownerTables(client) {
  const { rows } = await client.query(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = 'public' AND c.column_name = 'owner_id' ORDER BY c.table_name COLLATE "C"`);
  return rows.map(row => row.table_name);
}

const quote = name => `"${name.replaceAll('"', '""')}"`;

/** Row count and content hash per owner table, leaving out the listed owners and the erasure bookkeeping. */
async function fingerprint(client, tables, excluded) {
  const result = {};
  for (const table of tables) {
    if (LIFECYCLE_TABLES.has(table)) continue;
    const { rows } = await client.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text COLLATE "C"), '')) AS h
      FROM ${quote(table)} t WHERE owner_id IS NULL OR owner_id <> ALL($1::uuid[])`, [excluded]);
    result[table] = `${rows[0].n}|${rows[0].h}`;
  }
  return result;
}

async function ownedRows(client, tables, owners) {
  let total = 0;
  for (const table of tables) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE owner_id = ANY($1::uuid[])`, [owners]);
    total += rows[0].n;
  }
  return total;
}


/** Invariants for a restored database. `expected` carries what the drill knows to be true. */
async function checkInvariants(client, expected) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });
  const tables = await ownerTables(client);

  const residue = await ownedRows(client, tables, expected.erased);
  add('erased accounts hold no rows in any owner table', residue === 0, `${residue} rows remain for ${expected.erased.length} erased owners`);

  const { rows: tombstones } = await client.query('SELECT count(*)::int AS n FROM account_erasure_tombstones');
  add('every erasure is in the erasure log', tombstones[0].n >= expected.erased.length, `${tombstones[0].n} tombstones`);

  let blocked = false;
  await client.query('BEGIN');
  try {
    await client.query('SAVEPOINT resurrect');
    await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [expected.erased[0]]);
  } catch (error) {
    blocked = error?.code === 'PE410';
  }
  await client.query('ROLLBACK');
  add('an erased account cannot be created again', blocked, blocked ? 'insert refused with PE410' : 'insert was accepted');

  const orphans = await client.query(`SELECT (SELECT count(*) FROM schedule_blocks b LEFT JOIN tasks t ON t.owner_id = b.owner_id AND t.id = b.task_id WHERE t.id IS NULL)::int AS blocks,
    (SELECT count(*) FROM tasks t LEFT JOIN task_lists l ON l.owner_id = t.owner_id AND l.id = t.list_id WHERE l.id IS NULL)::int AS tasks`);
  add('task, list and schedule-block relations are intact', orphans.rows[0].blocks === 0 && orphans.rows[0].tasks === 0, `orphan blocks ${orphans.rows[0].blocks}, orphan tasks ${orphans.rows[0].tasks}`);

  if (expected.logFile) {
    for (const check of await verifyRestore(client, { logDigests: readLogDigests(expected.logFile), migrationFiles: countMigrationFiles() })) {
      add(`operator check (npm run dr:verify): ${check.name}`, check.pass, check.detail);
    }
  }

  if (expected.fingerprint) {
    const actual = await fingerprint(client, tables, expected.erased);
    const differing = Object.keys({ ...expected.fingerprint, ...actual }).filter(table => expected.fingerprint[table] !== actual[table]);
    add(expected.fingerprintLabel, differing.length === 0, differing.length ? `differs: ${differing.join(', ')}` : `${Object.keys(actual).length} tables, rows and content identical`);
  }
  return checks;
}

function runErasureLog(mode, file, url) {
  return run(process.execPath, [path.join(root, 'scripts/db/erasure-log.mjs'), mode, file], { DATABASE_URL: url }).trim();
}

function assertLoopback(url, allowRemote) {
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host) && !allowRemote) {
    throw new Error('Refusing a non-loopback server. The drill creates and drops databases; use a disposable server or pass --allow-remote.');
  }
}

const rowCounts = print => Object.fromEntries(Object.entries(print).map(([table, value]) => [table, Number(value.split('|')[0])]));
const verdict = (value, target) => (value <= target ? 'MET' : 'MISSED');
const scenarioPassed = checks => checks.every(check => check.pass);

async function logicalDrill(options) {
  if (!options.adminUrl) throw new Error('logical needs --admin-url (or DR_ADMIN_URL), a disposable server and never production');
  assertLoopback(options.adminUrl, options.allowRemote);
  const id = `${Date.now().toString(36)}_${process.pid}`;
  const source = `dr_src_${id}`;
  const target = `dr_restore_${id}`;
  const work = mkdtempSync(path.join(tmpdir(), 'planpal-dr-'));
  const admin = await connect(options.adminUrl);
  const report = { format: FORMAT, mode: 'logical', startedAt: new Date().toISOString(), targets: TARGETS };
  let src;
  let dst;
  try {
    const { rows: version } = await admin.query('SHOW server_version');
    report.server = `PostgreSQL ${version[0].server_version}`;
    await admin.query(`CREATE DATABASE ${source} TEMPLATE template0`);
    const sourceUrl = databaseUrl(options.adminUrl, source);
    migrate(sourceUrl);
    src = await connect(sourceUrl);
    await seed(src, options.owners, options.tasks);
    const owners = Array.from({ length: options.owners }, (_, index) => ownerId(index + 1));
    const [erasedBefore, erasedAfter, writer] = owners;
    await erase(src, erasedBefore); // already in the backup: its tombstone must come back with the data
    const tables = await ownerTables(src);
    const atBackup = await fingerprint(src, tables, [erasedBefore, erasedAfter]);
    report.dataset = { owners: options.owners, tasksPerOwner: options.tasks, rows: rowCounts(await fingerprint(src, tables, [])) };

    log('backup');
    const backupDir = path.join(work, 'backup');
    const backupStart = Date.now();
    run('bash', [path.join(root, 'infra/scripts/backup.sh'), backupDir], { DATABASE_URL: sourceUrl });
    const backupEnd = Date.now();

    log('writes after the backup, then an erasure');
    await src.query(`INSERT INTO tasks(owner_id, list_id, title, duration_minutes)
      SELECT l.owner_id, l.id, 'After backup ' || n, 30 FROM task_lists l, generate_series(1, 25) n WHERE l.owner_id = $1`, [writer]);
    await erase(src, erasedAfter);
    const erasureLog = path.join(work, 'erasure-log.json');
    runErasureLog('export', erasureLog, sourceUrl); // the log is kept apart from the backup
    const lostRows = (await src.query("SELECT count(*)::int AS n FROM tasks WHERE title LIKE 'After backup %'")).rows[0].n;
    await src.end();
    src = null;

    const disasterAt = Date.now();
    await admin.query(`DROP DATABASE ${source}`); // the database is gone

    log('restore');
    const restoreStart = Date.now();
    execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: backupDir, stdio: 'ignore' });
    await admin.query(`CREATE DATABASE ${target} TEMPLATE template0`);
    const targetUrl = databaseUrl(options.adminUrl, target);
    run('pg_restore', ['--exit-on-error', '--no-owner', '--no-privileges', '-d', targetUrl, path.join(backupDir, 'db.dump')]);
    const restoredAt = Date.now();
    dst = await connect(targetUrl);
    const restoredTables = await ownerTables(dst);
    const residueBeforeReplay = await ownedRows(dst, restoredTables, [erasedAfter]);
    const replayOutput = runErasureLog('replay', erasureLog, targetUrl);
    const replayedAt = Date.now();
    const secondReplay = runErasureLog('replay', erasureLog, targetUrl);

    const checks = await checkInvariants(dst, { erased: [erasedBefore, erasedAfter], fingerprint: atBackup, fingerprintLabel: 'accounts that were never erased match the backup row for row', logFile: erasureLog });
    checks.push({ name: 'the restored backup still held the account erased after it (the hazard the replay removes)', pass: residueBeforeReplay > 0, detail: `${residueBeforeReplay} rows before replay` });
    checks.push({ name: 'the erasure replay reports one account erased', pass: /"accounts_erased":1\b/.test(replayOutput), detail: replayOutput });
    checks.push({ name: 'a second replay changes nothing', pass: /"accounts_erased":0\b/.test(secondReplay), detail: secondReplay });
    const after = (await dst.query("SELECT count(*)::int AS n FROM tasks WHERE title LIKE 'After backup %'")).rows[0].n;
    checks.push({ name: 'writes made after the backup are the loss window and nothing else is lost', pass: after === 0 && lostRows === 25, detail: `${lostRows} rows written after the backup, ${after} restored` });
    const readyAt = Date.now();

    const rtoSeconds = seconds(restoreStart, readyAt);
    report.events = { backupStartedAt: new Date(backupStart).toISOString(), disasterAt: new Date(disasterAt).toISOString(), restoreStartedAt: new Date(restoreStart).toISOString(), readyAt: new Date(readyAt).toISOString() };
    report.measured = { backupSeconds: seconds(backupStart, backupEnd), ageOfNewestBackupAtDisasterSeconds: seconds(backupStart, disasterAt), writesLostAfterBackup: lostRows,
      restoreSeconds: seconds(restoreStart, restoredAt), erasureReplaySeconds: seconds(restoredAt, replayedAt), rtoSeconds };
    report.scenarios = [{ name: 'logical backup restored into an isolated database, then the erasure log replayed', rtoSeconds, invariants: checks, passed: scenarioPassed(checks) }];
    report.verdict = {
      rpo: 'NOT_DEMONSTRATED',
      rpoNote: 'A logical backup loses everything written since it started. Its RPO is the backup interval, which this drill does not set. Only point-in-time recovery (the pitr drill) can show 15 minutes.',
      rto: verdict(rtoSeconds, TARGETS.rtoSeconds),
    };
    return report;
  } finally {
    await src?.end().catch(() => {});
    await dst?.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${target}`).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${source}`).catch(() => {});
    await admin.end().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
}

async function pitrDrill(options) {
  if (!options.pgBin) throw new Error('pitr needs --pg-bin (or PG_BIN): the folder with initdb, pg_ctl and postgres');
  if (process.getuid?.() === 0) throw new Error('PostgreSQL refuses to run as root. Run the pitr drill as an unprivileged user.');
  const bin = name => (existsSync(path.join(options.pgBin, name)) ? path.join(options.pgBin, name) : name);
  for (const name of ['initdb', 'pg_ctl', 'postgres']) if (!existsSync(path.join(options.pgBin, name))) throw new Error(`${name} not found in --pg-bin`);
  const work = mkdtempSync(path.join(tmpdir(), 'planpal-pitr-'));
  const archive = path.join(work, 'archive');
  const primary = path.join(work, 'primary');
  const base = path.join(work, 'base');
  mkdirSync(archive);
  mkdirSync(path.join(work, 'sock-primary'));
  const port = options.port;
  const urlOf = name => `postgresql://planpal@127.0.0.1:${port}/${name}`;
  const dbName = 'planpal_dr';
  const report = { format: FORMAT, mode: 'pitr', startedAt: new Date().toISOString(), targets: TARGETS, archiveTimeoutSeconds: options.archiveTimeout };
  const running = [];
  const ctl = (dir, ...args) => run(bin('pg_ctl'), ['-D', dir, '-l', path.join(work, `${path.basename(dir)}.log`), '-t', '120', ...args]);
  const start = dir => {
    try {
      ctl(dir, '-w', 'start');
    } catch (error) {
      const logFile = path.join(work, `${path.basename(dir)}.log`);
      const tail = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').slice(-6).join(' | ') : 'no server log';
      throw new Error(`PostgreSQL did not start (${path.basename(dir)}): ${tail}`, { cause: error });
    }
    running.push(dir);
  };
  const stop = dir => { if (running.includes(dir)) { ctl(dir, '-m', 'fast', '-w', 'stop'); running.splice(running.indexOf(dir), 1); } };
  let client;
  try {
    run(bin('initdb'), ['-D', primary, '-U', 'planpal', '-A', 'trust', '-E', 'UTF8']);
    writeFileSync(path.join(primary, 'postgresql.conf'), `\nport = ${port}\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '${work}/sock-primary'\nwal_level = replica\narchive_mode = on\narchive_command = 'test ! -f ${archive}/%f && cp %p ${archive}/%f'\narchive_timeout = ${options.archiveTimeout}\nmax_wal_senders = 4\n`, { flag: 'a' });
    start(primary);
    const admin = await connect(urlOf('postgres'));
    report.server = `PostgreSQL ${(await admin.query('SHOW server_version')).rows[0].server_version}`;
    await admin.query(`CREATE DATABASE ${dbName} TEMPLATE template0`);
    await admin.end();
    migrate(urlOf(dbName));
    client = await connect(urlOf(dbName));
    await seed(client, options.owners, options.tasks);
    const owners = Array.from({ length: options.owners }, (_, index) => ownerId(index + 1));
    const [erasedBefore, erasedAfter, writer, damaged, tailOwner] = owners;
    await erase(client, erasedBefore);
    const tables = await ownerTables(client);
    const excluded = [erasedBefore, erasedAfter];
    const atBase = await fingerprint(client, tables, excluded);
    report.dataset = { owners: options.owners, tasksPerOwner: options.tasks, rows: rowCounts(await fingerprint(client, tables, [])) };

    log('base backup');
    const baseStart = Date.now();
    run(bin('pg_basebackup'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'planpal', '-D', base, '-Fp', '-X', 'stream', '-c', 'fast']);
    const baseSeconds = seconds(baseStart, Date.now());

    log('writes and an erasure after the base backup');
    await client.query(`INSERT INTO tasks(owner_id, list_id, title, duration_minutes)
      SELECT l.owner_id, l.id, 'Batch one ' || n, 30 FROM task_lists l, generate_series(1, 20) n WHERE l.owner_id = $1`, [writer]);
    await erase(client, erasedAfter);
    const erasureLog = path.join(work, 'erasure-log.json');
    runErasureLog('export', erasureLog, urlOf(dbName));
    const atGood = await fingerprint(client, tables, excluded);
    await sleep(1500);
    const goodTime = (await client.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS t`)).rows[0].t;
    await sleep(1500);

    log('the bad change');
    const damageCount = (await client.query('DELETE FROM tasks WHERE owner_id = $1', [damaged])).rowCount;
    const walBefore = (await client.query('SELECT pg_walfile_name(pg_current_wal_lsn()) AS f')).rows[0].f;
    await client.query('SELECT pg_switch_wal()');
    for (let waited = 0; !existsSync(path.join(archive, walBefore)); waited += 250) {
      if (waited > 60000) throw new Error('WAL archiving did not catch up');
      await sleep(250);
    }

    log(`writes during ${options.tailSeconds}s, then the server is lost`);
    const acknowledged = [];
    const tailEnd = Date.now() + options.tailSeconds * 1000;
    for (let seq = 1; Date.now() < tailEnd; seq++) {
      await client.query("INSERT INTO tasks(owner_id, list_id, title, duration_minutes) SELECT owner_id, id, $2, 30 FROM task_lists WHERE owner_id = $1", [tailOwner, `Tail ${seq}`]);
      acknowledged.push({ seq, at: Date.now() });
      await sleep(400);
    }
    const damageAt = Date.now();
    const pid = Number(readFileSync(path.join(primary, 'postmaster.pid'), 'utf8').split('\n')[0]);
    process.kill(pid, 'SIGKILL');
    const disasterAt = Date.now();
    await client.end().catch(() => {});
    client = null;
    running.splice(running.indexOf(primary), 1);
    spawnSync('pkill', ['-9', '-f', primary], { stdio: 'ignore' });
    await sleep(1500);
    rmSync(primary, { recursive: true, force: true });

    const scenarios = [];
    const measured = { baseBackupSeconds: baseSeconds, writesAcknowledgedInTail: acknowledged.length, rowsDeletedByBadChange: damageCount };

    async function restore(name, recovery, verify) {
      log(`restore: ${name}`);
      const dir = path.join(work, `restore-${scenarios.length + 1}`);
      const started = Date.now();
      cpSync(base, dir, { recursive: true });
      // Own socket folder: a killed server leaves its lock file (and, in a container, a zombie) behind.
      mkdirSync(path.join(work, `sock-${path.basename(dir)}`));
      const settings = [`unix_socket_directories = '${path.join(work, `sock-${path.basename(dir)}`)}'`, `restore_command = 'cp ${archive}/%f %p'`, 'archive_mode = off', "recovery_target_action = 'promote'", ...recovery];
      writeFileSync(path.join(dir, 'postgresql.auto.conf'), `${settings.join('\n')}\n`, { flag: 'a' });
      writeFileSync(path.join(dir, 'recovery.signal'), '');
      run('chmod', ['700', dir]);
      start(dir);
      let db;
      for (let waited = 0; ; waited += 250) {
        if (waited > 120000) throw new Error('restored server did not finish recovery');
        try {
          db = await connect(urlOf(dbName));
          if (!(await db.query('SELECT pg_is_in_recovery() AS r')).rows[0].r) break;
          await db.end();
        } catch { /* still starting */ }
        await sleep(250);
      }
      const recoveredAt = Date.now();
      try {
        const extra = await verify(db);
        const readyAt = Date.now();
        const rtoSeconds = seconds(started, readyAt);
        scenarios.push({ name, recoverySeconds: seconds(started, recoveredAt), rtoSeconds, ...extra.summary, invariants: extra.checks, passed: scenarioPassed(extra.checks) });
        return extra;
      } finally {
        await db.end().catch(() => {});
        stop(dir);
      }
    }

    // 1. Server loss: replay everything that was archived. The unarchived tail is the real RPO.
    const latest = await restore('server lost: replay all archived WAL', [], async db => {
      const checks = await checkInvariants(db, { erased: excluded, logFile: erasureLog });
      const recovered = (await db.query("SELECT split_part(title, ' ', 2)::int AS seq FROM tasks WHERE owner_id = $1 AND title LIKE 'Tail %' ORDER BY 1", [tailOwner])).rows.map(row => row.seq);
      const prefix = recovered.every((seq, index) => seq === index + 1);
      checks.push({ name: 'recovered writes are a gap-free prefix of the acknowledged writes', pass: prefix, detail: `${recovered.length} of ${acknowledged.length} tail writes recovered` });
      const batch = (await db.query("SELECT count(*)::int AS n FROM tasks WHERE title LIKE 'Batch one %'")).rows[0].n;
      checks.push({ name: 'writes committed before the last archived WAL are present', pass: batch === 20, detail: `${batch} of 20 batch writes` });
      const lastRecoveredAt = recovered.length ? acknowledged[recovered.length - 1].at : damageAt - options.tailSeconds * 1000;
      const rpoSeconds = seconds(lastRecoveredAt, disasterAt);
      return { checks, summary: { rpoSeconds, writesLost: acknowledged.length - recovered.length, rpoVerdict: verdict(rpoSeconds, TARGETS.rpoSeconds) } };
    });

    // 2. Bad change: restore to the moment before it.
    await restore('bad change: point-in-time restore to just before it', [`recovery_target_time = '${goodTime}'`, 'recovery_target_inclusive = true'], async db => {
      const checks = await checkInvariants(db, { erased: excluded, logFile: erasureLog, fingerprint: atGood, fingerprintLabel: 'all data matches the state just before the bad change' });
      const restoredTasks = (await db.query('SELECT count(*)::int AS n FROM tasks WHERE owner_id = $1', [damaged])).rows[0].n;
      checks.push({ name: 'the rows removed by the bad change are back', pass: restoredTasks === damageCount, detail: `${restoredTasks} of ${damageCount} rows` });
      const tail = (await db.query("SELECT count(*)::int AS n FROM tasks WHERE title LIKE 'Tail %'")).rows[0].n;
      checks.push({ name: 'nothing after the target time is present', pass: tail === 0, detail: `${tail} later rows` });
      return { checks, summary: { targetTime: goodTime } };
    });

    // 3. Old backup only: the erasure that came later must be replayed from the log.
    await restore('old base backup only, then the erasure log replayed', ["recovery_target = 'immediate'"], async db => {
      const dbTables = await ownerTables(db);
      const before = await ownedRows(db, dbTables, [erasedAfter]);
      const first = runErasureLog('replay', erasureLog, urlOf(dbName));
      const second = runErasureLog('replay', erasureLog, urlOf(dbName));
      const checks = await checkInvariants(db, { erased: excluded, logFile: erasureLog, fingerprint: atBase, fingerprintLabel: 'accounts that were never erased match the base backup row for row' });
      checks.push({ name: 'the old backup still held the erased account (the hazard the replay removes)', pass: before > 0, detail: `${before} rows before replay` });
      checks.push({ name: 'the replay erased exactly that account, and a second replay changed nothing', pass: /"accounts_erased":1\b/.test(first) && /"accounts_erased":0\b/.test(second), detail: `${first}; ${second}` });
      return { checks, summary: {} };
    });

    const worstRto = Math.max(...scenarios.map(scenario => scenario.rtoSeconds));
    report.measured = { ...measured, worstRtoSeconds: worstRto, rpoSeconds: latest.summary.rpoSeconds, writesLostWithServer: latest.summary.writesLost };
    report.events = { disasterAt: new Date(disasterAt).toISOString() };
    report.scenarios = scenarios;
    report.verdict = { rpo: latest.summary.rpoVerdict, rto: verdict(worstRto, TARGETS.rtoSeconds) };
    return report;
  } finally {
    await client?.end().catch(() => {});
    for (const dir of [...running]) { try { stop(dir); } catch { spawnSync('pkill', ['-9', '-f', dir], { stdio: 'ignore' }); } }
    rmSync(work, { recursive: true, force: true });
  }
}

export function summarize(report) {
  const lines = [`DR drill (${report.mode}) on ${report.server}`];
  for (const scenario of report.scenarios) {
    lines.push(`${scenario.passed ? 'PASS' : 'FAIL'}  ${scenario.name}  (RTO ${scenario.rtoSeconds}s)`);
    for (const check of scenario.invariants.filter(item => !item.pass)) lines.push(`      failed: ${check.name}: ${check.detail}`);
  }
  lines.push(`RPO ${report.verdict.rpo}${report.measured.rpoSeconds === undefined ? '' : ` (${report.measured.rpoSeconds}s, target ${TARGETS.rpoSeconds}s)`}; RTO ${report.verdict.rto} (${report.measured.worstRtoSeconds ?? report.measured.rtoSeconds}s, target ${TARGETS.rtoSeconds}s)`);
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const report = await (options.mode === 'logical' ? logicalDrill(options) : pitrDrill(options));
    report.finishedAt = new Date().toISOString();
    report.passed = report.scenarios.every(scenario => scenario.passed);
    report.notes = 'Synthetic data on a local throwaway server. Durations show the mechanism, not production scale or cloud behaviour.';
    if (options.out) writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${summarize(report)}\n`);
    process.exitCode = report.passed ? 0 : 1;
  } catch (error) {
    process.stderr.write(`DR drill failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  }
}
