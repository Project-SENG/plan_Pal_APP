/**
 * DC-025 pre-push check and evidence collection.
 *
 *   node docs/evidence/dc025/check-dc025.mjs
 *
 * Runs every automated check that supports the evaluation, writes the results to
 * docs/evidence/dc025/automated.json, regenerates docs/evaluation/dc025-report.md from recorded
 * results only, and writes the full log to dc025-check.txt in your home folder (UTF-8; attach it).
 * It never calls a model provider: live runs are separate, approved steps (see tests/evaluation/README.md).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const LOG = path.join(homedir(), 'dc025-check.txt');
const node = process.execPath;
const vitest = path.join(ROOT, 'node_modules/vitest/vitest.mjs');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const lines = [];
// Logs are committed: hide the repository folder, home folder and user name (DC-021 review point 4).
const user = (() => { try { return userInfo().username; } catch { return ''; } })();
const redact = (text) => {
  let out = text;
  for (const [from, to] of [[ROOT, '<repo>/'], [ROOT.replace(/[\\/]$/, ''), '<repo>'], [homedir(), '<home>']]) {
    if (from) out = out.split(from).join(to).split(from.replace(/\\/g, '/')).join(to);
  }
  return user.length > 2 ? out.replace(new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '<user>') : out;
};
const log = (text = '') => { const clean = redact(text); lines.push(clean); console.log(clean); };
const results = [];

function step(name, command, args, { optional = false, env = {} } = {}) {
  log(`\n===== ${name}\n$ ${[command === node ? 'node' : command, ...args].join(' ')}`);
  const run = spawnSync(command, args, {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env, FORCE_COLOR: '0', NO_COLOR: '1' },
    shell: process.platform === 'win32' && command === npm, maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.replace(/\u001b\[[0-9;]*m/g, '');
  log(output.trimEnd());
  const summary = output.match(/Tests\s+[^\n]+/)?.[0]?.trim() ?? output.match(/\d+\/\d+ mutations caught/)?.[0]
    ?? output.match(/CLASSIFICATION GATE: \S+/)?.[0] ?? output.match(/labels reachable with ideal quotes: [^\n]+/)?.[0] ?? '';
  // A test run where nothing actually ran (every test skipped) is not a pass.
  const nothingRan = /Tests\s+\d+ skipped/.test(summary) && !/\d+ passed/.test(summary);
  if (nothingRan) run.status = run.status || 1;
  const result = run.status === 0 ? `passed${summary ? ` (${summary})` : ''}` : `${optional ? 'not run here' : 'FAILED'} (exit ${run.status ?? run.error?.message})${summary ? ` ${summary}` : ''}`;
  log(`----- ${name}: ${result}`);
  results.push({ name, command: redact([command === node ? 'node' : command === npm ? 'npm' : command, ...args].join(' ')).split('<repo>/').join(''), result });
  return run.status === 0;
}

// trimEnd, not trim: `git status --short` starts lines with a space (" M" = changed, not staged).
const git = (...args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout?.trimEnd() ?? '';
log(`DC-025 check ${new Date().toISOString()}`);
log(`node ${process.version} | ${process.platform} | branch ${git('rev-parse', '--abbrev-ref', 'HEAD')} | HEAD ${git('rev-parse', '--short', 'HEAD')}`);
log(`git status --short:\n${git('status', '--short') || '(clean)'}`);

const hasEnvFile = existsSync(path.join(ROOT, '.env'));
const envText = hasEnvFile ? readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
const hasDatabase = Boolean(process.env.DATABASE_URL) || /^\s*DATABASE_URL\s*=\s*\S+/m.test(envText);

let ok = true;
ok = step('DC-025 harness tests', node, [vitest, 'run', 'tests/foundation/evaluation-harness.test.ts']) && ok;
ok = step('DC-025 typecheck', node, [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tests/evaluation/tsconfig.json', '--noEmit']) && ok;
ok = step('DC-025 lint', node, [path.join(ROOT, 'node_modules/eslint/bin/eslint.js'), 'tests/evaluation', 'tests/foundation/evaluation-harness.test.ts']) && ok;
// The repository's lint config ignores docs/: syntax-check the evidence scripts instead.
ok = step('DC-025 evidence scripts syntax', node, ['--check', 'docs/evidence/dc025/mutation-check.mjs']) && ok;
ok = step('DC-025 voice snapshot tool syntax', node, ['--check', 'tests/evaluation/voice-snapshot.mjs']) && ok;
ok = step('DC-025 mutation check', node, ['docs/evidence/dc025/mutation-check.mjs']) && ok;
ok = step('Label reachability (ideal quotes through the real DC-009 adapter and DC-011 policy; diagnostic)', node, ['--import', 'tsx', 'tests/evaluation/check-labels.ts']) && ok;
ok = step('Offline wiring run (60 cases, never counts as live)', node, ['--import', 'tsx', 'tests/evaluation/run-classification.ts', '--mode', 'offline', '--split', 'all']) && ok;
ok = step('Full unit suite', npm, ['test']) && ok;
const INTENTS = 'DC-021 command fixtures (all 8 intents, Section 12)';
if (existsSync(path.join(ROOT, 'tests/foundation/command-resolve.test.ts'))) {
  ok = step(INTENTS, node, [vitest, 'run', 'tests/foundation/command-resolve.test.ts']) && ok;
} else {
  // Section 12 requires this coverage: say so explicitly instead of leaving the row out.
  const note = 'not on this branch: DC-021 is not merged here (assistant sandbox: 63 passed, docs/evidence/dc025/sandbox-precheck.txt)';
  log(`\n===== ${INTENTS}\n${note}`);
  results.push({ name: INTENTS, command: 'vitest run tests/foundation/command-resolve.test.ts', result: note });
}
if (hasDatabase) {
  // A configured database must pass: a failure or skip here is a real failure, not "not run".
  ok = step('DC-011 locks, approaching deadlines and context refresh (PostgreSQL)', npm, ['run', 'test:classification:db']) && ok;
} else {
  log('\n===== DC-011 locks, approaching deadlines and context refresh (PostgreSQL)\nnot run here: no DATABASE_URL');
  results.push({ name: 'DC-011 locks, approaching deadlines and context refresh (PostgreSQL)', command: 'npm run test:classification:db', result: 'not run here (no DATABASE_URL)' });
}

writeFileSync(path.join(ROOT, 'docs/evidence/dc025/automated.json'), JSON.stringify(results, null, 1) + '\n');

// Report from recorded live results only (latest live run of each split, if any).
const resultsDir = path.join(ROOT, 'tests/evaluation/results');
const runs = existsSync(resultsDir) ? readdirSync(resultsDir).sort() : [];
const latest = (split) => runs.filter((r) => r.includes(`_live_${split}_`) && existsSync(path.join(resultsDir, r, 'score.json'))).at(-1);
const voice = runs.filter((r) => r.startsWith('voice-') && existsSync(path.join(resultsDir, r, 'score.json'))).at(-1);
const reportArgs = ['--import', 'tsx', 'tests/evaluation/write-report.ts', '--automated', 'docs/evidence/dc025/automated.json'];
if (latest('holdout')) reportArgs.push('--holdout', `tests/evaluation/results/${latest('holdout')}`);
if (latest('dev')) reportArgs.push('--dev', `tests/evaluation/results/${latest('dev')}`);
if (voice) reportArgs.push('--voice', `tests/evaluation/results/${voice}`);
ok = step('Evaluation report', node, reportArgs) && ok;

log(`\nRESULT: ${ok ? 'ALL CHECKS PASSED' : 'SOMETHING FAILED (see above)'}`);
log(`git status --short after the check:\n${git('status', '--short') || '(clean)'}`);
writeFileSync(LOG, lines.join('\n') + '\n');
console.log(`\nlog written to ${LOG}`);
process.exit(ok ? 0 : 1);
