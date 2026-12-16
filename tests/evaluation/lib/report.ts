/**
 * DC-025 evaluation report (Markdown), rendered only from recorded results.
 * A gate whose results are missing or incomplete is written as NOT RUN with the reasons; nothing is estimated.
 */
import type { RunInfo } from './classification-run.js';
import type { LabelLock } from './dataset.js';
import type { Score } from './score.js';
import type { VoiceScore } from './voice.js';

export interface ClassificationEvidence { run: RunInfo; score: Score; dir: string }
export interface ReportInput {
  generated_at: string;
  git_commit: string | null;
  dataset_sha256: string;
  lock: LabelLock | null;
  label_corrections: { case_id: string; proposed: string; approved: string }[];
  holdout: ClassificationEvidence | null;
  dev: ClassificationEvidence | null;
  voice: { score: VoiceScore; dir: string } | null;
  automated: { name: string; command: string; result: string }[];
  /** Pre-run diagnostic (check-labels.ts); never a result. */
  reachability?: { reached: number; total: number; holdout_clear_reachable: number; holdout_clear_total: number;
    per_quadrant: Record<string, { reachable: number; total: number }>; ambiguous_reachable: number; causes: { cause: string; cases: string[] }[] } | null;
}

const cell = (v: unknown) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const table = (head: string[], rows: unknown[][]) =>
  [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const gateWord = (g: 'PASS' | 'FAIL' | 'NOT_RUN') => (g === 'NOT_RUN' ? 'NOT RUN' : g);

export function overallGate(input: ReportInput): 'PASS' | 'FAIL' | 'NOT_RUN' {
  const c = input.holdout?.score.gate ?? 'NOT_RUN';
  const v = input.voice?.score.gate ?? 'NOT_RUN';
  if (c === 'FAIL' || v === 'FAIL') return 'FAIL';
  return c === 'PASS' && v === 'PASS' ? 'PASS' : 'NOT_RUN';
}

export function renderReport(input: ReportInput): string {
  const out: string[] = [];
  const c = input.holdout;
  const v = input.voice;
  const cGate = c?.score.gate ?? 'NOT_RUN';
  const vGate = v?.score.gate ?? 'NOT_RUN';

  out.push('# DC-025 Live intelligence and voice evaluation report', '');
  out.push(`Generated ${input.generated_at} from commit \`${input.git_commit ?? 'unknown'}\` by \`tests/evaluation/write-report.ts\`. Every number below comes from a recorded result file; a gate without complete live results is NOT RUN.`, '');
  out.push(table(['Gate (Blueprint Section 12)', 'Result'], [
    ['Classification (live extractor and classifier, frozen holdout)', gateWord(cGate)],
    ['Voice (24 real spoken commands)', gateWord(vGate)],
    ['**Release evaluation gate**', `**${gateWord(overallGate(input))}**`],
  ]), '');

  // --- Classification ---------------------------------------------------------------------
  out.push('## 1. Classification', '');
  out.push('### Labels', '');
  out.push(`Dataset \`tests/evaluation/classification/cases.json\`: 60 synthetic cases (no real users), development 20 (16 clear, 4 ambiguous), holdout 40 (8 per quadrant, 8 ambiguous). Content SHA-256 \`${input.dataset_sha256}\`.`, '');
  if (input.lock) {
    out.push(`Frozen ${input.lock.frozen_at} by ${input.lock.approved_by.map((a) => `${a.role} ${a.name}`).join(' and ')} (lock SHA-256 \`${input.lock.sha256}\`${input.lock.sha256 === input.dataset_sha256 ? ', matches' : ', **DOES NOT MATCH the current dataset**'}).`, '');
    out.push(input.label_corrections.length
      ? `PO/CR corrected ${input.label_corrections.length} proposed label(s) before the freeze:\n\n${table(['Case', 'Proposed', 'Approved'], input.label_corrections.map((x) => [x.case_id, x.proposed, x.approved]))}`
      : 'PO/CR approved every proposed label unchanged.', '');
  } else {
    out.push('**Not frozen.** The proposed labels still need PO and CR approval (`approved_label` on every case, then `freeze-labels.ts`). No holdout result can count until then.', '');
  }

  const provenance = (e: ClassificationEvidence) => table(['Field', 'Value'], [
    ['Run', `\`${e.run.run_id}\` (\`${e.dir}\`)`], ['Mode', e.run.live ? 'live' : `${e.run.mode} (does not count)`],
    ['Provider', e.run.provider_host ?? 'none'], ['Model', e.run.model], ['Prompt / schema', `${e.run.prompt_version} / ${e.run.schema_version}`],
    ['Policy', e.run.policy_version], ['Labels frozen at run time', e.run.labels_frozen ? 'yes' : 'no'],
    ['Node / commit', `${e.run.node} / ${e.run.git_commit ?? 'unknown'}`], ['Started / finished', `${e.run.started_at} / ${e.run.finished_at}`],
  ]);

  const reach = input.reachability;
  if (reach) {
    out.push('### Label reachability before any run (diagnostic, not a result)', '');
    out.push(`Ideal quotes for every case sent through the real DC-009 adapter and DC-011 policy (\`check-labels.ts\`, full table in \`docs/evaluation/dc025-label-reachability.md\`): ${reach.reached}/${reach.total} labels reachable; holdout clear ${reach.holdout_clear_reachable}/${reach.holdout_clear_total} (${Object.entries(reach.per_quadrant).map(([q, x]) => `${q} ${x.reachable}/${x.total}`).join(', ')}); holdout ambiguous ${reach.ambiguous_reachable}/8.`, '');
    const blocked = reach.holdout_clear_reachable < 28 || Object.values(reach.per_quadrant).some((x) => x.reachable < 6);
    if (blocked) out.push('**With the shipped code and these labels the classification gate cannot pass, whatever the model.** PO/CR decide per case (keep the label and accept the miss as a product follow-up, or relabel and replace the case) before the freeze.', '');
    if (reach.causes.length) out.push(table(['Cause (shipped verifier/policy)', 'Cases'], reach.causes.map((c) => [c.cause, c.cases.join(', ')])), '');
  }

  out.push('### Holdout run', '');
  if (!c) out.push('NOT RUN: no holdout run was recorded (`run-classification.ts --mode live --split holdout`).', '');
  else {
    const s = c.score;
    out.push(provenance(c), '');
    out.push(table(['Section 12 target', 'Result', 'Target'], [
      ['Clear holdout exact quadrant', `${s.holdout.clear_exact}/${s.holdout.clear_total}`, 'at least 28/32'],
      ...Object.entries(s.holdout.per_quadrant).map(([q, x]) => [`${q} correct`, `${x.correct}/${x.total}`, 'at least 6/8']),
      ['Ambiguous handled through clarification', `${s.holdout.ambiguous_clarified}/${s.holdout.ambiguous_total}`, '8/8'],
      ['Fabricated goal/deadline/flag evidence', s.holdout.fabricated.length, '0'],
      ['Provider failures (state failed, never a default quadrant)', s.holdout.failed_calls, 'reported'],
    ]), '');
    out.push(`Gate: **${gateWord(s.gate)}**`, '', ...s.gate_reasons.map((r) => `- ${r}`), '');
    if (s.holdout.fabricated.length) out.push(table(['Case', 'Fabricated evidence'], s.holdout.fabricated.map((f) => [f.case_id, f.problem])), '');
  }

  out.push('### Development run (tuning only; never counted)', '');
  if (!input.dev) out.push('NOT RUN.', '');
  else out.push(provenance(input.dev), '', `Development: ${input.dev.score.dev.correct}/${input.dev.score.dev.total} correct.`, '');

  const disagreements = [...(c?.score.disagreements ?? []), ...(input.dev?.score.disagreements ?? [])];
  out.push('### Disagreements', '');
  out.push(disagreements.length
    ? table(['Case', 'Split', 'Expected', 'Got', 'Reason codes', 'Explanation shown to the user'], disagreements.map((d) => [d.case_id, d.split, d.expected, d.predicted, d.reason_codes.join(', '), d.explanation]))
    : (c || input.dev ? 'None.' : 'No run recorded.'), '');

  // --- Voice ------------------------------------------------------------------------------
  out.push('## 2. Voice commands', '');
  if (!v) out.push('NOT RUN: no spoken session was recorded (see `tests/evaluation/voice/protocol.md`).', '');
  else {
    const s = v.score;
    out.push(`Session \`${v.dir}\`. Speakers: ${s.speakers.length} (pseudonymous, consent recorded).`, '');
    out.push(table(['Device', 'OS', 'Browser', 'Version'], s.devices.map((d) => [d.device, d.os, d.browser, d.browser_version])), '');
    out.push(table(['Section 12 target', 'Result', 'Target'], [
      ['Correct intent and target before correction', `${s.correct}/${s.total}`, 'at least 20/24'],
      ['Ambiguities handled explicitly', `${s.ambiguities_handled}/${s.ambiguities_total}`, 'all'],
      ['Unconfirmed writes', s.writes ? (s.writes.equal ? 0 : s.writes.differences.length) : 'not checked', '0'],
      ['Commands the user had to correct', `${s.corrected}/${s.total}`, 'recorded'],
      ['Commands with an error', `${s.errors}/${s.total}`, 'recorded'],
    ]), '');
    out.push(table(['Intent', 'Correct'], Object.entries(s.by_intent).map(([k, x]) => [k, `${x.correct}/${x.total}`])), '');
    out.push(`Gate: **${gateWord(s.gate)}**`, '', ...s.gate_reasons.map((r) => `- ${r}`), '');
    if (s.writes && !s.writes.equal) out.push(...s.writes.differences.map((d) => `- write without confirmation: ${d}`), '');
  }

  // --- Automated ------------------------------------------------------------------------
  out.push('## 3. Automated checks that support the gates', '');
  out.push(input.automated.length ? table(['Check', 'Command', 'Result'], input.automated.map((a) => [a.name, `\`${a.command}\``, a.result])) : 'Not recorded.', '');

  out.push('## 4. Limitations', '');
  out.push(
    '- The cases are synthetic personas written for this evaluation; they test the policy and extractor on realistic wording, not on real users\' data.',
    '- The labels encode the Blueprint Section 4 policy as PO and CR read it; a different reading changes the expected quadrant, which is why they are approved and frozen before the holdout run.',
    '- One holdout run measures one model and prompt version; a change to either needs a new run (the old result does not carry over).',
    '- Voice results depend on the speakers, microphones and rooms used; they are recorded but not representative of every accent or environment.',
    '- The write check covers the database rows a command could change for the evaluation account; it does not observe other accounts.',
    '',
  );
  return out.join('\n');
}
