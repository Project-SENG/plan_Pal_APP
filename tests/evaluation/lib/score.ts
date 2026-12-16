/**
 * DC-025 scoring against Blueprint Section 12 (classification evaluation gate):
 *   - at least 28/32 exact-quadrant matches on the clear holdout,
 *   - at least 6/8 correct in each quadrant,
 *   - all 8 ambiguous holdout cases handled through clarification,
 *   - no fabricated goal/deadline evidence in any accepted (classified) result.
 * The gate is only ever PASS or FAIL for a complete, live holdout run on frozen labels.
 * Anything else is NOT_RUN, with the reasons, never an estimate.
 */
import type { CaseResult, RunInfo } from './classification-run.js';
import { QUADRANTS, type EvalCase, type Personas } from './dataset.js';

export const TARGETS = { clear_holdout: 28, clear_holdout_total: 32, per_quadrant: 6, per_quadrant_total: 8, ambiguous_total: 8, fabricated: 0 } as const;

export interface Fabrication { case_id: string; problem: string }

/** Independent re-check of DC-009 verification: every accepted evidence value must point at the task's own words. */
export function fabricationProblems(result: CaseResult, c: EvalCase, personas: Personas): Fabrication[] {
  if (result.state !== 'classified' || !result.evidence) return [];
  const out: Fabrication[] = [];
  const add = (problem: string) => out.push({ case_id: result.case_id, problem });
  const text = { title: c.task.title, notes: c.task.notes ?? '', consequence: c.task.consequence ?? '' };
  const inText = (span: { field: keyof typeof text; text: string }) => text[span.field]?.includes(span.text) && span.text.trim().length > 0;
  const goals = new Set(personas.personas[c.persona]!.goals.map((g) => g.id));
  const trace = result.trace;

  for (const m of result.evidence.goal_matches) {
    if (!goals.has(m.goal_id)) add(`goal ${m.goal_id} is not one of the persona's goals`);
    const t = trace?.goalMatches.find((g) => g.goalId === m.goal_id);
    if (!t) add(`goal match ${m.goal_id} has no verified span`);
    else if (!inText(t.evidence)) add(`goal match ${m.goal_id} cites words that are not in the task`);
  }
  if (result.evidence.deadline_candidate !== null) {
    if (!trace?.deadline) add('deadline without a verified date span');
    else if (!inText(trace.deadline.evidence)) add('deadline cites words that are not in the task');
  }
  for (const flag of ['critical_obligation', 'explicit_low_impact', 'time_sensitive_consequence'] as const) {
    const value = result.evidence[flag];
    if (value.value === true) {
      const spans = trace?.flags[flag].evidence ?? [];
      if (!spans.length) add(`${flag}=true without a verified span`);
      for (const s of spans) if (!inText(s)) add(`${flag} cites words that are not in the task`);
    }
  }
  return out;
}

export interface Score {
  gate: 'PASS' | 'FAIL' | 'NOT_RUN';
  gate_reasons: string[];
  holdout: {
    results: number;
    clear_exact: number;
    clear_total: number;
    per_quadrant: Record<string, { correct: number; total: number }>;
    ambiguous_clarified: number;
    ambiguous_total: number;
    failed_calls: number;
    fabricated: Fabrication[];
  };
  dev: { results: number; correct: number; total: number };
  disagreements: { case_id: string; split: string; expected: string; predicted: string; explanation: string; reason_codes: string[] }[];
}

export function score(results: CaseResult[], cases: EvalCase[], personas: Personas, run: RunInfo): Score {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const holdout = results.filter((r) => r.split === 'holdout');
  const clear = holdout.filter((r) => r.kind === 'clear');
  const ambiguous = holdout.filter((r) => r.kind === 'ambiguous');
  const per_quadrant = Object.fromEntries(QUADRANTS.map((q) => {
    const rows = clear.filter((r) => r.expected === q);
    return [q, { correct: rows.filter((r) => r.correct).length, total: rows.length }];
  }));
  const fabricated = results.flatMap((r) => fabricationProblems(r, byId.get(r.case_id)!, personas));
  const dev = results.filter((r) => r.split === 'dev');

  const s: Score = {
    gate: 'NOT_RUN', gate_reasons: [],
    holdout: {
      results: holdout.length,
      clear_exact: clear.filter((r) => r.correct).length,
      clear_total: clear.length,
      per_quadrant,
      ambiguous_clarified: ambiguous.filter((r) => r.predicted === 'clarify').length,
      ambiguous_total: ambiguous.length,
      failed_calls: holdout.filter((r) => r.predicted === 'failed').length,
      fabricated: fabricated.filter((f) => byId.get(f.case_id)!.split === 'holdout'),
    },
    dev: { results: dev.length, correct: dev.filter((r) => r.correct).length, total: dev.length },
    disagreements: results.filter((r) => !r.correct).map((r) => ({
      case_id: r.case_id, split: r.split, expected: r.expected, predicted: r.predicted, explanation: r.explanation, reason_codes: r.reason_codes,
    })),
  };

  // --- Can this run decide the gate at all? -------------------------------------------------
  const notRun: string[] = [];
  if (!run.live) notRun.push(`mode is "${run.mode}": only a live model run can count (no mocked result counts as live)`);
  if (!run.labels_frozen) notRun.push(...run.label_problems.map((p) => `labels not frozen: ${p}`));
  if (holdout.length !== 40) notRun.push(`holdout has ${holdout.length} results, 40 are needed`);
  if (holdout.some((r) => r.expected_source !== 'approved')) notRun.push('some holdout results were scored against proposed (unapproved) labels');
  // An infrastructure failure (rate limit, timeout, 5xx) says nothing about the product: the run is incomplete.
  const transient = holdout.filter((r) => r.predicted === 'failed' && r.failure?.retryable);
  if (transient.length) notRun.push(`${transient.length} holdout call(s) still failed with a retryable provider error (${transient.map((r) => r.case_id).join(', ')}): rerun the whole holdout; keep this run as evidence`);
  if (notRun.length) { s.gate_reasons = notRun; return s; }

  // --- Targets -------------------------------------------------------------------------------
  const fails: string[] = [];
  if (s.holdout.clear_exact < TARGETS.clear_holdout) fails.push(`clear holdout ${s.holdout.clear_exact}/32, target at least 28/32`);
  for (const q of QUADRANTS) {
    if (per_quadrant[q]!.correct < TARGETS.per_quadrant) fails.push(`${q} ${per_quadrant[q]!.correct}/8, target at least 6/8`);
  }
  if (s.holdout.ambiguous_clarified < TARGETS.ambiguous_total) fails.push(`ambiguous handled through clarification ${s.holdout.ambiguous_clarified}/8, target 8/8`);
  if (s.holdout.fabricated.length) fails.push(`${s.holdout.fabricated.length} fabricated evidence value(s), target 0`);
  s.gate = fails.length ? 'FAIL' : 'PASS';
  s.gate_reasons = fails.length ? fails : ['all Section 12 classification targets met on the frozen holdout'];
  return s;
}
