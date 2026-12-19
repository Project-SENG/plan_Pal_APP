import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { ids } from '../../packages/contracts/fixtures/examples.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
let databaseUrl;
try {
  databaseUrl = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['postgres:', 'postgresql:'].includes(databaseUrl.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname));
} catch {
  throw new Error('A valid loopback DATABASE_URL is required for DC-002 database checks.');
}
const config = {
  host: databaseUrl.hostname.replace(/^\[|\]$/g, ''),
  port: Number(databaseUrl.port || 5432),
  user: decodeURIComponent(databaseUrl.username),
  password: decodeURIComponent(databaseUrl.password),
  database: decodeURIComponent(databaseUrl.pathname.slice(1)),
};
const name = `plan_pal_dc002_${randomBytes(8).toString('hex')}`;
assert.match(name, /^plan_pal_dc002_[a-f0-9]{16}$/);
const migration = readFileSync(path.join(root, 'db/migrations/002_dc002_contract_baseline.sql'), 'utf8');
const fixture = readFileSync(path.join(root, 'db/fixtures/dc002.sql'), 'utf8');
const report = { task: 'DC-002', kind: 'dc001-runner-integration', startedAt: new Date().toISOString(), migrationSha256: createHash('sha256').update(migration).digest('hex'), fixtureSha256: createHash('sha256').update(fixture).digest('hex'), checks: [], scratchDatabaseRemoved: false, dc001IntegrationVerified: false };
const admin = new pg.Client({ ...config, connectionTimeoutMillis: 5000 });
let client, created = false;
const check = async (label, action) => {
  try { await action(); report.checks.push({ label, status: 'passed' }); console.log(`PASS ${label}`); }
  catch (e) { report.checks.push({ label, status: 'failed', code: e.code ?? 'ASSERTION' }); throw e; }
};
async function reject(label, sql, params, code) {
  await check(label, async () => {
    await client.query('SAVEPOINT dc002_reject');
    try { await assert.rejects(client.query(sql, params), e => e.code === code); }
    finally { await client.query('ROLLBACK TO SAVEPOINT dc002_reject'); }
  });
}
try {
  await admin.connect();
  report.postgresqlVersion = (await admin.query('SHOW server_version')).rows[0].server_version;
  await admin.query(`CREATE DATABASE "${name}"`); created = true;
  client = new pg.Client({ ...config, database: name }); await client.connect();
  await check('migration applies transactionally on an empty database', async () => {
    const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'");
    assert.equal(rows[0].n, 0);
    const scratchUrl = new URL(databaseUrl);
    scratchUrl.pathname = `/${name}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = spawnSync(process.execPath, ['scripts/db/migrate.mjs'], {
        cwd: root, env: { ...process.env, DATABASE_URL: scratchUrl.href },
        encoding: 'utf8', timeout: 30000, windowsHide: true,
      });
      assert.equal(result.status, 0, 'DC-001 migration runner must succeed on first run and replay.');
    }
    const applied = await client.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(applied.rows.map(row => row.version), ['001_dc001_baseline.sql', '002_dc002_contract_baseline.sql', '003_dc011_classification_lifecycle.sql', '004_dc040_account_erasure.sql', '005_dc045_job_queue.sql', '006_dc047_job_trace.sql', '007_dc046_large_data_access.sql', '008_dc048_usage_quotas.sql', '009_dc059_referral_ledger.sql', '010_dc056_entitlements.sql', '011_dc056_entitlement_on_hold.sql', '013_dc069_organizations.sql', '014_dc070_contracts.sql']);
    assert.deepEqual(applied.rows.map(row => row.version), ['001_dc001_baseline.sql', '002_dc002_contract_baseline.sql', '003_dc011_classification_lifecycle.sql', '004_dc040_account_erasure.sql', '005_dc045_job_queue.sql', '006_dc047_job_trace.sql', '007_dc046_large_data_access.sql', '008_dc048_usage_quotas.sql', '009_dc059_referral_ledger.sql', '010_dc056_entitlements.sql', '011_dc056_entitlement_on_hold.sql', '012_dc060_referral_redemption.sql']);
    report.dc001IntegrationVerified = true;
  });
  await check('fixtures load two synthetic owners, four quadrants and unresolved/stale data', async () => {
    await client.query('BEGIN'); await client.query(fixture); await client.query('COMMIT');
    assert.equal((await client.query('SELECT count(*)::int AS n FROM user_profiles')).rows[0].n, 2);
    assert.deepEqual((await client.query('SELECT quadrant FROM classifications WHERE quadrant IS NOT NULL ORDER BY quadrant')).rows.map(r => r.quadrant), ['Q1','Q2','Q3','Q4']);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM classifications WHERE stale')).rows[0].n, 1);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n, 0);
  });
  await client.query('BEGIN');
  await check('Inbox created for both owners and used by title-only inserts', async () => {
    assert.equal((await client.query('SELECT count(*)::int AS n FROM task_lists WHERE is_inbox')).rows[0].n, 2);
    const { rows } = await client.query("INSERT INTO tasks(owner_id,title) VALUES($1,'Title only') RETURNING list_id,duration_minutes", [ids.owner]);
    assert.equal(rows[0].duration_minutes, null);
    assert.equal((await client.query('SELECT is_inbox FROM task_lists WHERE id=$1', [rows[0].list_id])).rows[0].is_inbox, true);
  });
  for (const [label, sql, params, code] of [
    ['whitespace-only title rejected', "INSERT INTO tasks(owner_id,title) VALUES($1,'   ')", [ids.owner], '23514'],
    ['tab-only title rejected', "INSERT INTO tasks(owner_id,title) VALUES($1,E'\\t')", [ids.owner], '23514'],
    ['duration below 15 rejected', "INSERT INTO tasks(owner_id,title,duration_minutes) VALUES($1,'Duration',14)", [ids.owner], '23514'],
    ['duration above 480 rejected', "INSERT INTO tasks(owner_id,title,duration_minutes) VALUES($1,'Duration',481)", [ids.owner], '23514'],
    ['zero version rejected', "INSERT INTO tasks(owner_id,title,version) VALUES($1,'Version',0)", [ids.owner], '23514'],
    ['invalid timezone rejected', "UPDATE user_profiles SET timezone='Not/AZone' WHERE owner_id=$1", [ids.owner], '23514'],
    ['gap beyond 60 rejected', 'UPDATE user_profiles SET planning_gap_minutes=61 WHERE owner_id=$1', [ids.owner], '23514'],
    ['foreign list reference rejected', 'UPDATE tasks SET list_id=$1 WHERE id=$2', ['40000000-0000-4000-8000-000000000002',ids.task], '23503'],
    ['foreign goal reference rejected', 'UPDATE tasks SET goal_id=$1 WHERE id=$2', ['30000000-0000-4000-8000-000000000002',ids.task], '23503'],
    ['Inbox deletion rejected', 'DELETE FROM task_lists WHERE owner_id=$1 AND is_inbox', [ids.owner], '23514'],
    ['Inbox archive rejected', 'UPDATE task_lists SET archived_at=now() WHERE owner_id=$1 AND is_inbox', [ids.owner], '23514'],
    ['quadrant with unknown importance rejected', 'UPDATE classifications SET important=NULL WHERE task_id=$1', [ids.task], '23514'],
    ['incorrect quadrant mapping rejected', "UPDATE classifications SET quadrant='Q4' WHERE task_id=$1", [ids.task], '23514'],
    ['known booleans cannot silently lose quadrant', 'UPDATE classifications SET quadrant=NULL WHERE task_id=$1', [ids.task], '23514'],
    ['classified state requires resolved priority', "UPDATE classifications SET state='classified' WHERE task_id=$1", ['20000000-0000-4000-8000-000000000005'], '23514'],
    ['foreign task scheduling rejected', "INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES($1,$2,'2026-11-03T10:00:00Z','2026-11-03T10:30:00Z','manual')", [ids.other,ids.task2], '23503'],
    ['one block per task enforced', "INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES($1,$2,'2026-11-03T10:00:00Z','2026-11-03T10:30:00Z','manual')", [ids.owner,ids.task], '23505'],
    ['conflicting block fixture rejected', "INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES($1,$2,'2026-11-03T09:15:00Z','2026-11-03T09:45:00Z','manual')", [ids.owner,ids.task2], '23P01'],
    ['overlapping availability rejected', "INSERT INTO availability(owner_id,start_at,end_at) VALUES($1,'2026-11-03T09:15:00Z','2026-11-03T13:00:00Z')", [ids.owner], '23P01'],
    ['empty interval rejected', "INSERT INTO availability(owner_id,start_at,end_at) VALUES($1,'2026-11-03T14:00:00Z','2026-11-03T14:00:00Z')", [ids.owner], '23514'],
  ]) await reject(label, sql, params, code);
  await check('half-open adjacent schedule blocks and availability remain valid', async () => {
    await client.query("INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES($1,$2,'2026-11-03T09:30:00Z','2026-11-03T10:30:00Z','manual')", [ids.owner,ids.task2]);
    await client.query("INSERT INTO availability(owner_id,start_at,end_at) VALUES($1,'2026-11-03T12:00:00Z','2026-11-03T13:00:00Z')", [ids.owner]);
  });
  await check('optimistic-write predicate rejects the stale fixture without modifying the task', async () => {
    const result = await client.query("UPDATE tasks SET title='Stale write',version=version+1 WHERE owner_id=$1 AND id=$2 AND version=$3 RETURNING id", [ids.owner,ids.task,1]);
    assert.equal(result.rowCount, 0);
    assert.equal((await client.query('SELECT version::int FROM tasks WHERE id=$1', [ids.task])).rows[0].version, 2);
    // This proves the schema supports the predicate, not that a future API returns HTTP 409.
  });
  await check('sixth active goal is rejected while five are supported', async () => {
    await client.query('SAVEPOINT active_goals');
    for (let i=0; i<4; i++) await client.query("INSERT INTO profile_goals(owner_id,title) VALUES($1,'Synthetic extra goal')", [ids.owner]);
    await reject('sixth active goal constraint', "INSERT INTO profile_goals(owner_id,title) VALUES($1,'Sixth')", [ids.owner], '23514');
    await client.query('ROLLBACK TO SAVEPOINT active_goals');
  });
  await check('idempotency result can be persisted and read under the owner/key', async () => {
    await client.query('INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES($1,$2,$3,$4)', [ids.owner,'synthetic-apply','a'.repeat(64),JSON.stringify({ proposal_id: ids.plan, blocks: [], schedule_version: 1 })]);
    const { rows } = await client.query('SELECT payload_hash,result,retain_until-created_at AS retention FROM execution_records WHERE owner_id=$1 AND idempotency_key=$2', [ids.owner,'synthetic-apply']);
    assert.equal(rows[0].result.proposal_id, ids.plan); assert.equal(rows[0].payload_hash, 'a'.repeat(64));
  });
  await reject('changed-payload duplicate owner/key cannot create a second record', 'INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES($1,$2,$3,$4)', [ids.owner,'synthetic-apply','b'.repeat(64),'{}'], '23505');
  await reject('replay retention shorter than 24 hours rejected', "INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result,retain_until) VALUES($1,'short',$2,'{}',now()+interval '1 hour')", [ids.owner,'a'.repeat(64)], '23514');
  await check('a different owner has an independent idempotency key namespace', async () => {
    await client.query("INSERT INTO execution_records(owner_id,idempotency_key,payload_hash,result) VALUES($1,'synthetic-apply',$2,'{}')", [ids.other,'b'.repeat(64)]);
  });
  await check('task delete cascades the scheduled block atomically', async () => {
    await client.query('SAVEPOINT task_delete');
    await client.query('DELETE FROM tasks WHERE id=$1', [ids.task]);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM schedule_blocks WHERE task_id=$1', [ids.task])).rows[0].n, 0);
    await client.query('ROLLBACK TO SAVEPOINT task_delete');
  });
  await check('nonempty list requires reassignment before deletion', async () => {
    await client.query('SAVEPOINT list_delete');
    await client.query('UPDATE tasks SET list_id=$1 WHERE id=$2', [ids.list,ids.task]);
    await reject('nonempty list is protected by its owned task FK', 'DELETE FROM task_lists WHERE id=$1', [ids.list], '23503');
    await client.query('UPDATE tasks SET list_id=(SELECT id FROM task_lists WHERE owner_id=$1 AND is_inbox) WHERE list_id=$2', [ids.owner,ids.list]);
    await client.query('DELETE FROM task_lists WHERE id=$1', [ids.list]);
    assert.equal((await client.query('SELECT title FROM tasks WHERE id=$1', [ids.task])).rows[0].title, 'Submit assignment');
    await client.query('ROLLBACK TO SAVEPOINT list_delete');
  });
  await reject('successful job must contain a result', "INSERT INTO jobs(owner_id,kind,state,source_version,context_version,max_attempts) VALUES($1,'classification','succeeded',1,1,3)", [ids.owner], '23514');
  await reject('retry count cannot exceed configured max attempts', "INSERT INTO jobs(owner_id,kind,state,source_version,context_version,attempt,max_attempts) VALUES($1,'classification','queued',1,1,4,3)", [ids.owner], '23514');
  await check('profile deletion can erase owned rows without preserving an orphan Inbox', async () => {
    await client.query('SAVEPOINT owner_delete');
    await client.query('DELETE FROM user_profiles WHERE owner_id=$1', [ids.owner]);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM task_lists WHERE owner_id=$1', [ids.owner])).rows[0].n, 0);
    await client.query('ROLLBACK TO SAVEPOINT owner_delete');
  });
  await client.query('ROLLBACK');
  await check('overlap exclusion holds across two concurrent database transactions', async () => {
    const a = new pg.Client({ ...config, database: name }); const b = new pg.Client({ ...config, database: name });
    await a.connect(); await b.connect();
    try {
      await a.query('BEGIN'); await b.query('BEGIN');
      await b.query("SET LOCAL lock_timeout='5s'");
      const insert = "INSERT INTO schedule_blocks(owner_id,task_id,start_at,end_at,source) VALUES($1,$2,'2026-11-03T10:00:00Z','2026-11-03T10:30:00Z','manual')";
      await a.query(insert,[ids.owner,ids.task2]);
      // Attach rejection handling immediately while the second transaction waits.
      const waiting = b.query(insert,[ids.owner,'20000000-0000-4000-8000-000000000006']).then(() => ({ ok: true }), e => ({ ok: false, code: e.code }));
      await a.query('COMMIT');
      assert.deepEqual(await waiting, { ok: false, code: '23P01' });
      await b.query('ROLLBACK');
    } finally { await a.end(); await b.end(); }
  });
  await check('concurrent context writers cannot admit a sixth active goal', async () => {
    for (let i=0; i<3; i++) await client.query("INSERT INTO profile_goals(owner_id,title) VALUES($1,'Synthetic capacity goal')", [ids.owner]);
    const a = new pg.Client({ ...config, database: name }); const b = new pg.Client({ ...config, database: name });
    await a.connect(); await b.connect();
    try {
      await a.query('BEGIN'); await b.query('BEGIN'); await b.query("SET LOCAL lock_timeout='5s'");
      const insert = "INSERT INTO profile_goals(owner_id,title) VALUES($1,'Fifth competing goal')";
      await a.query(insert,[ids.owner]);
      const waiting = b.query(insert,[ids.owner]).then(() => ({ ok: true }), e => ({ ok: false, code: e.code }));
      await a.query('COMMIT');
      assert.deepEqual(await waiting, { ok: false, code: '23514' });
      await b.query('ROLLBACK');
      assert.equal((await client.query('SELECT count(*)::int AS n FROM profile_goals WHERE owner_id=$1 AND active', [ids.owner])).rows[0].n, 5);
    } finally { await a.end(); await b.end(); }
  });
} finally {
  if (client) await client.end();
  if (created) { await admin.query(`DROP DATABASE "${name}"`); report.scratchDatabaseRemoved = true; }
  await admin.end();
  report.finishedAt = new Date().toISOString();
  mkdirSync(path.join(root, 'docs/evidence/dc002'), { recursive: true });
  writeFileSync(path.join(root, 'docs/evidence/dc002/database.json'), JSON.stringify(report, null, 2) + '\n');
}
console.log(`DC-002 database: ${report.checks.length} checks passed; scratch database removed.`);
