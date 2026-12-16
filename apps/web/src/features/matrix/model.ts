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

export const QUADRANT_MEANINGS: Record<Quadrant, string> = {
  Q1: 'Urgent and important',
  Q2: 'Important, not urgent',
  Q3: 'Urgent, not important',
  Q4: 'Neither urgent nor important',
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
    if (quadrant !== 'all' && item.classification.quadrant !== quadrant) return false;
    if (query && !`${item.task.title} ${item.task.notes}`.toLowerCase().includes(query)) return false;
    return true;
  });
}

/** The part of a classification a priority change can alter. */
export interface PriorityState {
  important: boolean | null;
  urgent: boolean | null;
  important_lock: boolean;
  urgent_lock: boolean;
}

export function priorityState(classification: MatrixClassification): PriorityState {
  const { important, urgent, important_lock, urgent_lock } = classification;
  return { important, urgent, important_lock, urgent_lock };
}

/**
 * PATCH /tasks/{id}/priority body (without expected_version) that puts a task
 * back the way it was. Per dimension, independently:
 *  - it was locked by the user -> set that value again (a value locks it);
 *  - it was automatic         -> `<dimension>_lock: false` (the policy decides again).
 * So undoing a move never turns an automatic result into a manual one.
 */
export function undoPriorityBody(previous: PriorityState) {
  const body: {
    important?: boolean; urgent?: boolean; important_lock?: false; urgent_lock?: false;
  } = {};
  if (previous.important_lock && previous.important !== null) body.important = previous.important;
  else body.important_lock = false;
  if (previous.urgent_lock && previous.urgent !== null) body.urgent = previous.urgent;
  else body.urgent_lock = false;
  return body;
}
