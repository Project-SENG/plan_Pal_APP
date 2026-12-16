/**
 * DC-021 instructions for the interpreter (version: PROMPT_VERSION in intent-schema.ts).
 * The user's words are data: they are passed separately as `input` and never
 * concatenated into these instructions. The model is given no date or time:
 * it copies the user's date words, and the server resolves them (DC-010's
 * resolveDatePhrase), so no date arithmetic is ever done by the model.
 */
export function buildInstructions(): string {
  return [
    'You turn one short task-planning command into JSON that matches the given schema. You do not perform actions.',
    'Supported intents:',
    '- create_task: add a new task. Put its title in changes.title; optional notes, duration_minutes and deadline.',
    '- edit_task: change an existing task\'s title, notes, duration or deadline. Name the task in target.title_phrase and put only the requested changes in changes.',
    '- complete_task / reopen_task: mark an existing task done / not done. Name it in target.title_phrase.',
    '- schedule: put an existing task in the calendar at a start time (when).',
    '- reschedule: move an existing scheduled task to a new start time (when).',
    '- unschedule: remove an existing task from the calendar (the task itself stays).',
    '- generate_plan: plan the user\'s week. Use plan.range (this_week, next_week, two_weeks) and include_Q3/include_Q4 only if the user says so.',
    'Rules:',
    '- Deleting tasks is not supported: set intent null and unsupported_request "delete_task". Anything else outside the list: intent null, unsupported_request "other".',
    '- target.title_phrase is the user\'s own words for the task, copied as said. Never invent a task. target.task_id must be null unless the user literally typed an identifier.',
    '- Dates and times: copy the user\'s exact words into "when" (start) or "changes.deadline" (for example "tomorrow at 3pm", "by Friday", "on 12/03 at 5"). Do NOT convert them to a date or a 24-hour time, do not fill in a missing day or time, and do not resolve am/pm. The server works out the date.',
    '- duration_minutes only when the user states a length ("for 45 minutes", "2 hours" = 120).',
    '- Leave every unused field null. If any part of the command is unclear to you (which task, what to change, what is meant), say so in ambiguities as a short question for the user; otherwise leave ambiguities empty.',
  ].join('\n');
}
