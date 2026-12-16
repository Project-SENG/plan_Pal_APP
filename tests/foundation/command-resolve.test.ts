/**
 * DC-021: every intent fixture produces the exact expected draft, every draft is
 * valid against the DC-002 CommandDraft contract, and the safety rules hold.
 * Pure: no database, no provider, no clock.
 */
import { describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '@plan-pal/contracts/validation';
import { resolveDraft, unclearTime, type ResolveContext } from '../../apps/api/src/modules/commands/resolve.js';
import { INTENTS, parseInterpretation, PROMPT_VERSION } from '../../apps/api/src/modules/commands/intent-schema.js';
import { buildInstructions } from '../../apps/api/src/modules/commands/prompt.js';
import { FIXTURES, FOREIGN_TASK_ID, interpretation, NOW, SCHEDULE_VERSION, TASKS, TIMEZONE } from '../fixtures/commands/intent-fixtures.js';

const validator = createValidator(Ajv2020, formats) as { response(op: string, status: number, body: unknown, context?: unknown): { valid: boolean; errors?: unknown } };
const context: ResolveContext = { now: NOW, timezone: TIMEZONE, scheduleVersion: SCHEDULE_VERSION, tasks: TASKS, text: '' };
const asDraft = (core: ReturnType<typeof resolveDraft>) => ({
  id: '40000000-0000-4000-8000-000000000001', owner_id: '40000000-0000-4000-8000-000000000002', version: 1,
  intent: core.intent, payload: core.payload, candidates: core.candidates, clarification_questions: core.clarification_questions,
  expires_at: '2026-12-16T10:10:00.000Z',
});

describe('intent fixtures', () => {
  it('cover all eight supported intents', () => {
    const covered = new Set(FIXTURES.filter((f) => f.expect.payload !== null).map((f) => f.expect.intent));
    expect([...covered].sort()).toEqual([...INTENTS].sort());
  });

  it('every fixture sentence is unique (the fake interpreter answers by sentence)', () => {
    expect(new Set(FIXTURES.map((f) => f.text)).size).toBe(FIXTURES.length);
  });

  for (const fixture of FIXTURES) {
    it(fixture.name, () => {
      const core = resolveDraft(fixture.model, { ...context, text: fixture.text });
      expect(core.intent).toBe(fixture.expect.intent);
      expect(core.payload).toEqual(fixture.expect.payload);
      expect(core.candidates.map((c) => c.task_id)).toEqual(fixture.expect.candidateIds ?? []);
      if (fixture.expect.questionIds) expect(core.clarification_questions.map((q) => q.id)).toEqual(fixture.expect.questionIds);
      const check = validator.response('interpretCommand', 200, asDraft(core), { timezone: TIMEZONE });
      expect(check.valid, JSON.stringify(check.errors)).toBe(true);
    });
  }
});

describe('safety rules', () => {
  it('never copies a model-supplied foreign id anywhere into the draft', () => {
    for (const intent of INTENTS) {
      const core = resolveDraft(interpretation({ intent, target: { task_id: FOREIGN_TASK_ID, title_phrase: null }, when: 'tomorrow at 10:00' }), { ...context, text: `Do ${FOREIGN_TASK_ID} tomorrow at 10:00` });
      expect(JSON.stringify(asDraft(core))).not.toContain(FOREIGN_TASK_ID);
      if (intent !== 'create_task' && intent !== 'generate_plan') expect(core.diagnostics.rejected_model_task_id).toBe(true);
    }
  });
  it('a foreign id with a valid title phrase still resolves only to the owner\'s task', () => {
    const core = resolveDraft(interpretation({ intent: 'complete_task', target: { task_id: FOREIGN_TASK_ID, title_phrase: 'gym' } }), context);
    expect(core.payload).toEqual({ task_id: TASKS[6]!.id, expected_task_version: 1 });
    expect(core.diagnostics.rejected_model_task_id).toBe(true);
  });
  it('every draft without a payload asks at least one question (DC-002)', () => {
    for (const fixture of FIXTURES) {
      const core = resolveDraft(fixture.model, { ...context, text: fixture.text });
      if (core.payload === null) expect(core.clarification_questions.length).toBeGreaterThan(0);
    }
  });
  it('candidates are capped at 10', () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ...TASKS[0]!, id: `50000000-0000-4000-8000-${String(i).padStart(12, '0')}`, title: 'Same' }));
    const core = resolveDraft(interpretation({ intent: 'complete_task', target: { title_phrase: 'same' } }), { ...context, tasks: many });
    expect(core.candidates).toHaveLength(10);
    expect(core.clarification_questions[0]!.question).toContain('14 tasks');
  });
});

describe('clock times without am/pm (re-review)', () => {
  it('asks for an hour 1-12 with or without minutes, after a day word or a preposition', () => {
    const unclear: Array<[string, string]> = [
      ['tomorrow at 5:30', '5:30'], ['Friday at 5:30', '5:30'], ['at 12:30', '12:30'], ['at 5.30', '5:30'],
      ['tomorrow 5', '5'], ['around 5', '5'], ['at 5', '5'], ['by 6', '6'], ['@7', '7'], ['friday 9', '9'], ['tomorrow at 10:00', '10:00'],
    ];
    for (const [text, time] of unclear) expect(unclearTime(text), text).toBe(time);
  });
  it('leaves clear times and non-times alone', () => {
    for (const text of ['at 5pm', 'at 5 pm', 'at 5:30pm', 'by 5p.m.', 'at 3 am', 'at 17:30', 'at 09:00', 'at 05:30', 'tomorrow at 16:00',
      '2026-03-08 at 02:30', 'in 3 days', 'the 15th', 'friday 13th', '03/04', 'dec 5', 'for 45 minutes', 'at 1 hour', 'Read chapter 4', 'Friday 2pm']) {
      expect(unclearTime(text), text).toBeNull();
    }
  });
  it('12:30 is asked as afternoon or just after midnight', () => {
    const core = resolveDraft(interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: 'tomorrow at 12:30' }), { ...context, text: 'Schedule gym tomorrow at 12:30' });
    expect(core.clarification_questions[0]!.question).toBe('Did you mean 12:30 in the afternoon or just after midnight?');
  });
  it('a clock time in the user\'s text outside the task name is still asked, even if the model drops it', () => {
    const core = resolveDraft(interpretation({ intent: 'create_task', changes: { title: 'Call mom', deadline: 'tomorrow' } }), { ...context, text: 'Add call mom, due tomorrow at 5:30' });
    expect(core.payload).toBeNull();
    expect(core.clarification_questions.map((q) => q.id)).toEqual(['time']);
  });
});

describe('exact local times across clock changes (America/New_York)', () => {
  const ny = { ...context, timezone: 'America/New_York', now: Date.parse('2026-03-01T12:00:00Z') };
  const schedule = (date: string, time: string) => {
    const when = `${date} at ${time}`;
    return resolveDraft(interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when }), { ...ny, text: `Schedule gym ${when}` });
  };
  it('a skipped local time (spring forward) asks for another time', () => {
    const core = schedule('2026-03-08', '02:30');
    expect(core.payload).toBeNull();
    expect(core.clarification_questions[0]!.question).toMatch(/does not exist/);
  });
  it('a repeated local time (fall back) asks for another time', () => {
    const core = resolveDraft(interpretation({ intent: 'schedule', target: { title_phrase: 'gym' }, when: '2026-11-01 at 01:30' }), { ...ny, now: Date.parse('2026-10-20T12:00:00Z'), text: 'Schedule gym 2026-11-01 at 01:30' });
    expect(core.payload).toBeNull();
    expect(core.clarification_questions[0]!.question).toMatch(/happens twice/);
  });
  it('an ordinary time converts with the right offset on each side of the change', () => {
    expect(schedule('2026-03-07', '09:00').payload).toMatchObject({ start_at: '2026-03-07T14:00:00.000Z' }); // EST, UTC-5
    expect(schedule('2026-03-09', '09:00').payload).toMatchObject({ start_at: '2026-03-09T13:00:00.000Z' }); // EDT, UTC-4
  });
  it('an invalid calendar date asks instead of rolling over', () => {
    const core = schedule('2026-02-30', '09:00');
    expect(core.payload).toBeNull();
  });
});

describe('interpreter output schema', () => {
  const valid = JSON.stringify(FIXTURES[0]!.model);
  it('accepts exactly the schema', () => { expect(parseInterpretation(valid)).toEqual(FIXTURES[0]!.model); });
  it('rejects extra fields, wrong types, bad times and non-JSON', () => {
    expect(parseInterpretation(JSON.stringify({ ...FIXTURES[0]!.model, tools: ['delete'] }))).toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...FIXTURES[0]!.model, intent: 'delete_task' }))).toBeNull();
    expect(parseInterpretation(JSON.stringify({ ...FIXTURES[0]!.model, when: { date: '2026-12-17', time: '17:00' } }))).toBeNull(); // computed dates are not accepted at all
    expect(parseInterpretation('{"intent": "create_task"')).toBeNull();
    expect(parseInterpretation('null')).toBeNull();
  });
  it('the prompt gives the model no date to compute from, and never task ids (review: no model date arithmetic)', () => {
    const text = buildInstructions();
    expect(text).not.toMatch(/\b20\d\d\b/); // no year, so no reference date
    expect(text).not.toMatch(/now is|today is|reference|time zone/i); // no 'current date' for the model to count from
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(text).toContain('copy the user\'s exact words');
    expect(text).toContain('Deleting tasks is not supported');
    expect(PROMPT_VERSION).toBe('dc021-intent-2');
  });
});
