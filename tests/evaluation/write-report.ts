/**
 * DC-025: write docs/evaluation/dc025-report.md from recorded results.
 *
 *   node --import tsx tests/evaluation/write-report.ts \
 *     [--holdout tests/evaluation/results/<live holdout run>] [--dev tests/evaluation/results/<live dev run>] \
 *     [--voice tests/evaluation/results/voice-<date>] [--automated docs/evidence/dc025/automated.json]
 *
 * Missing inputs are reported as NOT RUN. A holdout or dev folder must be a LIVE run of the right split.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunInfo } from './lib/classification-run.js';
import { labelHash, loadClassificationData } from './lib/dataset.js';
import { overallGate, renderReport, type ClassificationEvidence, type ReportInput } from './lib/report.js';
import type { Score } from './lib/score.js';
import type { VoiceScore } from './lib/voice.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const stop = (message: string): never => { console.error(`STOPPED: ${message}`); process.exit(2); };
const json = <T>(file: string) => JSON.parse(readFileSync(file, 'utf8')) as T;
const rel = (p: string) => path.relative(process.cwd(), path.resolve(p)).split(path.sep).join('/');

function classification(dir: string | undefined, split: 'dev' | 'holdout'): ClassificationEvidence | null {
  if (!dir) return null;
  if (!existsSync(path.join(dir, 'run.json'))) stop(`${dir} is not a run folder (no run.json)`);
  const run = json<RunInfo>(path.join(dir, 'run.json'));
  if (run.split !== split) stop(`${dir} is a "${run.split}" run, not ${split}`);
  if (!run.live) stop(`${dir} is an ${run.mode} run: only live runs go in the report`);
  return { run, score: json<Score>(path.join(dir, 'score.json')), dir: rel(dir) };
}

const { dataset, personas, lock } = loadClassificationData();
const voiceDir = args.get('voice');
if (voiceDir && !existsSync(path.join(voiceDir, 'score.json'))) stop(`${voiceDir} has no score.json: run score-voice.ts first`);
const automatedFile = args.get('automated');

const input: ReportInput = {
  generated_at: new Date().toISOString(),
  git_commit: (() => { const r = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; })(),
  dataset_sha256: labelHash(dataset, personas),
  lock,
  label_corrections: dataset.cases.filter((c) => c.approved_label && c.approved_label !== c.proposed_label)
    .map((c) => ({ case_id: c.id, proposed: c.proposed_label, approved: c.approved_label! })),
  holdout: classification(args.get('holdout'), 'holdout'),
  dev: classification(args.get('dev'), 'dev'),
  voice: voiceDir ? { score: json<VoiceScore>(path.join(voiceDir, 'score.json')), dir: rel(voiceDir) } : null,
  automated: automatedFile && existsSync(automatedFile) ? json<ReportInput['automated']>(automatedFile) : [],
  reachability: (() => {
    const file = fileURLToPath(new URL('../../docs/evaluation/dc025-label-reachability.json', import.meta.url));
    if (!existsSync(file)) return null;
    const data = json<{ dataset_sha256: string; summary: NonNullable<ReportInput['reachability']> }>(file);
    // A diagnostic for other cases or labels would mislead: use it only for this exact dataset.
    return data.dataset_sha256 === labelHash(dataset, personas) ? data.summary : null;
  })(),
};

const out = path.resolve(args.get('out') ?? fileURLToPath(new URL('../../docs/evaluation/dc025-report.md', import.meta.url)));
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, renderReport(input));
console.log(`report: ${rel(out)}`);
console.log(`classification ${input.holdout?.score.gate ?? 'NOT_RUN'} | voice ${input.voice?.score.gate ?? 'NOT_RUN'} | RELEASE EVALUATION GATE ${overallGate(input)}`);
