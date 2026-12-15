// Pure plan-review logic (DC-019): no DOM, no React, so it is unit-testable in Node.
import { QUADRANT_LABELS, type Quadrant } from '../matrix/model';
import type { Block } from '../planner/model';
import { addDays, localClock, mondayOf, stampLabel, weekBounds } from '../planner/time';

export interface Placement { id: string; task_id: string; start_at: string; end_at: string; explanation: string }
export type UnplacedReason = 'no_availability' | 'insufficient_contiguous_time' | 'deadline_infeasible' | 'missing_duration' | 'needs_clarification' | 'excluded_quadrant';
export interface Unplaced { task_id: string; reason: UnplacedReason; explanation: string }
export interface Proposal {
  id: string; version: number; placements: Placement[]; unchanged_blocks: Block[]; unplaced: Unplaced[]; warnings: string[]; expires_at: string;
}
export interface AppliedPlan { proposal_id: string; blocks: Block[]; schedule_version: number }

export type RangeChoice = 'this' | 'next' | 'two';
export const RANGE_LABELS: Record<RangeChoice, string> = { this: 'Rest of this week', next: 'Next week', two: 'This week and next week' };

/** UTC bounds for the chosen range, in the profile time zone. The planner never places a block before now. */
export function rangeFor(choice: RangeChoice, today: string, timezone: string): { from: string; to: string } {
  const monday = mondayOf(today);
  if (choice === 'next') return weekBounds(addDays(monday, 7), timezone);
  const week = weekBounds(monday, timezone);
  return choice === 'this' ? week : { from: week.from, to: weekBounds(addDays(monday, 7), timezone).to };
}

/** "Q1: earliest available 30-minute slot." → "Q1 Do first: earliest available 30-minute slot." */
export function readableReason(explanation: string): string {
  const match = /^(Q[1-4]): (.*)$/.exec(explanation);
  return match ? `${QUADRANT_LABELS[match[1] as Quadrant]}: ${match[2]}` : explanation;
}

export interface UnplacedHelp { label: string; fix: { text: string; to: string } | { text: string; include: 'Q3' | 'Q4' | null } | null }

/** What each unplaced reason means and the plain fix. None of these is an upgrade. */
export function unplacedHelp(item: Unplaced, quadrant: Quadrant | null): UnplacedHelp {
  switch (item.reason) {
    case 'missing_duration': return { label: 'No duration yet', fix: { text: 'Set a duration', to: `/tasks/${item.task_id}` } };
    case 'needs_clarification': return { label: 'No priority yet', fix: { text: 'Set the priority', to: '/matrix' } };
    case 'excluded_quadrant': return { label: `Left out: ${quadrant ? QUADRANT_LABELS[quadrant] : 'quadrant'} is not included`, fix: { text: `Include ${quadrant ?? 'it'} and generate again`, include: quadrant === 'Q3' || quadrant === 'Q4' ? quadrant : null } };
    case 'no_availability': return { label: 'No availability in this range', fix: { text: 'Add availability', to: '/schedule' } };
    case 'insufficient_contiguous_time': return { label: 'No free slot long enough', fix: { text: 'Add or extend availability', to: '/schedule' } };
    case 'deadline_infeasible': return { label: 'No free slot before the deadline', fix: { text: 'Review the task', to: `/tasks/${item.task_id}` } };
  }
}

export interface ChangeRow { placement: Placement; kind: 'add' | 'move'; previous: Block | null }

/** Every proposed placement with the exact change it makes: a new block, or a move of an existing one. */
export function changeRows(placements: readonly Placement[], existing: readonly Block[]): ChangeRow[] {
  const byTask = new Map(existing.map((block) => [block.task_id, block]));
  return placements.map((placement) => {
    const previous = byTask.get(placement.task_id) ?? null;
    return { placement, kind: previous ? 'move' : 'add', previous };
  });
}

export function changeSummary(rows: readonly ChangeRow[], selected: ReadonlySet<string>): string {
  const chosen = rows.filter((row) => selected.has(row.placement.id));
  const add = chosen.filter((row) => row.kind === 'add').length;
  const move = chosen.length - add;
  if (chosen.length === 0) return 'Nothing is selected. Applying would change nothing.';
  const parts = [add && `add ${add} ${add === 1 ? 'block' : 'blocks'}`, move && `move ${move} ${move === 1 ? 'block' : 'blocks'}`].filter(Boolean);
  const left = rows.length - chosen.length;
  return `Apply will ${parts.join(' and ')}.${left ? ` ${left} not selected will stay as they are.` : ''} Nothing else changes.`;
}

/** Server warnings carry raw ids; show task titles instead. Unknown warnings are shown as they are. */
export function readableWarnings(warnings: readonly string[], titleOf: (taskId: string) => string): string[] {
  return warnings.flatMap((warning) => {
    const kept = /^Kept locked or manual block \S+ for task (\S+)\.$/.exec(warning);
    if (kept) return [`"${titleOf(kept[1]!)}" keeps its block because you set or locked it.`];
    if (/^Replace block \S+ for task \S+ only if selected\.$/.test(warning)) return []; // shown on the move row itself
    return [warning];
  });
}

export const slotLabel = (item: { start_at: string; end_at: string }, timezone: string) => `${stampLabel(item.start_at, timezone)}–${localClock(item.end_at, timezone)}`;

export interface ApplyProblem { message: string; regenerate: boolean }

/** A readable reason a generate or apply failed. `regenerate` means the proposal is no longer usable. */
export function applyProblem(error: unknown, step: 'generate' | 'apply' = 'apply'): ApplyProblem {
  const e = error as { status?: number; code?: string | null } | null;
  const unchanged = 'Nothing was saved and your schedule is as it was.';
  switch (e?.code) {
    case 'STALE_PROPOSAL': return { message: `Your tasks, availability or schedule changed after this plan was made. ${unchanged} Generate a new plan.`, regenerate: true };
    case 'EXPIRED_PROPOSAL': return { message: `This plan expired. ${unchanged} Generate a new plan.`, regenerate: true };
    case 'VERSION_CONFLICT': return { message: `This plan was already changed elsewhere. ${unchanged} Generate a new plan.`, regenerate: true };
    case 'TIME_CONFLICT': return { message: `A selected time is no longer free. ${unchanged} Generate a new plan.`, regenerate: true };
    case 'NOT_FOUND': return { message: `This plan no longer exists. ${unchanged} Generate a new plan.`, regenerate: true };
    case 'VALIDATION_ERROR': return { message: `The plan could not be applied as sent. ${unchanged} Generate a new plan.`, regenerate: true };
    default:
      if (typeof e?.status === 'number') return { message: `Something went wrong. ${unchanged} Try again.`, regenerate: false };
      if (!(error instanceof TypeError)) return { message: (error as Error | null)?.message ?? 'Something went wrong. Try again.', regenerate: false };
      if (step === 'generate') return { message: 'We could not reach the server. Nothing was changed. Try again.', regenerate: false };
      // No answer from the server: the outcome is unknown. Retrying reuses the same key, so it cannot apply twice.
      return { message: 'We could not confirm the result. Try again: the same plan is never applied twice.', regenerate: false };
  }
}

export function isProposal(value: unknown): value is Proposal {
  const v = value as Partial<Proposal> | null;
  return Boolean(v && typeof v.id === 'string' && Array.isArray(v.placements) && Array.isArray(v.unplaced));
}

export const newApplyKey = () => `apply-${crypto.randomUUID()}`;
