// DC-027 failure cases on the real stack (see live-stack.ts): another account's IDs are refused,
// and an AI provider failure never costs the user their manual work. Observed status codes are recorded
// as test annotations so the defect register can quote them.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { instant, nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
const week = nextWeek();
let stack: LiveStack;
let provider: Server;
let providerCalls = 0;

test.beforeAll(async () => {
  provider = createServer((_, response) => { providerCalls++; response.writeHead(503).end(); });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  stack = await startLiveStack('dc027x', { env: () => ({
    OPENAI_BASE_URL: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1',
    OPENAI_API_KEY: 'local-fixture', OPENAI_MODEL_ID: 'fixture',
  }) });
});
test.afterAll(async () => {
  await stack?.stop();
  await new Promise((resolve) => provider.close(resolve));
});

/** Runs a call that must be refused and returns what the API answered. */
async function refused(run: Promise<unknown>) {
  try { await run; } catch (error) {
    const match = /returned (\d{3}): ([\s\S]*)$/.exec(error instanceof Error ? error.message : '');
    if (match) return { status: Number(match[1]), body: match[2] ?? '' };
    throw error;
  }
  throw new Error('The API accepted a call that it must refuse.');
}
const note = (type: string, description: string) => test.info().annotations.push({ type, description });

test('another account\'s IDs are refused everywhere and nothing about them leaks or changes', async () => {
  // A second account that exists only in the database: the signed-in user must never reach it.
  const stranger = randomUUID();
  await stack.query('INSERT INTO user_profiles(owner_id) VALUES ($1)', [stranger]);
  const [foreign] = await stack.query<{ id: string }>("INSERT INTO tasks(owner_id, title) VALUES ($1, 'Stranger secret plan') RETURNING id", [stranger]);
  await stack.query('INSERT INTO classifications(task_id, owner_id, context_version) VALUES ($1, $2, 1)', [foreign!.id, stranger]);
  const id = foreign!.id;
  const before = await stack.query('SELECT title, version, notes FROM tasks WHERE id = $1', [id]);
  const startAt = instant(week.iso, '09:00');
  const endAt = instant(week.iso, '09:30');

  const attempts: [string, () => Promise<unknown>][] = [
    ['GET /tasks/{id}', () => stack.call('GET', `/tasks/${id}`)],
    ['PATCH /tasks/{id}', () => stack.call('PATCH', `/tasks/${id}`, { expected_version: 1, title: 'Hijacked' })],
    ['PATCH /tasks/{id}/priority', () => stack.call('PATCH', `/tasks/${id}/priority`, { expected_version: 1, quadrant: 'Q1' })],
    ['POST /tasks/{id}/classify', () => stack.call('POST', `/tasks/${id}/classify`, { expected_version: 1 })],
    ['POST /tasks/{id}/clarify', () => stack.call('POST', `/tasks/${id}/clarify`, { expected_version: 1, answers: [{ question_id: 'urgency.deadline', answer: 'none' }] })],
    ['POST /schedule', () => stack.call('POST', '/schedule', { task_id: id, start_at: startAt, end_at: endAt })],
    ['DELETE /tasks/{id}', () => stack.call('DELETE', `/tasks/${id}?expected_version=1`)],
  ];
  for (const [name, attempt] of attempts) {
    const { status, body } = await refused(attempt());
    note('failure-case', `${name} on another account's task -> ${status}`);
    expect([403, 404, 422], name).toContain(status);
    expect(body, `${name} must not echo the other account's data`).not.toContain('Stranger secret plan');
  }
  // The read and write routes that name the task must say "not found", not "forbidden" or "invalid".
  expect((await refused(stack.call('GET', `/tasks/${id}`))).status).toBe(404);
  expect((await refused(stack.call('PATCH', `/tasks/${id}/priority`, { expected_version: 1, quadrant: 'Q1' }))).status).toBe(404);

  // Lists never include the other account's rows, and nothing of theirs changed.
  const mine = await stack.call<{ items: { title: string }[] }>('GET', '/tasks');
  expect(mine.items.map((item) => item.title)).not.toContain('Stranger secret plan');
  expect(await stack.query('SELECT title, version, notes FROM tasks WHERE id = $1', [id])).toEqual(before);
  expect(await stack.query('SELECT id FROM schedule_blocks WHERE task_id = $1', [id])).toEqual([]);
  expect(await stack.query('SELECT quadrant FROM classifications WHERE task_id = $1', [id])).toEqual([{ quadrant: null }]);
  stack.assertVerified();
});

test('AI provider failure: the request is refused, manual work is untouched and still editable', async () => {
  const created = await stack.call<{ id: string; version: number }>('POST', '/tasks', { title: 'Hand-prioritised task', duration_minutes: 30 });
  const prioritised = await stack.call<{ task_id?: string }>('PATCH', `/tasks/${created.id}/priority`, { expected_version: created.version, quadrant: 'Q2' });
  expect(prioritised).toBeTruthy();
  const state = () => stack.query('SELECT t.version, c.quadrant, c.source, c.state FROM tasks t JOIN classifications c ON c.task_id = t.id WHERE t.id = $1', [created.id]);
  const before = await state();
  expect(before).toEqual([expect.objectContaining({ quadrant: 'Q2', source: 'manual' })]);
  const current = Number((before[0] as { version: string | number }).version);

  // Classification is refused (no plan/consent, or the provider answers 503); either way the task is untouched.
  const classify = await refused(stack.call('POST', `/tasks/${created.id}/classify`, { expected_version: current }));
  note('failure-case', `POST /tasks/{id}/classify with the AI provider refusing -> ${classify.status}`);
  expect(classify.status).toBeGreaterThanOrEqual(400);
  expect(await state()).toEqual(before);

  // Clarify is provider-free and a hand-prioritised task has no open questions (DC-011): 422, nothing changes.
  const clarify = await refused(stack.call('POST', `/tasks/${created.id}/clarify`, { expected_version: current, answers: [{ question_id: 'urgency.deadline', answer: 'none' }] }));
  note('failure-case', `POST /tasks/{id}/clarify on a task with no open questions -> ${clarify.status}`);
  expect(clarify.status).toBe(422);
  expect(await state()).toEqual(before);

  // The user can carry on by hand after the failure.
  const edited = await stack.call<{ version: number; title: string }>('PATCH', `/tasks/${created.id}`, { expected_version: current, title: 'Hand-prioritised task (edited)' });
  expect(edited.title).toBe('Hand-prioritised task (edited)');
  await stack.call('POST', '/availability', { start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '12:00') });
  const plan = await stack.call<{ placements: unknown[] }>('POST', '/plans', { from: instant(week.iso, '00:00'), to: instant(week.iso, '23:59'), include_Q3: false, include_Q4: false, replan_task_ids: [] });
  expect(plan.placements.length).toBeGreaterThan(0);
  expect(await stack.query('SELECT id FROM schedule_blocks')).toEqual([]); // a preview saves nothing
  note('provider-calls', `AI provider requests seen: ${providerCalls}`);
  stack.assertVerified();
});

test('a task edited while a request is stale is refused with a version conflict and keeps the newer data', async () => {
  const created = await stack.call<{ id: string; version: number }>('POST', '/tasks', { title: 'Concurrent edit', duration_minutes: 30 });
  const first = await stack.call<{ version: number }>('PATCH', `/tasks/${created.id}`, { expected_version: created.version, notes: 'first writer' });
  const late = await refused(stack.call('PATCH', `/tasks/${created.id}`, { expected_version: created.version, notes: 'second writer' }));
  note('failure-case', `PATCH /tasks/{id} with a stale version -> ${late.status}`);
  expect(late.status).toBe(409);
  expect(first.version).toBeGreaterThan(created.version);
  expect(await stack.query('SELECT notes FROM tasks WHERE id = $1', [created.id])).toEqual([{ notes: 'first writer' }]);
});
