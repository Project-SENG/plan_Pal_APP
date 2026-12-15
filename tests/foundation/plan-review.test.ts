import { describe, expect, it } from 'vitest';
import type { Block } from '../../apps/web/src/features/planner/model';
import {
  applyProblem, changeRows, changeSummary, isProposal, newApplyKey, rangeFor, readableReason, readableWarnings, unplacedHelp, type Placement,
} from '../../apps/web/src/features/plan/review';

const tz = 'Europe/Istanbul';
const placement = (id: string, start_at: string, end_at: string): Placement => ({ id, task_id: id, start_at, end_at, explanation: 'Q1: earliest available 30-minute slot.' });
const block = (id: string, task_id: string, start_at: string, end_at: string): Block => ({ id, version: 1, task_id, start_at, end_at, source: 'auto', locked: false });
const api = (code: string, status = 409) => ({ status, code, detail: 'x', message: 'The request could not be completed.' });

describe('plan review', () => {
  it('turns the range choice into week bounds in the profile time zone, at most 14 days', () => {
    expect(rangeFor('this', '2026-12-16', tz)).toEqual({ from: '2026-12-13T21:00:00.000Z', to: '2026-12-20T21:00:00.000Z' });
    expect(rangeFor('next', '2026-12-16', tz)).toEqual({ from: '2026-12-20T21:00:00.000Z', to: '2026-12-27T21:00:00.000Z' });
    expect(rangeFor('two', '2026-12-16', tz)).toEqual({ from: '2026-12-13T21:00:00.000Z', to: '2026-12-27T21:00:00.000Z' });
  });

  it('names the quadrant in the placement reason', () => {
    expect(readableReason('Q1: earliest available 30-minute slot within the deadline.')).toBe('Q1 Do first: earliest available 30-minute slot within the deadline.');
    expect(readableReason('Something else.')).toBe('Something else.');
  });

  it('shows each change exactly: a new block or a move from the saved one', () => {
    const rows = changeRows([placement('a', '2026-12-14T07:00:00.000000Z', '2026-12-14T07:30:00.000000Z'), placement('b', '2026-12-14T08:00:00.000000Z', '2026-12-14T08:30:00.000000Z')],
      [block('old', 'b', '2026-12-15T07:00:00.000Z', '2026-12-15T07:30:00.000Z')]);
    expect(rows.map((r) => [r.placement.id, r.kind, r.previous?.id ?? null])).toEqual([['a', 'add', null], ['b', 'move', 'old']]);
    expect(changeSummary(rows, new Set(['a', 'b']))).toBe('Apply will add 1 block and move 1 block. Nothing else changes.');
    expect(changeSummary(rows, new Set(['a']))).toBe('Apply will add 1 block. 1 not selected will stay as they are. Nothing else changes.');
    expect(changeSummary(rows, new Set())).toBe('Nothing is selected. Applying would change nothing.');
  });

  it('gives a plain fix for every unplaced reason, never an upgrade', () => {
    const reasons = ['no_availability', 'insufficient_contiguous_time', 'deadline_infeasible', 'missing_duration', 'needs_clarification', 'excluded_quadrant'] as const;
    for (const reason of reasons) {
      const help = unplacedHelp({ task_id: 't1', reason, explanation: 'x' }, 'Q3');
      expect(help.label.length).toBeGreaterThan(0);
      expect(JSON.stringify(help)).not.toMatch(/upgrade|paid|\bAI\b/i);
    }
    expect(unplacedHelp({ task_id: 't1', reason: 'missing_duration', explanation: 'x' }, null).fix).toEqual({ text: 'Set a duration', to: '/tasks/t1' });
    expect(unplacedHelp({ task_id: 't1', reason: 'excluded_quadrant', explanation: 'x' }, 'Q4').fix).toEqual({ text: 'Include Q4 and generate again', include: 'Q4' });
  });

  it('replaces raw ids in warnings with task titles', () => {
    const titles = (id: string) => ({ t1: 'Write report' }[id] ?? 'Task not found');
    expect(readableWarnings(['Kept locked or manual block b1 for task t1.', 'Replace block b2 for task t2 only if selected.', 'Other.'], titles))
      .toEqual(['"Write report" keeps its block because you set or locked it.', 'Other.']);
  });

  it('says nothing was saved when a proposal is stale, and offers a new plan', () => {
    for (const code of ['STALE_PROPOSAL', 'EXPIRED_PROPOSAL', 'VERSION_CONFLICT', 'TIME_CONFLICT', 'NOT_FOUND']) {
      const problem = applyProblem(api(code, code === 'NOT_FOUND' ? 404 : 409));
      expect(problem.regenerate).toBe(true);
      expect(problem.message).toContain('Nothing was saved');
    }
    expect(applyProblem(new TypeError('Failed to fetch')).message).toContain('never applied twice');
    expect(applyProblem(new TypeError('Failed to fetch'), 'generate').message).toContain('Nothing was changed');
    expect(applyProblem(new Error('Your session has expired. Please sign in again.')).message).toBe('Your session has expired. Please sign in again.');
  });

  it('recognises a proposal and makes contract-valid idempotency keys', () => {
    expect(isProposal({ id: 'p', placements: [], unplaced: [] })).toBe(true);
    expect(isProposal({ job_id: 'j' })).toBe(false);
    const key = newApplyKey();
    expect(key).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
    expect(newApplyKey()).not.toBe(key);
  });
});
