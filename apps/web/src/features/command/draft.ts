import { localClock, localDate, localToUtc } from '../planner/time';
import type { Block, PlannerTask } from '../planner/model';

export const actions = {
  create_task: 'Create task', edit_task: 'Edit task', complete_task: 'Complete task',
  reopen_task: 'Reopen task', schedule: 'Schedule task', reschedule: 'Move scheduled task',
  unschedule: 'Remove from schedule', generate_plan: 'Generate plan',
};

type Fields = { title?: string; notes?: string; due_at?: string | null; duration_minutes?: number | null };
type Payload = Fields & {
  task_id?: string; block_id?: string; changes?: Fields; start_at?: string; end_at?: string;
  from?: string; to?: string; include_Q3?: boolean; include_Q4?: boolean; late_acknowledged?: boolean;
};
export type Draft = {
  id: string; version: number; intent: keyof typeof actions | null; payload: Payload | null;
  candidates: { task_id: string; version: number; title: string }[];
  clarification_questions: { id: string; question: string }[];
};
export type Detail = { task: PlannerTask & { notes?: string; list_id?: string }; block: Block | null };
/** `lists` maps list IDs to names, loaded only when duplicates must be told apart. */
export type Review = { draft: Draft; zone: string; details: Detail[]; scheduleVersion?: number; lists?: Record<string, string> };

export function stage(draft: Draft) {
  if (!draft.intent || (!draft.payload && !draft.candidates.length)) return 'rewrite';
  if (draft.candidates.length || draft.clarification_questions.length) return 'clarify';
  return 'preview';
}

export function wall(value: string | null | undefined, zone: string) {
  return value ? localDate(value, zone) + 'T' + localClock(value, zone) : '';
}

function instant(value: string, zone: string) {
  const time = localToUtc(value, zone);
  if (!time.ok) throw new Error('Choose a valid, unambiguous local time in ' + zone + '.');
  return time.value;
}

// A PATCH replaces the entire action. Keep target versions and untouched values,
// including explicit nulls and deadline seconds that a minute input cannot show.
export function replacement(review: Review, detail: Detail | undefined, form: FormData) {
  const { draft, zone } = review;
  const { intent, payload } = draft;
  const read = (name: string) => String(form.get(name) ?? '');
  const target = detail && {
    task_id: detail.task.id, expected_task_version: detail.task.version,
  };
  if (intent === 'create_task' || intent === 'edit_task') {
    const fields: Fields = { ...(intent === 'edit_task' ? payload?.changes : payload) };
    const base = { ...detail?.task, ...fields };
    const title = read('title').trim();
    if (!title) throw new Error('Enter a title.');
    if (title !== base.title) fields.title = title;
    if (read('notes') !== (base.notes ?? '')) fields.notes = read('notes');
    const minutes = read('duration') ? Number(read('duration')) : null;
    if (minutes !== (base.duration_minutes ?? null)) fields.duration_minutes = minutes;
    if (read('deadline') !== wall(base.due_at, zone)) {
      fields.due_at = read('deadline') ? instant(read('deadline'), zone) : null;
    }
    if (intent === 'create_task') return fields;
    if (!Object.keys(fields).length) throw new Error('Change at least one task field.');
    return { ...(payload ?? target), changes: fields };
  }
  if (intent === 'schedule' || intent === 'reschedule') {
    const start_at = instant(read('start'), zone);
    const end_at = instant(read('end'), zone);
    if (end_at <= start_at) throw new Error('End must be after start.');
    const block = detail?.block;
    if (!payload && intent === 'reschedule' && !block) throw new Error('Choose a scheduled task.');
    const identity = intent === 'schedule' ? target : {
      block_id: block?.id, expected_block_version: block?.version, expected_task_version: detail?.task.version,
    };
    return { ...(payload ?? { ...identity, expected_schedule_version: review.scheduleVersion }),
      start_at, end_at, late_acknowledged: form.has('late') };
  }
  return undefined;
}
