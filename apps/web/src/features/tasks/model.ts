import { wall } from '../command/draft';
import { localToUtc } from '../planner/time';
import type { MatrixTaskDetail } from '../matrix/model';
import type { Values } from './TaskFields';

export type Task = MatrixTaskDetail['task'];
export type List = { id: string; name: string; version: number; is_inbox: boolean; archived_at: string | null; sort_order: number };
export type Profile = { timezone: string; goals: { id: string; title: string; active: boolean }[] };
export const dimensions = ['important', 'urgent'] as const;

export function fields(task: Task | undefined, zone: string): Values {
  return { title: task?.title ?? '', notes: task?.notes ?? '', duration: String(task?.duration_minutes ?? ''),
    deadline: wall(task?.due_at, zone), consequence: task?.consequence ?? '', goal_id: task?.goal_id ?? '', list_id: task?.list_id ?? '' };
}

export function scheduleSearch(value: string, submit: (query: string) => void) {
  const timer = setTimeout(() => submit(value.trim()), 250);
  return () => clearTimeout(timer);
}

export function prepare(values: Values, base: Values, zone?: string) {
  const errors: Values = {};
  const body: Record<string, unknown> = {};
  const priority: Record<string, boolean> = {};
  const title = values.title?.trim();
  if (!title || title.length > 120) errors.title = 'Enter a title of 1–120 characters.';
  if (title !== base.title) body.title = title;
  if (values.notes !== base.notes) body.notes = values.notes;
  for (const key of ['goal_id', 'consequence', 'list_id']) {
    if (values[key] !== base[key]) body[key] = values[key] || null;
  }
  if (values.duration !== base.duration) {
    const n = Number(values.duration);
    if (values.duration && (!Number.isInteger(n) || n < 15 || n > 480)) errors.duration = 'Enter 15–480 whole minutes.';
    body.duration_minutes = values.duration ? n : null;
  }
  if (values.deadline !== base.deadline) {
    const time = values.deadline && zone ? localToUtc(values.deadline, zone) : null;
    if (values.deadline && !zone) errors.deadline = 'Profile not loaded. Try again before setting a deadline.';
    else if (time && !time.ok && time.error === 'ambiguous') errors.deadline = 'This time occurs twice in your profile timezone. Choose another time.';
    else if (values.deadline && !time?.ok) errors.deadline = 'Choose an unambiguous local time in your profile timezone.';
    body.due_at = time?.ok ? time.value : null;
  }
  for (const key of dimensions) {
    if (values[key] === 'auto') priority[key + '_lock'] = false;
    else if (values[key]) { priority[key] = values[key] === 'yes'; priority[key + '_lock'] = true; }
  }
  return { errors, body, priority };
}

// DC-011 embeds policy prompts in the explanation. Only submit known exact prompts:
// the API keeps open_questions private, including extraction-specific IDs.
const prompts = [
  ['importance.goal_or_responsibility', 'What goal or responsibility does this support?', 'Active goal title or none'],
  ['importance.consequence', 'What happens if you do not do this?', 'Important or not important'],
  ['importance.conflict', 'This task is described as optional or low impact, but it also looks important. Does it matter to you?', 'Important or not important'],
  ['urgency.deadline', 'Is there a date by which this must be done?', 'YYYY-MM-DD or none'],
  ['urgency.duration', 'How long will this take?', '15–480 minutes'],
  ['urgency.consequence_timing', 'By when do you need to act to avoid that consequence?', 'YYYY-MM-DD or none'],
  ['urgency.deadline_conflict', "The task's due date and the date in its description differ. Which one is correct?", 'YYYY-MM-DD'],
  ['urgency.conflict', 'The task says there is no time pressure, but it has a close deadline. Which is right?', 'Urgent or not urgent'],
  ['urgency.consequence_conflict', 'You said there is no time-sensitive consequence, but the task describes one. Which is right?', 'Urgent or not urgent'],
] as const;

export function questions(c?: MatrixTaskDetail['classification']) {
  const text = c?.state === 'needs_clarification' && !c.stale ? c.explanation.split('Questions: ').at(1) : '';
  return prompts.filter(([, prompt]) => text?.includes(prompt));
}
