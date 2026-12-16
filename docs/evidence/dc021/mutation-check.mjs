// DC-021 mutation check: do the tests catch real bugs?
//
// For each entry below, this script plants ONE deliberate bug in the source, runs the tests that are
// meant to catch it, and records whether they failed (CAUGHT) or still passed (MISSED). The original
// file is always written back (also on Ctrl+C), and the script checks at the end that every file is
// byte-for-byte restored.
//
//   node docs/evidence/dc021/mutation-check.mjs                    # unit-test mutations (no database)
//   node --env-file-if-exists=.env docs/evidence/dc021/mutation-check.mjs --with-database
//                                                                  # + PostgreSQL mutations (needs DATABASE_URL)
//
// Exit code 0 only if every planted bug was CAUGHT and every file was restored.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const vitest = path.join(root, 'node_modules/vitest/vitest.mjs');
const withDatabase = process.argv.includes('--with-database');
const UNIT_RESOLVE = ['tests/foundation/command-resolve.test.ts'];
const UNIT_ROUTE = ['tests/foundation/commands-route.test.ts'];
const DB = ['--config', 'vitest.integration.config.ts', 'tests/integration/commands'];
const R = 'apps/api/src/modules/commands/resolve.ts';

const MUTATIONS = [
  { name: 'duplicate titles: take the first match instead of asking', file: R,
    find: 'if (found.length === 1) return', replace: 'if (found.length >= 1) return', tests: UNIT_RESOLVE },
  { name: 'trust a model-supplied task id that is not the owner\'s', file: R,
    find: 'const owned = tasks.find((t) => t.id === modelId.toLowerCase());',
    replace: 'const owned = tasks.find((t) => t.id === modelId.toLowerCase()) ?? { ...tasks[0], id: modelId };', tests: UNIT_RESOLVE },
  { name: 'ignore the model\'s reported ambiguities', file: R,
    find: 'if (doubts.length === 0) return core;', replace: 'if (doubts.length >= 0) return core;', tests: UNIT_RESOLVE },
  { name: 'trust date words the user never said (no check against the text)', file: R,
    find: 'if (!squash(context.text).includes(squash(phrase))) {', replace: 'if (false) {', tests: UNIT_RESOLVE },
  { name: 'trust the model on am/pm (no bare-hour check in the user\'s text)', file: R,
    find: 'if (core.intent && TIMED.has(core.intent) && unclear', replace: 'if (false && core.intent && TIMED.has(core.intent) && unclear', tests: UNIT_RESOLVE },
  { name: 'an unclear time inside the date phrase is not asked', file: R,
    find: "if (unclear) return { ok: false, question: ask(id === 'when'", replace: "if (false) return { ok: false, question: ask(id === 'when'", tests: UNIT_RESOLVE },
  { name: '"5:30" / "12:30" (hour with minutes) not treated as unclear (re-review)', file: R,
    find: 'for (const pattern of [CLOCK, AFTER, DAYHOUR]) {', replace: 'for (const pattern of [AFTER, DAYHOUR]) {', tests: UNIT_RESOLVE },
  { name: '"tomorrow 5" (bare number after a day word) not treated as unclear (re-review)', file: R,
    find: 'for (const pattern of [CLOCK, AFTER, DAYHOUR]) {', replace: 'for (const pattern of [CLOCK, AFTER]) {', tests: UNIT_RESOLVE },
  { name: 'task titles are scanned for clock times ("at 2 shops" asked) (re-review)', file: R,
    find: 'const value = name?.trim();', replace: "const value = '';", tests: UNIT_RESOLVE },
  { name: 'a day-only deadline becomes the start of the day', file: R,
    find: 'localToUtc(`${resolved.date}T23:59`, context.timezone)', replace: 'localToUtc(`${resolved.date}T00:00`, context.timezone)', tests: UNIT_RESOLVE },
  { name: 'allow a start time in the past', file: R,
    find: 'if (Date.parse(start.value) < context.now) return', replace: 'if (false) return', tests: UNIT_RESOLVE },
  { name: 'an out-of-range duration is silently dropped on create', file: R,
    find: "    // A deadline or duration that could not be used must not be dropped silently: ask, and draft nothing yet.\n    if (questions.some((q) => q.id === 'deadline' || q.id === 'duration'))",
    replace: "    // A deadline or duration that could not be used must not be dropped silently: ask, and draft nothing yet.\n    if (questions.some((q) => q.id === 'deadline'))", tests: UNIT_RESOLVE },
  { name: 'skip the clock-change (nonexistent time) check', file: 'apps/api/src/modules/commands/local-time.ts',
    find: "if (found.length === 0) return { ok: false, error: 'nonexistent' };", replace: "if (found.length === 0) return { ok: true, value: new Date(Date.parse(`${local}:00Z`)).toISOString() };", tests: UNIT_RESOLVE },
  { name: 'send the strict local schema (with maxLength) to the provider', file: 'apps/api/src/modules/commands/intent-schema.ts',
    find: 'export const PROVIDER_SCHEMA = providerCopy(INTERPRETATION_SCHEMA) as Record<string, unknown>;',
    replace: 'export const PROVIDER_SCHEMA = INTERPRETATION_SCHEMA as unknown as Record<string, unknown>;', tests: UNIT_ROUTE },
  { name: 'let the provider store the request (store: true)', file: 'apps/api/src/modules/commands/provider.ts',
    find: 'store: false,', replace: 'store: true,', tests: UNIT_ROUTE },
  { name: 'let Free (not allowlisted) owners through to the provider', file: 'apps/api/src/modules/commands/route.ts',
    find: 'if (!options.allowedOwners.has(owner)) throw', replace: 'if (false) throw', tests: UNIT_ROUTE },
  { name: 'no per-minute limit', file: 'apps/api/src/modules/commands/route.ts',
    find: 'if (!withinMinuteLimit(', replace: 'if (false && !withinMinuteLimit(', tests: UNIT_ROUTE },
  { name: 'no one-in-flight limit', file: 'apps/api/src/modules/commands/route.ts',
    find: "if (inFlight.has(owner)) throw new DomainError(429, 'RATE_LIMITED'", replace: "if (false) throw new DomainError(429, 'RATE_LIMITED'", tests: UNIT_ROUTE },
  { name: 'hidden task write during interpretation (PostgreSQL)', file: 'apps/api/src/modules/commands/store.ts', database: true,
    find: "await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);",
    replace: "await client.query('INSERT INTO user_profiles(owner_id) VALUES ($1) ON CONFLICT DO NOTHING', [owner]);\n  await client.query('UPDATE tasks SET version = version + 1 WHERE owner_id = $1', [owner]);", tests: DB },
  { name: 'use the client\'s timezone_hint instead of the profile time zone (PostgreSQL)', file: 'apps/api/src/modules/commands/route.ts', database: true,
    find: 'resolveDraft(interpretation, { now, timezone: context.timezone,',
    replace: 'resolveDraft(interpretation, { now, timezone: (request.body as { timezone_hint?: string }).timezone_hint ?? context.timezone,', tests: DB },
];

const originals = new Map();
const restoreAll = () => { for (const [file, bytes] of originals) writeFileSync(path.join(root, file), bytes); };
process.on('SIGINT', () => { restoreAll(); process.exit(130); });

const selected = MUTATIONS.filter((m) => withDatabase || !m.database);
if (withDatabase && !process.env.DATABASE_URL) {
  console.error('--with-database needs DATABASE_URL (run with: node --env-file-if-exists=.env ...).');
  process.exit(1);
}
console.log(`DC-021 mutation check: ${selected.length} deliberate bugs${withDatabase ? ' (including PostgreSQL)' : ' (unit tests only; add --with-database for PostgreSQL)'}\n`);

let missed = 0;
for (const mutation of selected) {
  const target = path.join(root, mutation.file);
  const original = readFileSync(target);
  if (!originals.has(mutation.file)) originals.set(mutation.file, original);
  const text = original.toString('utf8').replace(/\r\n/g, '\n');
  const count = text.split(mutation.find).length - 1;
  if (count !== 1) {
    console.log(`ERROR   ${mutation.name}\n        the code to mutate was found ${count} times in ${mutation.file} (expected once)`);
    missed++;
    continue;
  }
  try {
    writeFileSync(target, text.replace(mutation.find, mutation.replace));
    const run = spawnSync(process.execPath, [vitest, 'run', ...mutation.tests], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
    const summary = /Tests\s+([^\n]+)/.exec(run.stdout + run.stderr)?.[1]?.trim() ?? 'no summary';
    const caught = run.status !== 0;
    if (!caught) missed++;
    console.log(`${caught ? 'CAUGHT' : 'MISSED'}  ${mutation.name}\n        tests: ${mutation.tests.join(' ')}  ->  ${summary}`);
  } finally {
    writeFileSync(target, original);
  }
}

let restored = true;
for (const [file, bytes] of originals) {
  if (!readFileSync(path.join(root, file)).equals(bytes)) { restored = false; console.log(`NOT RESTORED: ${file}`); }
}
console.log(`\n${selected.length} planted, ${selected.length - missed} caught, ${missed} missed or not applied. Files restored: ${restored ? 'yes' : 'NO'}.`);
console.log(missed === 0 && restored ? 'MUTATION CHECK: PASS' : 'MUTATION CHECK: FAIL');
process.exitCode = missed === 0 && restored ? 0 : 1;
