/**
 * DC-025 classification evaluation runner.
 *
 *   node --import tsx tests/evaluation/run-classification.ts --mode offline --split all
 *   node --env-file-if-exists=.env --import tsx tests/evaluation/run-classification.ts --mode live --split dev
 *   node --env-file-if-exists=.env --import tsx tests/evaluation/run-classification.ts --mode live --split holdout
 *
 * offline (default): no provider call, no key; checks the wiring only and can never count as live.
 * live: calls the real model through the production adapter. It refuses to start unless
 *   - OPENAI_API_KEY and CLASSIFIER_MODEL are set and OPENAI_LIVE_EVAL_APPROVED=yes (spending was approved),
 *   - the provider is the real OpenAI API (no OPENAI_BASE_URL stand-in),
 *   - every case in the split has a PO/CR-approved label, and, for the holdout, the labels are frozen.
 * Output: tests/evaluation/results/<run-id>/{run.json, raw.jsonl, score.json} for live runs (commit them);
 * offline runs write to the system temp folder unless --out is given.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdapterFromEnv } from '../../apps/api/src/modules/classification/index.js';
import { labelHash, loadClassificationData, lockProblems, validateDataset } from './lib/dataset.js';
import { newRunId, offlineExtractor, runCase, versions, withRetry, type CaseResult, type Extractor, type RunInfo } from './lib/classification-run.js';
import { score } from './lib/score.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const mode = (args.get('mode') ?? 'offline') as 'live' | 'offline';
const split = (args.get('split') ?? 'dev') as 'dev' | 'holdout' | 'all';
// Live results are evidence and go to the repository; offline (wiring) runs go to a temp folder by default.
const outRoot = path.resolve(args.get('out') ?? (mode === 'live' ? fileURLToPath(new URL('./results/', import.meta.url)) : path.join(tmpdir(), 'dc025-offline')));

function stop(message: string): never { console.error(`STOPPED: ${message}`); process.exit(2); }
if (!['live', 'offline'].includes(mode)) stop('--mode must be live or offline');
if (!['dev', 'holdout', 'all'].includes(split)) stop('--split must be dev, holdout or all');

const { dataset, personas, lock } = loadClassificationData();
const shape = validateDataset(dataset, personas);
if (shape.length) stop(`the dataset does not have the Section 12 shape:\n  - ${shape.join('\n  - ')}`);
const selected = dataset.cases.filter((c) => split === 'all' || c.split === split);
const labelProblems = lockProblems(dataset, personas, lock);

let extract: Extractor = offlineExtractor;
let providerHost: string | null = null;
if (mode === 'live') {
  const env = process.env;
  if (!env.OPENAI_API_KEY || !env.CLASSIFIER_MODEL) stop('live mode needs OPENAI_API_KEY and CLASSIFIER_MODEL in the environment (.env).');
  if (env.OPENAI_LIVE_EVAL_APPROVED !== 'yes') stop('live mode spends money: set OPENAI_LIVE_EVAL_APPROVED=yes only after the spend is approved.');
  let base = 'api.openai.com';
  if (env.OPENAI_BASE_URL) {
    try { base = new URL(env.OPENAI_BASE_URL).host; } catch { stop('OPENAI_BASE_URL is not a valid URL. Remove it: the live run uses the real OpenAI API.'); }
  }
  if (base !== 'api.openai.com') stop(`OPENAI_BASE_URL points to ${base}: a stand-in can never count as a live run. Remove it.`);
  const unapproved = selected.filter((c) => c.approved_label === null);
  if (unapproved.length) stop(`${unapproved.length} case(s) in this split have no PO/CR-approved label (labels must exist before tuning or measuring).`);
  if (split !== 'dev' && labelProblems.length) stop(`the holdout needs frozen labels:\n  - ${labelProblems.join('\n  - ')}`);
  // The production adapter never retries; the evaluation retries only retryable provider errors (max 3 calls).
  extract = withRetry(createAdapterFromEnv(env));
  providerHost = base;
}

const gitCommit = (() => {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
})();
const run: RunInfo = {
  run_id: newRunId(mode, split), mode, live: mode === 'live', split,
  dataset_sha256: labelHash(dataset, personas), labels_frozen: labelProblems.length === 0, label_problems: labelProblems,
  provider_host: providerHost, model: mode === 'live' ? process.env.CLASSIFIER_MODEL! : 'offline-no-model',
  ...versions, policy_version: null, node: process.version, git_commit: gitCommit,
  started_at: new Date().toISOString(), finished_at: null, case_count: selected.length,
};

console.log(`DC-025 classification evaluation: ${selected.length} case(s), mode ${mode}${mode === 'offline' ? ' (NOT LIVE: wiring check only)' : ''}, split ${split}`);
const results: CaseResult[] = [];
for (const c of selected) {
  const r = await runCase(c, personas, extract);
  results.push(r);
  console.log(`${r.correct ? 'ok  ' : 'MISS'} ${r.case_id.padEnd(10)} expected ${r.expected.padEnd(7)} got ${r.predicted.padEnd(7)} ${r.adapter_status}${r.attempts > 1 ? ` (${r.attempts} attempts)` : ''}`);
}
if (mode === 'offline') console.log('\n(offline: no evidence is extracted, so every clear case is EXPECTED to be a MISS and every ambiguous case to ask. This run only checks the wiring.)');
run.finished_at = new Date().toISOString();
run.policy_version = results.find((r) => r.policy_version)?.policy_version ?? null;
const result = score(results, dataset.cases, personas, run);

// Redaction guard: nothing written may contain the API key.
const out = { run: JSON.stringify(run, null, 1), raw: results.map((r) => JSON.stringify(r)).join('\n') + '\n', score: JSON.stringify(result, null, 1) };
const key = process.env.OPENAI_API_KEY;
if (key && Object.values(out).some((text) => text.includes(key))) stop('the output contained the API key; nothing was written.');

const dir = path.join(outRoot, run.run_id);
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'run.json'), out.run + '\n');
writeFileSync(path.join(dir, 'raw.jsonl'), out.raw);
writeFileSync(path.join(dir, 'score.json'), out.score + '\n');

console.log(`\nholdout clear ${result.holdout.clear_exact}/${result.holdout.clear_total} | ambiguous clarified ${result.holdout.ambiguous_clarified}/${result.holdout.ambiguous_total} | dev ${result.dev.correct}/${result.dev.total} | fabricated ${result.holdout.fabricated.length}`);
console.log(`CLASSIFICATION GATE: ${result.gate}`);
for (const reason of result.gate_reasons) console.log(`  - ${reason}`);
console.log(`results: ${dir}`);
