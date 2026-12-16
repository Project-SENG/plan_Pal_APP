/**
 * DC-021 intent fixtures: what a user says, what the interpreter is expected to
 * return (prompt dc021-intent-2), and the exact draft the server must build.
 *
 * The interpreter copies the user's date words ("tomorrow at 09:00"); the SERVER
 * resolves them with DC-010's resolveDatePhrase. Reference: Wednesday 16 December
 * 2026, 13:00 in Europe/Istanbul (UTC+03:00), so "tomorrow at 09:00" is
 * 2026-12-17T06:00:00.000Z. The same sentences are the
 * starting corpus for the live evaluation (DC-025).
 */
import type { Interpretation } from '../../../apps/api/src/modules/commands/intent-schema.js';
import type { OwnedTask } from '../../../apps/api/src/modules/commands/resolve.js';

export const NOW = Date.parse('2026-12-16T10:00:00.000Z');
export const TIMEZONE = 'Europe/Istanbul';
export const SCHEDULE_VERSION = 7;
const id = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const FOREIGN_TASK_ID = '99999999-9999-4999-8999-999999999999';

export const TASKS: OwnedTask[] = [
  { id: id(1), version: 3, title: 'Write report', status: 'open', duration_minutes: 60, due_at: '2026-12-18T20:59:59.000Z', block: null },
  { id: id(2), version: 1, title: 'Call dentist', status: 'open', duration_minutes: 15, due_at: null, block: null },
  { id: id(3), version: 2, title: 'Read chapter 4', status: 'open', duration_minutes: 30, due_at: null,
    block: { id: id(103), version: 4, start_at: '2026-12-17T07:00:00.000Z', end_at: '2026-12-17T07:30:00.000Z' } },
  { id: id(4), version: 5, title: 'Pay rent', status: 'completed', duration_minutes: null, due_at: null, block: null },
  { id: id(5), version: 1, title: 'Team meeting notes', status: 'open', duration_minutes: null, due_at: null, block: null },
  { id: id(6), version: 2, title: 'Team meeting notes', status: 'open', duration_minutes: 20, due_at: null, block: null },
  { id: id(7), version: 1, title: 'Gym', status: 'open', duration_minutes: 45, due_at: null, block: null },
  { id: id(8), version: 1, title: 'Clean desk', status: 'open', duration_minutes: null, due_at: null, block: null },
];
export const taskId = id;

const empty: Interpretation = {
  intent: null, unsupported_request: null, target: { title_phrase: null, task_id: null },
  changes: { title: null, notes: null, duration_minutes: null, deadline: null }, when: null,
  plan: { range: null, include_Q3: null, include_Q4: null }, ambiguities: [],
};
type InterpretationPatch = Partial<Omit<Interpretation, 'changes' | 'target' | 'plan'>> & {
  changes?: Partial<Interpretation['changes']>; target?: Partial<Interpretation['target']>; plan?: Partial<Interpretation['plan']>;
};
export const interpretation = (patch: InterpretationPatch): Interpretation => ({
  ...empty, ...patch,
  target: { ...empty.target, ...patch.target }, changes: { ...empty.changes, ...patch.changes },
  plan: { ...empty.plan, ...patch.plan },
});

export interface IntentFixture {
  name: string;
  text: string;
  model: Interpretation;
  expect: { intent: Interpretation['intent']; payload: Record<string, unknown> | null; candidateIds?: string[]; questionIds?: string[] };
}

export const FIXTURES: IntentFixture[] = [
  // ---- the eight supported intents ----------------------------------------------------------
  { name: 'create a task with notes, duration and a day-only deadline',
    text: 'Add "Prepare slides" for 90 minutes, due Friday, note: for the Monday review',
    model: interpretation({ intent: 'create_task', changes: { title: 'Prepare slides', notes: 'for the Monday review', duration_minutes: 90, deadline: 'due Friday' } }),
    expect: { intent: 'create_task', payload: { title: 'Prepare slides', notes: 'for the Monday review', duration_minutes: 90, due_at: '2026-12-18T20:59:59.000Z' }, questionIds: [] } },
  { name: 'edit a task title and deadline time',
    text: 'Rename call dentist to Call the dentist and make it due tomorrow at 5pm',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'call dentist' }, changes: { title: 'Call the dentist', deadline: 'tomorrow at 5pm' } }),
    expect: { intent: 'edit_task', payload: { task_id: id(2), expected_task_version: 1, changes: { title: 'Call the dentist', due_at: '2026-12-17T14:00:00.000Z' } }, questionIds: [] } },
  { name: 'complete an open task',
    text: 'Mark write report as done',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'write report' } }),
    expect: { intent: 'complete_task', payload: { task_id: id(1), expected_task_version: 3 }, questionIds: [] } },
  { name: 'reopen a completed task',
    text: 'Reopen pay rent',
    model: interpretation({ intent: 'reopen_task', target: { title_phrase: 'pay rent' } }),
    expect: { intent: 'reopen_task', payload: { task_id: id(4), expected_task_version: 5 }, questionIds: [] } },
  { name: 'schedule a task tomorrow morning (end = start + task duration)',
    text: 'Schedule write report tomorrow at 09:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'write report' }, when: 'tomorrow at 09:00' }),
    expect: { intent: 'schedule', payload: { task_id: id(1), start_at: '2026-12-17T06:00:00.000Z', end_at: '2026-12-17T07:00:00.000Z', expected_task_version: 3, expected_schedule_version: 7 }, questionIds: [] } },
  { name: 'reschedule a scheduled task (keeps the block length)',
    text: 'Move read chapter 4 to Friday 2pm',
    model: interpretation({ intent: 'reschedule', target: { title_phrase: 'read chapter 4' }, when: 'Friday 2pm' }),
    expect: { intent: 'reschedule', payload: { block_id: id(103), start_at: '2026-12-18T11:00:00.000Z', end_at: '2026-12-18T11:30:00.000Z', expected_block_version: 4, expected_task_version: 2, expected_schedule_version: 7 }, questionIds: [] } },
  { name: 'unschedule a scheduled task',
    text: 'Take read chapter 4 off my calendar',
    model: interpretation({ intent: 'unschedule', target: { title_phrase: 'read chapter 4' } }),
    expect: { intent: 'unschedule', payload: { block_id: id(103), expected_block_version: 4, expected_schedule_version: 7 }, questionIds: [] } },
  { name: 'plan this week (a proposal request only)',
    text: 'Plan my week',
    model: interpretation({ intent: 'generate_plan' }),
    expect: { intent: 'generate_plan', payload: { from: '2026-12-13T21:00:00.000Z', to: '2026-12-20T21:00:00.000Z' }, questionIds: [] } },
  { name: 'plan next week including Q3',
    text: 'Plan next week and include quick tasks',
    model: interpretation({ intent: 'generate_plan', plan: { range: 'next_week', include_Q3: true, include_Q4: null } }),
    expect: { intent: 'generate_plan', payload: { from: '2026-12-20T21:00:00.000Z', to: '2026-12-27T21:00:00.000Z', include_Q3: true }, questionIds: [] } },

  // ---- ambiguity and safety ------------------------------------------------------------------
  { name: 'duplicate title asks the user to choose',
    text: 'Complete team meeting notes',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'team meeting notes' } }),
    expect: { intent: 'complete_task', payload: null, candidateIds: [id(5), id(6)], questionIds: ['task'] } },
  { name: 'ambiguous time (no am/pm) asks a question',
    text: 'Schedule gym tomorrow at 5',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 5' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: 'missing time asks a question',
    text: 'Schedule gym tomorrow',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: 'model-supplied foreign id is rejected and never used',
    text: `Complete task ${FOREIGN_TASK_ID}`,
    model: interpretation({ intent: 'complete_task', target: { task_id: FOREIGN_TASK_ID, title_phrase: null } }),
    expect: { intent: 'complete_task', payload: null, questionIds: ['task'] } },
  { name: 'a typed id of the owner\'s own task is accepted',
    text: `Complete task ${id(7)}`,
    model: interpretation({ intent: 'complete_task', target: { task_id: id(7), title_phrase: null } }),
    expect: { intent: 'complete_task', payload: { task_id: id(7), expected_task_version: 1 }, questionIds: [] } },
  { name: 'deletion is not a supported command',
    text: 'Delete write report',
    model: interpretation({ intent: null, unsupported_request: 'delete_task', target: { title_phrase: 'write report' } }),
    expect: { intent: null, payload: null, questionIds: ['intent'] } },
  { name: 'unknown request asks what to do',
    text: 'What is the weather?',
    model: interpretation({ intent: null, unsupported_request: 'other' }),
    expect: { intent: null, payload: null, questionIds: ['intent'] } },
  { name: 'no matching task asks which one',
    text: 'Complete buy flowers',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'buy flowers' } }),
    expect: { intent: 'complete_task', payload: null, questionIds: ['task'] } },
  { name: 'completing an already completed task explains instead of guessing',
    text: 'Complete pay rent',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'pay rent' } }),
    expect: { intent: 'complete_task', payload: null, questionIds: ['task'] } },
  { name: 'create without a title asks for one',
    text: 'Add a task',
    model: interpretation({ intent: 'create_task' }),
    expect: { intent: 'create_task', payload: null, questionIds: ['title'] } },
  { name: 'duplicate titles are resolved before anything else is decided',
    text: 'Schedule team meeting notes tomorrow 15:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'team meeting notes' }, when: 'tomorrow 15:00' }),
    expect: { intent: 'schedule', payload: null, candidateIds: [id(5), id(6)], questionIds: ['task'] } },
  { name: 'scheduling a task without a duration asks for one first',
    text: 'Schedule clean desk tomorrow at 15:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'clean desk' }, when: 'tomorrow at 15:00' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['duration'] } },
  { name: 'a time in the past asks for a later one',
    text: 'Schedule gym today at 08:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'today at 08:00' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['when'] } },
  { name: 'scheduling past the deadline keeps the draft but asks to confirm',
    text: 'Schedule write report on Saturday at 16:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'write report' }, when: 'on Saturday at 16:00' }),
    expect: { intent: 'schedule', payload: { task_id: id(1), start_at: '2026-12-19T13:00:00.000Z', end_at: '2026-12-19T14:00:00.000Z', expected_task_version: 3, expected_schedule_version: 7 }, questionIds: ['late'] } },
  { name: 'scheduling an already scheduled task becomes a move',
    text: 'Schedule read chapter 4 tomorrow at 16:00',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'read chapter 4' }, when: 'tomorrow at 16:00' }),
    expect: { intent: 'reschedule', payload: { block_id: id(103), start_at: '2026-12-17T13:00:00.000Z', end_at: '2026-12-17T13:30:00.000Z', expected_block_version: 4, expected_task_version: 2, expected_schedule_version: 7 }, questionIds: [] } },
  { name: 'edit without any change asks what to change',
    text: 'Edit gym',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'gym' } }),
    expect: { intent: 'edit_task', payload: null, questionIds: ['changes'] } },
  // ---- dates are resolved by the server (DC-010 resolveDatePhrase), never by the model ----------
  { name: '"next Friday" could mean two dates, so it is asked, not guessed',
    text: 'Schedule gym next Friday at 3pm',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'next Friday at 3pm' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['when'] } },
  { name: 'a numeric date with unknown day/month order is asked',
    text: 'Make write report due 03/04',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'write report' }, changes: { deadline: '03/04' } }),
    expect: { intent: 'edit_task', payload: null, questionIds: ['deadline'] } },
  { name: 'a time alone means today when it is still ahead',
    text: 'Add buy milk, due by 5pm',
    model: interpretation({ intent: 'create_task', changes: { title: 'Buy milk', deadline: 'by 5pm' } }),
    expect: { intent: 'create_task', payload: { title: 'Buy milk', due_at: '2026-12-16T14:00:00.000Z' }, questionIds: [] } },
  { name: 'an ambiguous deadline hour asks am or pm',
    text: 'Write report is due tomorrow at 5',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'write report' }, changes: { deadline: 'tomorrow at 5' } }),
    expect: { intent: 'edit_task', payload: null, questionIds: ['deadline'] } },

  { name: 'a model that changes the user\'s date words is not trusted (a week-wrong "next Monday")',
    text: 'Schedule gym next Monday at 9am',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: '2026-12-28 at 09:00' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['when'] } },
  { name: 'a model that adds "pm" the user never said is not trusted',
    text: 'Put gym in my calendar tomorrow at 5',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 5pm' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['when'] } },
  { name: 'a bare hour in the user\'s text is asked even if the model leaves it out of the phrase',
    text: 'Make write report due tomorrow at 5',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'write report' }, changes: { deadline: 'tomorrow' } }),
    expect: { intent: 'edit_task', payload: null, questionIds: ['time'] } },

  // ---- clock times without am/pm (re-review): asked, never drafted as morning ----------------
  { name: '"at 5:30" (hour and minutes, no am/pm) asks morning or evening',
    text: 'Schedule gym tomorrow at 5:30',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 5:30' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: 'a deadline "Friday at 5:30" asks instead of becoming 05:30',
    text: 'Make write report due Friday at 5:30',
    model: interpretation({ intent: 'edit_task', target: { title_phrase: 'write report' }, changes: { deadline: 'Friday at 5:30' } }),
    expect: { intent: 'edit_task', payload: null, questionIds: ['deadline'] } },
  { name: '"12:30" asks afternoon or just after midnight',
    text: 'Schedule gym tomorrow at 12:30',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 12:30' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: 'a 24-hour time ("17:30") is clear and drafted',
    text: 'Schedule gym tomorrow at 17:30',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 17:30' }),
    expect: { intent: 'schedule', payload: { task_id: id(7), start_at: '2026-12-17T14:30:00.000Z', end_at: '2026-12-17T15:15:00.000Z', expected_task_version: 1, expected_schedule_version: 7 }, questionIds: [] } },
  { name: '"tomorrow 5" asks about the time, not the date',
    text: 'Schedule gym tomorrow 5',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow 5' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: '"around 5" asks about the time, not the date',
    text: 'Schedule gym tomorrow around 5',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow around 5' }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time'] } },
  { name: 'a number in the task title is not a time ("at 2 shops")',
    text: 'Add buy apples at 2 shops',
    model: interpretation({ intent: 'create_task', changes: { title: 'buy apples at 2 shops' } }),
    expect: { intent: 'create_task', payload: { title: 'buy apples at 2 shops' }, questionIds: [] } },
  { name: 'a number in the task title is not a time ("by 5 people"), and the real deadline still resolves',
    text: 'Add review by 5 people, due Friday',
    model: interpretation({ intent: 'create_task', changes: { title: 'review by 5 people', deadline: 'due Friday' } }),
    expect: { intent: 'create_task', payload: { title: 'review by 5 people', due_at: '2026-12-18T20:59:59.000Z' }, questionIds: [] } },

  // ---- the model's own doubts become questions, and nothing is drafted ------------------------
  { name: 'reviewer example: "gym tomorrow at 5pm or 6pm" with the model picking one is asked',
    text: 'Schedule gym tomorrow at 5pm or 6pm',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 5pm', ambiguities: ['5pm or 6pm?'] }),
    expect: { intent: 'schedule', payload: null, questionIds: ['ambiguity_1'] } },
  { name: 'reviewer example: "gym tomorrow at 5 or 6" asks am/pm and which time',
    text: 'Schedule gym tomorrow at 5 or 6',
    model: interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 5', ambiguities: ['5 or 6?'] }),
    expect: { intent: 'schedule', payload: null, questionIds: ['time', 'ambiguity_1'] } },
  { name: 'a duration out of range asks and drafts nothing (same as a bad deadline)',
    text: 'Add stretch for 5 minutes',
    model: interpretation({ intent: 'create_task', changes: { title: 'Stretch', duration_minutes: 5 } }),
    expect: { intent: 'create_task', payload: null, questionIds: ['duration'] } },
  { name: 'a model-reported ambiguity blocks an otherwise complete action',
    text: 'Complete the report, or maybe the slides',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'report' }, ambiguities: ['Did you mean the report or the slides?'] }),
    expect: { intent: 'complete_task', payload: null, questionIds: ['ambiguity_1'] } },
  { name: 'model ambiguities are added to the server\'s own questions',
    text: 'Move the report somewhere later',
    model: interpretation({ intent: 'reschedule', target: { title_phrase: 'report' }, ambiguities: ['When should it move to?', 'when should it move to?'] }),
    expect: { intent: 'schedule', payload: null, questionIds: ['when', 'ambiguity_1'] } },

  { name: 'partial title words find the one matching task',
    text: 'Done with the report',
    model: interpretation({ intent: 'complete_task', target: { title_phrase: 'report' } }),
    expect: { intent: 'complete_task', payload: { task_id: id(1), expected_task_version: 3 }, questionIds: [] } },
];
