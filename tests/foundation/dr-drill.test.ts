import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { FORMAT, TARGETS, parseArguments, summarize, type DrillReport } from '../../scripts/ops/dr-drill.mjs';
import { countMigrationFiles, readLogDigests, verifyRestore, type Queryable } from '../../scripts/ops/dr-verify.mjs';

// DC-050. DB-free checks: argument rules, the restore verifier's decisions, the runbook against the repository,
// and the recorded drill evidence. The drills themselves need a throwaway PostgreSQL server (see the runbook).
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const runbook = read('docs/runbooks/disaster-recovery.md');
const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
const DIGEST = 'a'.repeat(64);
const temp = mkdtempSync(path.join(tmpdir(), 'planpal-dr-test-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe('targets and arguments', () => {
  it('uses the ticket objectives: RPO 15 minutes, RTO 60 minutes', () => {
    expect(TARGETS).toEqual({ rpoSeconds: 900, rtoSeconds: 3600 });
  });
  it('reads a drill command and applies safe defaults', () => {
    expect(parseArguments(['pitr', '--pg-bin', '/x'], {})).toMatchObject({ mode: 'pitr', pgBin: '/x', owners: 6, tasks: 200, archiveTimeout: 15, allowRemote: false });
    expect(parseArguments(['logical'], { DR_ADMIN_URL: 'postgresql://planpal@127.0.0.1/postgres' }).adminUrl).toBe('postgresql://planpal@127.0.0.1/postgres');
  });
  it.each([
    [['restore']], [[]], [['logical', '--owners', '2']], [['logical', '--tasks', '99999']], [['pitr', '--port', '80']],
    [['pitr', '--archive-timeout', '1']], [['logical', '--unknown', '1']], [['logical', '--out']],
  ])('rejects %j', argv => {
    expect(() => parseArguments(argv, {})).toThrow();
  });
});

describe('summary of a drill', () => {
  const report: DrillReport = {
    format: FORMAT, mode: 'pitr', server: 'PostgreSQL test', passed: false, verdict: { rpo: 'MET', rto: 'MET' },
    measured: { rpoSeconds: 7, worstRtoSeconds: 2 },
    scenarios: [
      { name: 'first', rtoSeconds: 1, passed: true, invariants: [{ name: 'a', pass: true, detail: '' }] },
      { name: 'second', rtoSeconds: 2, passed: false, invariants: [{ name: 'b', pass: false, detail: 'rows remain' }] },
    ],
  };
  it('names every failed invariant and both objectives', () => {
    const text = summarize(report);
    expect(text).toContain('PASS  first');
    expect(text).toContain('FAIL  second');
    expect(text).toContain('failed: b: rows remain');
    expect(text).toContain('RPO MET (7s, target 900s)');
    expect(text).toContain('RTO MET (2s, target 3600s)');
  });
});

/** A scripted database: answers by what the SQL asks for. */
function database(answers: { schema?: boolean; resurrected?: number; trigger?: number; orphans?: number; migrations?: number; tombstones?: string[]; profiles?: number }): Queryable {
  const value = { schema: true, resurrected: 0, trigger: 1, orphans: 0, migrations: countMigrationFiles(), tombstones: [DIGEST], profiles: 5, ...answers };
  return {
    async query(text: string) {
      if (text.includes('to_regprocedure')) return { rows: [{ ok: value.schema }] };
      if (text.includes('to_regclass')) return { rows: [{ ok: value.schema }] };
      if (text.includes('information_schema.columns')) return { rows: [{ table_name: 'tasks' }, { table_name: 'user_profiles' }] };
      if (text.includes('dc040_owner_digest(owner_id)')) return { rows: [{ n: value.resurrected }] };
      if (text.includes('pg_trigger')) return { rows: [{ n: value.trigger }] };
      if (text.includes('LEFT JOIN')) return { rows: [{ blocks: value.orphans, tasks: 0 }] };
      if (text.includes('FROM user_profiles')) return { rows: [{ n: value.profiles }] };
      if (text.includes('schema_migrations')) return { rows: [{ n: value.migrations }] };
      if (text.includes('owner_digest FROM')) return { rows: value.tombstones.map(owner_digest => ({ owner_digest })) };
      throw new Error(`unexpected query: ${text.slice(0, 40)}`);
    },
  };
}
const failures = (checks: { name: string; pass: boolean }[]) => checks.filter(check => !check.pass).map(check => check.name);

describe('restore verification', () => {
  it('passes a clean restore with its erasure log', async () => {
    expect(failures(await verifyRestore(database({}), { logDigests: [DIGEST], migrationFiles: countMigrationFiles() }))).toEqual([]);
  });
  it('refuses a database that still holds an erased account', async () => {
    expect(failures(await verifyRestore(database({ resurrected: 3 })))).toEqual(['no erased account has rows in any owner table']);
  });
  it('refuses a database whose erasure log is missing entries', async () => {
    expect(failures(await verifyRestore(database({ tombstones: [] }), { logDigests: [DIGEST] }))).toEqual(['every entry of the erasure log is in this database']);
  });
  it('refuses a database with fewer profiles than expected, and ignores the count when none is asked for', async () => {
    expect(failures(await verifyRestore(database({ profiles: 0 }), { minProfiles: 1 }))).toEqual(['the database holds at least the expected number of profiles']);
    expect(failures(await verifyRestore(database({ profiles: 5 }), { minProfiles: 5 }))).toEqual([]);
    expect(failures(await verifyRestore(database({ profiles: 0 })))).toEqual([]);
  });
  it('stops at a database that predates the erasure schema', async () => {
    const checks = await verifyRestore(database({ schema: false }));
    expect(checks).toHaveLength(1);
    expect(failures(checks)).toEqual(['the erasure log schema (DC-040) exists in this database']);
  });
  it('refuses a missing guard trigger, orphaned relations and a database newer than the code', async () => {
    const checks = await verifyRestore(database({ trigger: 0, orphans: 2, migrations: countMigrationFiles() + 1 }), { migrationFiles: countMigrationFiles() });
    expect(failures(checks)).toEqual([
      'the trigger that refuses an erased account is present',
      'task, list and schedule-block relations are intact',
      'the database has no migration newer than this code',
    ]);
  });
  it('reads an erasure log export and refuses anything else', () => {
    const good = path.join(temp, 'good.json');
    writeFileSync(good, JSON.stringify({ format: 'planpal-erasure-log/1', entries: [{ owner_digest: DIGEST, receipt_id: 'x', erased_at: 'y' }] }));
    expect(readLogDigests(good)).toEqual([DIGEST]);
    const bad = path.join(temp, 'bad.json');
    writeFileSync(bad, JSON.stringify({ format: 'planpal-erasure-log/1', entries: [{ owner_digest: 'not-a-digest' }] }));
    expect(() => readLogDigests(bad)).toThrow('Unsupported erasure log.');
    writeFileSync(bad, JSON.stringify({ format: 'other', entries: [] }));
    expect(() => readLogDigests(bad)).toThrow();
  });
  it.each([[[]], [['--min-profiles', '3']], [['--log']], [['--log', 'a.json', '--log', 'b.json']], [['--log', 'a.json', '--min-profiles', 'x']]])(
    'the command refuses to run without a usable erasure log: %j',
    args => {
      const run = spawnSync(process.execPath, [path.join(root, 'scripts/ops/dr-verify.mjs'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('The erasure log is required');
    },
  );
  it('counts the repository migrations', () => {
    expect(countMigrationFiles()).toBe(readdirSync(path.join(root, 'db/migrations')).filter(name => name.endsWith('.sql')).length);
  });
});

describe('runbook against the repository', () => {
  it('says the erasure log is mandatory for dr:verify', () => {
    expect(runbook).toContain('dr:verify -- --log erasure-log.json');
    expect(runbook).not.toMatch(/npm run dr:verify`\s*(\(|\.|$)/m);
    expect(runbook).toContain('The log is mandatory');
  });
  it('states the ticket objectives', () => {
    expect(runbook).toContain('RPO ≤ 15 minutes');
    expect(runbook).toContain('RTO ≤ 60 minutes');
  });
  it('only names npm scripts that exist', () => {
    const named = [...runbook.matchAll(/npm run ([a-z0-9:-]+)/g)].map(match => match[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const script of new Set(named)) expect(scripts[script], `npm run ${script}`).toBeDefined();
  });
  it('wires the drill and verification scripts to files that exist', () => {
    for (const name of ['dr:verify', 'dr:drill:logical', 'dr:drill:pitr']) {
      const file = /scripts\/ops\/[a-z-]+\.mjs/.exec(scripts[name] ?? '')?.[0];
      expect(file, name).toBeDefined();
      expect(() => readFileSync(path.join(root, file!))).not.toThrow();
    }
  });
  it('names the repository files and tools it sends the operator to', () => {
    for (const file of ['infra/scripts/smoke.sh', 'infra/scripts/backup.sh', 'infra/scripts/restore-verify.sh', 'docs/architecture/account-erasure.md', 'docs/runbooks/incidents.md', 'infra/environments.md']) {
      expect(() => readFileSync(path.join(root, file)), file).not.toThrow();
    }
    expect(runbook).toContain('aws rds restore-db-instance-to-point-in-time');
    expect(runbook).toContain('LatestRestorableTime');
  });
  it('keeps the retention it quotes in step with Terraform', () => {
    expect(read('infra/terraform/platform/data.tf')).toContain('backup_retention_period      = var.environment == "production" ? 14 : 1');
    expect(runbook).toContain('14 days in production, 1 day in rehearsal');
  });
  it('does not claim a drill on AWS', () => {
    expect(runbook).toContain('Nothing here has been run on AWS yet');
    expect(runbook).toContain('No restore has been run on AWS');
  });
});

describe('recorded drill evidence', () => {
  const folder = path.join(root, 'docs/evidence/dc050');
  const files = readdirSync(folder).filter(name => name.endsWith('.json') && name !== 'verification.json');
  it('holds both drills at two data sizes', () => {
    expect(files.sort()).toEqual(['logical-large.json', 'logical-small.json', 'pitr-large.json', 'pitr-small.json']);
  });
  it.each(files)('%s is a passing report with a recorded verdict', file => {
    const report = JSON.parse(readFileSync(path.join(folder, file), 'utf8')) as DrillReport & { targets: typeof TARGETS };
    expect(report.format).toBe(FORMAT);
    expect(report.targets).toEqual(TARGETS);
    expect(report.passed).toBe(true);
    expect(report.scenarios.length).toBe(report.mode === 'pitr' ? 3 : 1);
    for (const scenario of report.scenarios) {
      expect(scenario.invariants.length).toBeGreaterThan(6);
      expect(scenario.invariants.filter(check => !check.pass)).toEqual([]);
    }
    expect(['MET', 'MISSED']).toContain(report.verdict.rto);
    expect(report.verdict.rpo).toBe(report.mode === 'pitr' ? 'MET' : 'NOT_DEMONSTRATED');
    expect(JSON.stringify(report)).not.toMatch(/postgres(ql)?:\/\//);
  });
});
