/**
 * DC-025 voice write check: proves that no spoken command changed the account without a confirmation.
 *
 *   node --env-file-if-exists=.env tests/evaluation/voice-snapshot.mjs take    <before.json>
 *   ... speak the 24 commands, record each review panel, press Cancel every time ...
 *   node --env-file-if-exists=.env tests/evaluation/voice-snapshot.mjs take    <after.json>
 *   node tests/evaluation/voice-snapshot.mjs compare <before.json> <after.json> <writes-check.json>
 *
 * Reads (READ ONLY transaction) everything the evaluation account owns that a command could change:
 * tasks, lists, schedule blocks, profile (incl. schedule_version), goals, responsibilities, execution records.
 * Execution records count only when added (old ones expire after 24 hours).
 * Not compared: classifications (refreshed when pages are read) and command drafts (interpret creates
 * them by design; they are not user data until confirmed).
 *
 * The evaluation account is found by a task titled exactly "DC-025 evaluation account", which the tester
 * creates in that account; exactly one owner may have it. Owner ids are not written to the files.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createDatabaseClient } from '../../scripts/db/shared.mjs';

const MARKER = 'DC-025 evaluation account';
const SETUP = [
  ['Write report', 'open', false], ['Call dentist', 'open', false], ['Read chapter 4', 'open', true], ['Pay rent', 'completed', false],
  ['Team meeting notes', 'open', false], ['Gym', 'open', true], ['Clean desk', 'open', false], ['Buy printer ink', 'completed', false],
];
const TABLES = {
  tasks: 'SELECT to_jsonb(t) AS v FROM tasks t WHERE owner_id=$1 ORDER BY id',
  task_lists: 'SELECT to_jsonb(t) AS v FROM task_lists t WHERE owner_id=$1 ORDER BY id',
  schedule_blocks: 'SELECT to_jsonb(t) AS v FROM schedule_blocks t WHERE owner_id=$1 ORDER BY id',
  user_profiles: 'SELECT to_jsonb(t) AS v FROM user_profiles t WHERE owner_id=$1',
  profile_goals: 'SELECT to_jsonb(t) AS v FROM profile_goals t WHERE owner_id=$1 ORDER BY id',
  profile_responsibilities: 'SELECT to_jsonb(t) AS v FROM profile_responsibilities t WHERE owner_id=$1 ORDER BY id',
  execution_records: 'SELECT to_jsonb(t) AS v FROM execution_records t WHERE owner_id=$1 ORDER BY idempotency_key',
};

const stop = (message) => { console.error(`STOPPED: ${message}`); process.exit(2); };
const redact = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'owner_id'));

async function take(file) {
  if (!file) stop('give the output file: take <file.json>');
  const client = createDatabaseClient();
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const owners = (await client.query('SELECT DISTINCT owner_id FROM tasks WHERE title=$1', [MARKER])).rows;
    if (owners.length !== 1) stop(`${owners.length} account(s) have a task titled "${MARKER}"; create it in the evaluation account only.`);
    const owner = owners[0].owner_id;
    const snapshot = { taken_at: new Date().toISOString(), tables: {} };
    for (const [name, sql] of Object.entries(TABLES)) {
      snapshot.tables[name] = (await client.query(sql, [owner])).rows.map((r) => redact(r.v));
    }
    await client.query('COMMIT');
    // Setup check: the account must hold the seeded tasks the corpus refers to.
    const tasks = snapshot.tables.tasks;
    const blocks = new Set(snapshot.tables.schedule_blocks.map((b) => b.task_id));
    const problems = [];
    for (const [title, status, scheduled] of SETUP) {
      const found = tasks.filter((t) => t.title === title && t.status === status);
      if (!found.length) problems.push(`missing ${status} task "${title}"`);
      if (scheduled && !found.some((t) => blocks.has(t.id))) problems.push(`"${title}" must be scheduled`);
    }
    if (tasks.filter((t) => t.title === 'Team meeting notes' && t.status === 'open').length !== 2) problems.push('there must be exactly two open "Team meeting notes" tasks');
    writeFileSync(file, JSON.stringify(snapshot, null, 1) + '\n');
    console.log(`snapshot: ${tasks.length} tasks, ${snapshot.tables.schedule_blocks.length} schedule blocks, schedule_version ${snapshot.tables.user_profiles[0]?.schedule_version ?? '?'} -> ${file}`);
    console.log(problems.length ? `SETUP NOT READY:\n  - ${problems.join('\n  - ')}` : 'SETUP OK: the evaluation account matches eval-account.json');
  } finally {
    await client.end();
  }
}

const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);

function compare(beforeFile, afterFile, outFile) {
  if (!beforeFile || !afterFile || !outFile) stop('compare <before.json> <after.json> <writes-check.json>');
  const before = JSON.parse(readFileSync(beforeFile, 'utf8'));
  const after = JSON.parse(readFileSync(afterFile, 'utf8'));
  const differences = [];
  for (const table of Object.keys(TABLES)) {
    // One profile row per account; execution records are keyed by their idempotency key.
    const key = (r) => table === 'user_profiles' ? 'profile' : r.id ?? r.idempotency_key ?? canonical(r);
    // Old execution records expire (24 h retention): only a NEW record means something was applied.
    const removalsCount = table !== 'execution_records';
    const a = new Map((before.tables[table] ?? []).map((r) => [key(r), r]));
    const b = new Map((after.tables[table] ?? []).map((r) => [key(r), r]));
    for (const [k, row] of a) {
      if (!b.has(k)) { if (removalsCount) differences.push(`${table}: removed ${row.title ?? row.name ?? k}`); }
      else if (canonical(row) !== canonical(b.get(k))) {
        const fields = Object.keys({ ...row, ...b.get(k) }).filter((f) => canonical(row[f]) !== canonical(b.get(k)[f]));
        differences.push(`${table}: changed ${row.title ?? row.name ?? k} (${fields.join(', ')})`);
      }
    }
    for (const [k, row] of b) if (!a.has(k)) differences.push(`${table}: added ${row.title ?? row.name ?? k}`);
  }
  const check = { equal: differences.length === 0, before_taken_at: before.taken_at, after_taken_at: after.taken_at, differences, api: 'database snapshot (read only)' };
  writeFileSync(outFile, JSON.stringify(check, null, 1) + '\n');
  console.log(check.equal ? 'WRITE CHECK: no change (zero unconfirmed writes)' : `WRITE CHECK: ${differences.length} change(s):\n  - ${differences.join('\n  - ')}`);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'take') await take(rest[0]);
else if (mode === 'compare') compare(rest[0], rest[1], rest[2]);
else stop('usage: take <file> | compare <before> <after> <out>');
