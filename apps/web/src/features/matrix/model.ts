export type Quadrant = 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type TaskStatus = 'open' | 'completed';

export interface MatrixClassification {
  task_id: string;
  important: boolean | null;
  urgent: boolean | null;
  quadrant: Quadrant | null;
  state: 'manual_required' | 'pending' | 'classified' | 'needs_clarification' | 'failed';
  source: 'manual' | 'evidence_policy' | null;
  explanation: string;
  reason_codes: string[];
  evidence_refs: unknown[];
  policy_version: string | null;
  model_id: string | null;
  classified_at: string | null;
  important_lock: boolean;
  urgent_lock: boolean;
  stale: boolean;
  evidence: unknown | null;
}

export interface MatrixTaskDetail {
  task: {
    id: string;
    version: number;
    title: string;
    notes: string;
    duration_minutes: number | null;
    due_at: string | null;
    goal_id: string | null;
    consequence: string | null;
    list_id: string;
    status: TaskStatus;
    classification_status: MatrixClassification['state'];
  };
  classification: MatrixClassification;
  block: unknown | null;
}

export const QUADRANT_LABELS: Record<Quadrant, string> = {
  Q1: 'Q1 Do first',
  Q2: 'Q2 Schedule',
  Q3: 'Q3 Handle quickly',
  Q4: 'Q4 Consider later',
};

export const QUADRANTS: readonly Quadrant[] = ['Q1', 'Q2', 'Q3', 'Q4'];

export function isClarification(detail: MatrixTaskDetail): boolean {
  return detail.classification.state !== 'classified';
}

export function partitionMatrix(items: readonly MatrixTaskDetail[]) {
  const quadrants: Record<Quadrant, MatrixTaskDetail[]> = { Q1: [], Q2: [], Q3: [], Q4: [] };
  const clarification: MatrixTaskDetail[] = [];
  for (const item of items) {
    const quadrant = item.classification.quadrant;
    if (quadrant && item.classification.state === 'classified') quadrants[quadrant].push(item);
    else clarification.push(item);
  }
  return { quadrants, clarification };
}

export function filterMatrix(
  items: readonly MatrixTaskDetail[],
  status: 'all' | TaskStatus,
  quadrant: 'all' | Quadrant,
  search: string,
) {
  const query = search.trim().toLowerCase();
  return items.filter((item) => {
    if (status !== 'all' && item.task.status !== status) return false;
    if (quadrant !== 'all') {
      if (quadrant === 'Q1' && item.classification.quadrant !== 'Q1') return false;
      if (quadrant !== 'Q1' && item.classification.quadrant !== quadrant) return false;
    }
    if (query && !`${item.task.title} ${item.task.notes}`.toLowerCase().includes(query)) return false;
    return true;
  });
}
