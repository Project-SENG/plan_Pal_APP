/**
 * Native copies of the shared API shapes the screens read (packages/contracts,
 * DC-002). Only fields the native screens use are listed; the server's schema
 * stays the source of truth and every response is shape-checked in client.ts.
 */
export type Quadrant = 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type ClassificationState = 'manual_required' | 'pending' | 'classified' | 'needs_clarification' | 'failed';

export interface Task {
  id: string;
  owner_id: string;
  version: number;
  title: string;
  notes: string;
  duration_minutes: number | null;
  due_at: string | null;
  goal_id: string | null;
  consequence: string | null;
  list_id: string;
  status: 'open' | 'completed';
  classification_status: ClassificationState;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface TaskPage {
  items: Task[];
  nextCursor: string | null;
}

export interface Classification {
  task_id: string;
  important: boolean | null;
  urgent: boolean | null;
  quadrant: Quadrant | null;
  state: ClassificationState;
  explanation: string;
  stale: boolean;
  important_lock: boolean;
  urgent_lock: boolean;
}

export interface ScheduleBlock {
  id: string;
  owner_id: string;
  version: number;
  task_id: string;
  start_at: string;
  end_at: string;
  source: 'manual' | 'auto';
  locked: boolean;
}

export interface TaskDetail {
  task: Task;
  classification: Classification;
  block: ScheduleBlock | null;
}

export interface TaskQuery {
  status?: 'open' | 'completed';
  quadrant?: Quadrant;
  q?: string;
  list_id?: string;
  limit?: number;
  cursor?: string;
}

/** Fields the native forms can create or change today. */
export interface TaskInput {
  title: string;
  notes?: string;
  duration_minutes?: number | null;
}

export interface TaskPatchFields {
  title?: string;
  notes?: string;
  duration_minutes?: number | null;
  status?: 'open' | 'completed';
}

export interface ScheduleRange {
  from: string;
  to: string;
}

export interface SchedulePage {
  items: ScheduleBlock[];
  schedule_version: number;
}

export interface Placement {
  id: string;
  task_id: string;
  start_at: string;
  end_at: string;
  explanation: string;
}

export interface Unplaced {
  task_id: string;
  reason: string;
  explanation: string;
}

export interface PlanProposal {
  id: string;
  version: number;
  placements: Placement[];
  unplaced: Unplaced[];
  warnings: string[];
  expires_at: string;
}

export interface PlanRequest extends ScheduleRange {
  include_Q3: boolean;
  include_Q4: boolean;
}

export type CommandIntent =
  | 'create_task'
  | 'edit_task'
  | 'complete_task'
  | 'reopen_task'
  | 'schedule'
  | 'reschedule'
  | 'unschedule'
  | 'generate_plan';

export interface CommandCandidate {
  task_id: string;
  title: string;
  version: number;
}

export interface CommandQuestion {
  id: string;
  question: string;
}

/** What the assistant understood. Nothing has changed until it is confirmed. */
export interface CommandDraft {
  id: string;
  version: number;
  intent: CommandIntent | null;
  payload: Record<string, unknown> | null;
  candidates: CommandCandidate[];
  clarification_questions: CommandQuestion[];
  expires_at: string;
}

export type CommandResult =
  | { kind: 'task'; value: Task }
  | { kind: 'block'; value: ScheduleBlock }
  | { kind: 'plan'; value: PlanProposal }
  | { kind: 'unscheduled'; task_id: string };

export interface CommandPatchFields {
  edited_payload?: Record<string, unknown>;
  selected_task_id?: string;
}

/** One availability window: a UTC interval the planner may place tasks in (contract: Availability). */
export interface AvailabilityWindow {
  id: string;
  owner_id: string;
  version: number;
  start_at: string;
  end_at: string;
}

export interface AvailabilityInput {
  start_at: string;
  end_at: string;
}
