import { describe, expect, it } from 'vitest';
import {
  filterMatrix,
  isClarification,
  partitionMatrix,
  QUADRANT_LABELS,
  type MatrixTaskDetail,
} from '../../apps/web/src/features/matrix/model';

function detail(
  id: string,
  quadrant: MatrixTaskDetail['classification']['quadrant'],
  state: MatrixTaskDetail['classification']['state'] = 'classified',
  status: MatrixTaskDetail['task']['status'] = 'open',
): MatrixTaskDetail {
  return {
    task: { id, version: 1, title: `Task ${id}`, notes: '', duration_minutes: null, due_at: null, goal_id: null, consequence: null, list_id: 'inbox', status, classification_status: state },
    classification: {
      task_id: id,
      important: quadrant ? quadrant === 'Q1' || quadrant === 'Q2' : null,
      urgent: quadrant ? quadrant === 'Q1' || quadrant === 'Q3' : null,
      quadrant,
      state,
      source: 'manual',
      explanation: '',
      reason_codes: [],
      evidence_refs: [],
      policy_version: null,
      model_id: null,
      classified_at: state === 'classified' ? '2026-12-08T10:00:00Z' : null,
      important_lock: state === 'classified',
      urgent_lock: state === 'classified',
      stale: false,
      evidence: null,
    },
    block: null,
  };
}

describe('DC-013 matrix grouping', () => {
  it('places each classified fixture exactly once and keeps clarification separate', () => {
    const items = [
      detail('q1', 'Q1'),
      detail('q2', 'Q2'),
      detail('q3', 'Q3'),
      detail('q4', 'Q4'),
      detail('unknown', null, 'needs_clarification'),
    ];
    const partition = partitionMatrix(items);
    expect(partition.quadrants.Q1).toHaveLength(1);
    expect(partition.quadrants.Q2).toHaveLength(1);
    expect(partition.quadrants.Q3).toHaveLength(1);
    expect(partition.quadrants.Q4).toHaveLength(1);
    expect(partition.clarification.map((item) => item.task.id)).toEqual(['unknown']);
  });

  it('never treats an unknown priority as Q4', () => {
    const unknown = detail('unknown', null, 'manual_required');
    expect(isClarification(unknown)).toBe(true);
    expect(partitionMatrix([unknown]).quadrants.Q4).toEqual([]);
  });

  it('filters by status, quadrant and search text', () => {
    const items = [
      detail('q1', 'Q1', 'classified', 'open'),
      detail('q2', 'Q2', 'classified', 'completed'),
      detail('unknown', null, 'needs_clarification', 'open'),
    ];
    expect(filterMatrix(items, 'open', 'all', '').map((item) => item.task.id)).toEqual(['q1', 'unknown']);
    expect(filterMatrix(items, 'all', 'Q2', '').map((item) => item.task.id)).toEqual(['q2']);
    expect(filterMatrix(items, 'all', 'all', 'unknown')).toEqual([items[2]]);
  });

  it('uses text labels for every quadrant', () => {
    expect(QUADRANT_LABELS).toEqual({
      Q1: 'Q1 Do first',
      Q2: 'Q2 Schedule',
      Q3: 'Q3 Handle quickly',
      Q4: 'Q4 Consider later',
    });
  });
});
