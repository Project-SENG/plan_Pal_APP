/**
 * DC-025 pre-run label reachability (diagnostic, never a result).
 *
 * For each case, `classification/reference-extractions.json` holds what an IDEAL model should quote
 * (the DC-009 model-output format). It is sent through the REAL DC-009 adapter (quote verification,
 * goal support, flag vocabulary, deadline relation, date resolution) and the REAL DC-011 policy.
 *
 * A label that is not reached even with ideal quotes means the shipped verifier/policy cannot produce it
 * for that wording: either the label (or case) is wrong, or the product is stricter than Section 4.
 * PO/CR decide which, BEFORE the labels are frozen. These results are never counted as live, never
 * scored against the gate, and must not be used to tune prompts (they are not model output).
 */
import { classifyEvidence, DEFAULT_LIMITS } from '../../../apps/api/src/modules/classification/index.js';
import type { AdapterResult, ClassifyInput, Rejection } from '../../../apps/api/src/modules/classification/types.js';
import { runCase, type Predicted } from './classification-run.js';
import { expectedLabel, type Dataset, type Label, type Personas } from './dataset.js';

export interface ReferenceExtractions { outputs: Record<string, unknown> }

export interface ReachRow {
  case_id: string;
  split: 'dev' | 'holdout';
  kind: 'clear' | 'ambiguous';
  expected: Label;
  reached: boolean;
  predicted: Predicted;
  reason_codes: string[];
  rejected: Rejection[];
  questions: string[];
  why: string[];
}

/** Plain-language cause of a miss, from what the real adapter and policy reported. */
export function explainMiss(row: Pick<ReachRow, 'rejected' | 'questions' | 'reason_codes' | 'predicted' | 'expected'>): string[] {
  const why = new Set<string>();
  for (const r of row.rejected) {
    if (r.reason === 'goal_not_supported') why.add('goal match rejected: the text shares fewer than 2 meaningful words with the goal');
    else if (r.reason === 'flag_not_supported') why.add(`${r.field} phrase not in the verifier's wording list (${r.detail.match(/^"([^"]*)"/)?.[1] ?? ''})`);
    else if (r.reason === 'quote_not_found') why.add('REFERENCE ERROR: the reference quote is not in the task text');
    else why.add(`${r.field}: ${r.reason}`);
  }
  for (const q of row.questions) {
    if (/seems to belong to something else/.test(q)) why.add('date read as another subject\'s event ("… closes/ends <date>"), not the task deadline');
    else if (/^Is ".*" the deadline/.test(q)) why.add('date has no deadline cue ("by", "due", "deadline")');
    else if (/says not to do something/.test(q)) why.add('"if it is not … by <date>" read as a negated action');
    else if (/^Which date do you mean/.test(q)) why.add('date phrase cannot be resolved to one date');
  }
  if (!why.size && row.predicted !== row.expected) {
    why.add(row.expected === 'clarify' ? 'the policy decided both dimensions: the case is not ambiguous under the shipped rules' : `policy result: ${row.reason_codes.join(', ')}`);
  }
  return [...why];
}

export async function reachability(dataset: Dataset, personas: Personas, refs: ReferenceExtractions): Promise<ReachRow[]> {
  const rows: ReachRow[] = [];
  for (const c of dataset.cases) {
    const output = refs.outputs[c.id];
    if (!output) throw new Error(`no reference extraction for ${c.id}`);
    let adapter: AdapterResult | null = null;
    const provider = { call: async () => ({ kind: 'output' as const, text: JSON.stringify(output), responseId: null }) };
    const extract = async (input: ClassifyInput) => (adapter = await classifyEvidence(input, { provider, config: { model: 'reference-extraction', ...DEFAULT_LIMITS } }));
    const r = await runCase(c, personas, extract);
    const rejected = adapter && 'rejected' in adapter ? (adapter as { rejected: Rejection[] }).rejected : [];
    const row: ReachRow = {
      case_id: c.id, split: c.split, kind: c.kind, expected: expectedLabel(c).label, reached: r.correct, predicted: r.predicted,
      reason_codes: r.reason_codes, rejected, questions: [...r.questions, ...r.follow_up_questions], why: [],
    };
    row.why = row.reached ? [] : explainMiss(row);
    rows.push(row);
  }
  return rows;
}

export function reachabilitySummary(rows: ReachRow[]) {
  const holdoutClear = rows.filter((r) => r.split === 'holdout' && r.kind === 'clear');
  const causes = new Map<string, string[]>();
  for (const r of rows) for (const w of r.why) { const k = w.replace(/ \([^)]*\)$/, ''); causes.set(k, [...(causes.get(k) ?? []), r.case_id]); }
  return {
    reached: rows.filter((r) => r.reached).length,
    total: rows.length,
    holdout_clear_reachable: holdoutClear.filter((r) => r.reached).length,
    holdout_clear_total: holdoutClear.length,
    per_quadrant: Object.fromEntries(['Q1', 'Q2', 'Q3', 'Q4'].map((q) => {
      const x = holdoutClear.filter((r) => r.expected === q);
      return [q, { reachable: x.filter((r) => r.reached).length, total: x.length }];
    })),
    ambiguous_reachable: rows.filter((r) => r.split === 'holdout' && r.kind === 'ambiguous' && r.reached).length,
    causes: [...causes.entries()].sort((a, b) => b[1].length - a[1].length).map(([cause, cases]) => ({ cause, cases })),
  };
}
