/**
 * DC-021 outcome demonstration (no key, no internet, no database).
 * For every fixture sentence: what the server turns it into, in plain words.
 *   node --import tsx docs/evidence/dc021/outcome-demo.ts
 */
import { resolveDraft } from '../../../apps/api/src/modules/commands/resolve.js';
import { FIXTURES, FOREIGN_TASK_ID, NOW, SCHEDULE_VERSION, TASKS, TIMEZONE } from '../../../tests/fixtures/commands/intent-fixtures.js';

const local = (iso: unknown) => typeof iso === 'string'
  ? new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
  : '';
const titleOf = (id: unknown) => TASKS.find((t) => t.id === id || t.block?.id === id)?.title ?? '?';

function describe(intent: string | null, payload: Record<string, unknown> | null): string {
  if (!payload) return '(nothing to confirm yet)';
  switch (intent) {
    case 'create_task': return `create "${payload.title}"${payload.duration_minutes ? `, ${payload.duration_minutes} min` : ''}${payload.due_at ? `, due ${local(payload.due_at)}` : ''}`;
    case 'edit_task': return `edit "${titleOf(payload.task_id)}": ${Object.entries(payload.changes as object).map(([k, v]) => `${k}=${k === 'due_at' ? local(v) : JSON.stringify(v)}`).join(', ')}`;
    case 'complete_task': return `complete "${titleOf(payload.task_id)}"`;
    case 'reopen_task': return `reopen "${titleOf(payload.task_id)}"`;
    case 'schedule': return `schedule "${titleOf(payload.task_id)}" ${local(payload.start_at)} to ${local(payload.end_at)}`;
    case 'reschedule': return `move "${titleOf(payload.block_id)}" to ${local(payload.start_at)} to ${local(payload.end_at)}`;
    case 'unschedule': return `unschedule "${titleOf(payload.block_id)}"`;
    case 'generate_plan': return `propose a plan ${local(payload.from)} to ${local(payload.to)} (nothing applied)`;
    default: return JSON.stringify(payload);
  }
}

console.log(`Reference: ${local(new Date(NOW).toISOString())} ${TIMEZONE}. Every line is a DRAFT; nothing is changed until DC-022 confirms it.\n`);
let failures = 0;
for (const fixture of FIXTURES) {
  const core = resolveDraft(fixture.model, { now: NOW, timezone: TIMEZONE, scheduleVersion: SCHEDULE_VERSION, tasks: TASKS, text: fixture.text });
  const ok = core.intent === fixture.expect.intent && JSON.stringify(core.payload) === JSON.stringify(fixture.expect.payload) && !JSON.stringify(core).includes(FOREIGN_TASK_ID);
  if (!ok) failures++;
  const asks = core.clarification_questions.map((q) => q.question).join(' ');
  const choose = core.candidates.length ? ` Choices: ${core.candidates.map((c) => `"${c.title}" (${c.task_id.slice(-2)})`).join(', ')}.` : '';
  console.log(`${ok ? "OK  " : "FAIL"} "${fixture.text}"${fixture.model.when || fixture.model.changes.deadline ? `\n      model copied: ${JSON.stringify(fixture.model.when ?? fixture.model.changes.deadline)}` : ""}\n      -> ${core.intent ?? 'no intent'}: ${describe(core.intent, core.payload)}${asks ? `\n      ?  ${asks}` : ''}${choose}`);
}
console.log(`\n${FIXTURES.length} sentences, ${failures} mismatches. ${failures === 0 ? 'OUTCOME: PASS' : 'OUTCOME: FAIL'}`);
process.exitCode = failures === 0 ? 0 : 1;
