#!/usr/bin/env node
// DC-051: `npm run compat:check`. Fails when the current contract or migrations are not an expansion of the
// previous supported build's. No database needed; the replay against PostgreSQL is `npm run test:compat:db`.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { contractBundle, operations } from '../../packages/contracts/src/definitions.mjs';
import { checkReadsAgainstContract, diffContracts, lintMigration, migrationChecksum } from './lib.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const read = (file) => JSON.parse(readFileSync(path.join(root, 'tests/compat/previous-build', file), 'utf8'));
const current = {
  operations: operations.map(({ method, path: route, operationId, request, response, status }) => ({ method, path: route, operationId, request, response, status })),
  defs: contractBundle.$defs,
};
const problems = [
  ...diffContracts(read('contract.frozen.json'), current),
  ...checkReadsAgainstContract(read('client-reads.json'), current),
];

const frozen = read('migrations.frozen.json');
const dir = path.join(root, 'db/migrations');
const files = readdirSync(dir).filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file)).sort();
for (const entry of frozen.migrations) {
  if (!files.includes(entry.file)) { problems.push(`${entry.file}: a migration the previous build shipped with is gone`); continue; }
  if (migrationChecksum(readFileSync(path.join(dir, entry.file), 'utf8')) !== entry.sha256) problems.push(`${entry.file}: edited after the previous build shipped (add a new migration instead)`);
}
const added = files.filter((file) => !frozen.migrations.some((entry) => entry.file === file));
for (const file of added) problems.push(...lintMigration(file, readFileSync(path.join(dir, file), 'utf8')));

console.log(`Previous build: ${read('client-reads.json').label}`);
console.log(`Contract operations checked: ${read('contract.frozen.json').operations.length}; client read profiles: ${Object.keys(read('client-reads.json').operations).length}; migrations frozen: ${frozen.migrations.length}; migrations added since: ${added.length}.`);
if (problems.length) {
  console.error(`Compatibility check FAILED (${problems.length}):`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log('Compatibility check passed: the current contract and migrations expand the previous supported build.');
