#!/usr/bin/env node
// DC-051: records the API contract and the migration list of the build that is about to become the
// "previous supported build". Run it ONCE, when a new backend change is about to ship while that build
// is still supported, and commit the output. It never runs in CI.
//
//   node scripts/compat/freeze.mjs --label "mobile 0.1.0 (contract 1)" [--out tests/compat/previous-build]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { contractBundle, operations } from '../../packages/contracts/src/definitions.mjs';
import { migrationChecksum } from './lib.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const label = option('label');
if (!label) throw new Error('--label is required, for example "mobile 0.1.0 (contract 1)".');
const out = option('out', 'tests/compat/previous-build');
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
mkdirSync(out, { recursive: true });

const contract = {
  label, frozen_from_commit: commit, contract_version: 1,
  operations: operations.map(({ method, path: route, operationId, request, response, status }) => ({ method, path: route, operationId, request, response, status })),
  defs: contractBundle.$defs,
};
writeFileSync(path.join(out, 'contract.frozen.json'), `${JSON.stringify(contract, null, 1)}\n`);

const dir = 'db/migrations';
const migrations = readdirSync(dir).filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file)).sort()
  .map((file) => ({ file, sha256: migrationChecksum(readFileSync(path.join(dir, file), 'utf8')) }));
writeFileSync(path.join(out, 'migrations.frozen.json'), `${JSON.stringify({ label, frozen_from_commit: commit, migrations }, null, 1)}\n`);
console.log(`Froze ${contract.operations.length} operations, ${Object.keys(contract.defs).length} schemas and ${migrations.length} migrations from ${commit.slice(0, 7)}.`);
