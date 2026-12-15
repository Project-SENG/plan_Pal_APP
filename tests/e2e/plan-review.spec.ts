import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import { expect, test, type Page, type Route } from '@playwright/test';
// @ts-expect-error DC-002 publishes its validator as an untyped ES module.
import { createValidator } from '../../packages/contracts/src/validation.mjs';
import { plan } from '../../packages/domain/planner/index';

const owner = '10000000-0000-4000-8000-000000000190';
const sessionId = '10000000-0000-4000-8000-000000000191';
const TODAY = '2026-12-16T10:00:00.000Z'; // Wednesday 13:00 in Istanbul; "this week" ends Sun 20 December

type Quadrant = 'Q1' | 'Q2' | 'Q3' | 'Q4' | null;
type Task = { id: string; version: number; title: string; duration_minutes: number | null; due_at: string | null; status: 'open' | 'completed'; created_at: string; quadrant: Quadrant };
type Block = { id: string; owner_id: string; version: number; task_id: string; start_at: string; end_at: string; source: 'manual' | 'auto'; locked: boolean };
type Window = { id: string; owner_id: string; version: number; start_at: string; end_at: string };
type Proposal = ReturnType<typeof plan> & { id: string; owner_id: string; version: number; expires_at: string;
  input_versions: { profile: number; context: number; schedule: number; tasks: Array<{ id: string; version: number }>; availability: Array<{ id: string; version: number }> } };

// Istanbul is UTC+03:00 all year.
const at = (day: number, hhmm: string) => `2026-12-${String(day).padStart(2, '0')}T${String(Number(hhmm.slice(0, 2)) - 3).padStart(2, '0')}:${hhmm.slice(3)}:00.000Z`;
const id = (n: number) => `10000000-0000-4000-8000-${String(2000 + n).padStart(12, '0')}`;
const task = (n: number, title: string, extra: Partial<Task> = {}): Task => ({
  id: id(n), version: 1, title, duration_minutes: 30, due_at: null, status: 'open', created_at: `2026-12-01T00:00:0${n % 10}.000Z`, quadrant: 'Q1', ...extra });

type Operation = 'createPlan' | 'applyPlan' | 'getSchedule' | 'listAvailability';
type Contract = {
  request(operation: Operation, input: { params?: unknown; query?: unknown; body?: unknown }, context: { timezone: string }): { valid: boolean; errors?: unknown };
  response(operation: Operation, status: number, body: unknown, context: { timezone: string }): { valid: boolean; errors?: unknown };
};
const contract = createValidator(Ajv2020, formats) as Contract;
const context = { timezone: 'Europe/Istanbul' };
const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

/**
 * An in-memory API: POST /plans runs the real DC-016 planner (packages/domain/planner) and stores a proposal
 * without touching blocks; POST /plans/{id}/apply follows apply-plan.ts (version, expiry, input snapshot, idempotency).
 * Every plan request and response is checked against the DC-002 contract.
 */
async function setUp(page: Page, seed: { tasks: Task[]; windows?: Array<[number, string, string]>; blocks?: Array<[number, string, string, string, 'auto' | 'manual']> }) {
  const tasks = new Map(seed.tasks.map((t) => [t.id, t]));
  const windows = new Map<string, Window>();
  const blocks = new Map<string, Block>();
  const proposals = new Map<string, Proposal>();
  const executions = new Map<string, { hash: string; result: unknown }>();
  const violations: unknown[] = [];
  const calls = { createPlan: 0, applyPlan: 0 };
  let scheduleVersion = 1;
  let counter = 0;
  let dropNextApplyAnswer = false;
  const next = () => id(500 + ++counter);
  for (const [day, from, to] of seed.windows ?? []) { const w = { id: next(), owner_id: owner, version: 1, start_at: at(day, from), end_at: at(day, to) }; windows.set(w.id, w); }
  for (const [day, taskId, from, to, source] of seed.blocks ?? []) {
    const b = { id: next(), owner_id: owner, version: 1, task_id: taskId, start_at: at(day, from), end_at: at(day, to), source, locked: source === 'manual' };
    blocks.set(b.id, b);
  }
  const t = (value: string) => Date.parse(value);
  const overlap = (a: { start_at: string; end_at: string }, from: string, to: string) => t(a.start_at) < t(to) && t(a.end_at) > t(from);
  const check = (operation: Operation, input: { params?: unknown; query?: unknown; body?: unknown }) => {
    const result = contract.request(operation, input, context);
    if (!result.valid) violations.push({ operation, input, errors: result.errors });
    return result.valid;
  };
  const reply = (route: Route, operation: Operation, status: number, body: unknown) => {
    const result = contract.response(operation, status, body, context);
    if (!result.valid) violations.push({ operation, status, body, errors: result.errors });
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  };
  const fail = (route: Route, operation: Operation, status: number, code: string, message: string) =>
    reply(route, operation, status, { error: { code, message, requestId: 'test-request' } });
  const open = () => [...tasks.values()].filter((x) => x.status === 'open').sort((a, b) => a.id.localeCompare(b.id));

  await page.clock.setFixedTime(new Date(TODAY));
  await page.route('https://dc007-auth.example.test/**', (route) => route.fulfill(json({})));
  await page.route('https://dc007-auth.example.test/auth/v1/token**', async (route) => {
    const now = Math.floor(Date.now() / 1000);
    const token = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' + btoa(JSON.stringify({ sub: owner, session_id: sessionId, aud: 'authenticated', exp: now + 3600 })) + '.test-signature';
    await route.fulfill(json({ access_token: token, refresh_token: 'plan-test-refresh', token_type: 'bearer', expires_in: 3600, expires_at: now + 3600,
      user: { id: owner, email: 'plan@example.test', aud: 'authenticated', role: 'authenticated' } }));
  });
  await page.route('**/api/v1/identity/session', (route) => route.fulfill(json({ owner_id: owner, session_id: sessionId })));
  await page.route('**/api/v1/me', (route) => route.fulfill(json({ owner_id: owner, version: 1, timezone: 'Europe/Istanbul', goals: [], responsibilities: [], context_version: 1, planning_gap_minutes: 0 })));
  await page.route('**/api/v1/tasks**', (route) => {
    const parts = new URL(route.request().url()).pathname.split('/').filter(Boolean);
    const shape = ({ id, version, title, duration_minutes, due_at, status }: Task) => ({ id, version, title, duration_minutes, due_at, status });
    if (parts.length === 3) return route.fulfill(json({ items: [...tasks.values()].map(shape), nextCursor: null }));
    const found = tasks.get(parts[3]!)!;
    return route.fulfill(json({ task: shape(found), classification: found.quadrant ? { quadrant: found.quadrant } : null,
      block: [...blocks.values()].find((b) => b.task_id === found.id) ?? null }));
  });
  await page.route('**/api/v1/availability**', (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams) as { from: string; to: string };
    check('listAvailability', { query });
    return reply(route, 'listAvailability', 200, { items: [...windows.values()].filter((w) => overlap(w, query.from, query.to)) });
  });
  await page.route('**/api/v1/schedule**', (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams) as { from: string; to: string };
    check('getSchedule', { query });
    return reply(route, 'getSchedule', 200, { schedule_version: scheduleVersion, items: [...blocks.values()].filter((b) => overlap(b, query.from, query.to)) });
  });

  await page.route('**/api/v1/plans', (route) => {
    calls.createPlan += 1;
    const body = route.request().postDataJSON() as { from: string; to: string; include_Q3?: boolean; include_Q4?: boolean; replan_task_ids?: string[] };
    if (!check('createPlan', { body })) return fail(route, 'createPlan', 422, 'VALIDATION_ERROR', 'Invalid request.');
    const result = plan({ ...body, now: new Date(TODAY).toISOString(), gapMinutes: 0, tasks: open(),
      availability: [...windows.values()].filter((w) => overlap(w, body.from, body.to)), blocks: [...blocks.values()] });
    const proposal: Proposal = { id: next(), owner_id: owner, version: 1, expires_at: new Date(t(TODAY) + 10 * 60_000).toISOString(), ...result,
      input_versions: { profile: 1, context: 1, schedule: scheduleVersion, tasks: open().map(({ id, version }) => ({ id, version })),
        availability: [...windows.values()].filter((w) => overlap(w, body.from, body.to)).map(({ id, version }) => ({ id, version })) } };
    proposals.set(proposal.id, proposal);
    return reply(route, 'createPlan', 200, proposal);
  });
  await page.route('**/api/v1/plans/*/apply', async (route) => {
    calls.applyPlan += 1;
    const proposalId = new URL(route.request().url()).pathname.split('/')[4]!;
    const body = route.request().postDataJSON() as { expected_version: number; selected_placement_ids: string[]; idempotency_key: string };
    if (!check('applyPlan', { params: { id: proposalId }, body })) return fail(route, 'applyPlan', 422, 'VALIDATION_ERROR', 'Invalid request.');
    const hash = JSON.stringify([proposalId, body.expected_version, [...body.selected_placement_ids].sort()]);
    const prior = executions.get(body.idempotency_key);
    if (prior) return prior.hash === hash ? reply(route, 'applyPlan', 200, prior.result) : fail(route, 'applyPlan', 409, 'IDEMPOTENCY_KEY_REUSED', 'Use a new key for a different request.');
    const proposal = proposals.get(proposalId);
    if (!proposal) return fail(route, 'applyPlan', 404, 'NOT_FOUND', 'Resource not found.');
    if (proposal.version !== body.expected_version) return fail(route, 'applyPlan', 409, 'VERSION_CONFLICT', 'Resource version has changed.');
    const snapshot = proposal.input_versions;
    const current = open();
    if (snapshot.schedule !== scheduleVersion || current.length !== snapshot.tasks.length || snapshot.tasks.some((x) => tasks.get(x.id)?.version !== x.version)) {
      return fail(route, 'applyPlan', 409, 'STALE_PROPOSAL', 'Profile, context or schedule changed. Generate a new plan.');
    }
    const saved: Block[] = [];
    for (const p of proposal.placements.filter((x) => body.selected_placement_ids.includes(x.id))) {
      const existing = [...blocks.values()].find((b) => b.task_id === p.task_id);
      if (existing) { Object.assign(existing, { start_at: p.start_at, end_at: p.end_at, version: existing.version + 1 }); saved.push({ ...existing }); continue; }
      const b: Block = { id: next(), owner_id: owner, version: 1, task_id: p.task_id, start_at: p.start_at, end_at: p.end_at, source: 'auto', locked: false };
      blocks.set(b.id, b); saved.push({ ...b });
    }
    if (saved.length) scheduleVersion += 1;
    const result = { proposal_id: proposalId, blocks: saved, schedule_version: snapshot.schedule + (saved.length ? 1 : 0) };
    executions.set(body.idempotency_key, { hash, result });
    if (dropNextApplyAnswer) { dropNextApplyAnswer = false; return route.abort('connectionreset'); } // saved, but the answer is lost
    return reply(route, 'applyPlan', 200, result);
  });

  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill('plan@example.test');
  await page.getByLabel('Password', { exact: true }).fill('plan-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
  await page.goto('/plan');
  return {
    blocks, calls,
    snapshot: () => JSON.stringify([...blocks.values()]),
    // Another device adds availability: the schedule version moves on.
    changeElsewhere: () => { const w = { id: next(), owner_id: owner, version: 1, start_at: at(19, '09:00'), end_at: at(19, '10:00') }; windows.set(w.id, w); scheduleVersion += 1; },
    dropNextApplyAnswer: () => { dropNextApplyAnswer = true; },
    assertContract: () => expect(violations).toEqual([]),
  };
}

const generate = async (page: Page) => {
  await page.getByRole('button', { name: 'Generate plan' }).click();
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
};
const row = (page: Page, title: string) => page.getByRole('region', { name: /Proposed changes/ }).getByRole('listitem').filter({ hasText: title });

test('generate changes nothing; the selected changes are applied and the success shows what was saved', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Write report'), task(2, 'Read chapter', { quadrant: 'Q2' })], windows: [[17, '09:00', '12:00']] });
  await expect(page.getByText('Times are shown in Europe/Istanbul (UTC+03:00).')).toBeVisible();
  const before = api.snapshot();
  await generate(page);
  expect(api.snapshot()).toBe(before); // generating saved nothing
  await expect(page.getByText('This is a preview. Nothing is saved until you apply it. It expires at Wed 16 Dec 13:10.')).toBeVisible();
  await expect(row(page, 'Write report')).toContainText('Add Thu 17 Dec 09:00–09:30');
  await expect(row(page, 'Write report')).toContainText('Q1 Do first: earliest available 30-minute slot.');
  await expect(row(page, 'Read chapter')).toContainText('Add Thu 17 Dec 09:30–10:00');
  await expect(page.getByText('Apply will add 2 blocks. Nothing else changes.')).toBeVisible();

  await page.getByRole('checkbox', { name: 'Include Read chapter' }).uncheck();
  await expect(row(page, 'Read chapter')).toContainText('Not selected: stays as it is'); // excluded, still visible
  await expect(page.getByText('Apply will add 1 block. 1 not selected will stay as they are. Nothing else changes.')).toBeVisible();
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();

  await expect(page.getByRole('heading', { name: 'Plan applied' })).toBeVisible();
  await expect(page.getByText('1 block was saved to your schedule.')).toBeVisible();
  const saved = page.getByRole('list', { name: 'Saved blocks' });
  await expect(saved).toContainText('Write report');
  await expect(saved).toContainText('Thu 17 Dec 09:00–09:30');
  expect([...api.blocks.values()].map((b) => b.task_id)).toEqual([id(1)]);

  await page.getByRole('link', { name: 'Open schedule' }).click();
  await expect(page.getByRole('listitem', { name: 'Thu 17 Dec' }).locator('.planner-block')).toContainText('Automatic');
  await expect(page.getByRole('button', { name: 'Schedule Read chapter' })).toBeVisible(); // the deselected task is still waiting
  api.assertContract();
});

test('unplaced tasks stay visible with a plain fix, and an excluded quadrant can be included', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'No length', { duration_minutes: null }), task(2, 'No priority', { quadrant: null }), task(3, 'Quick errand', { quadrant: 'Q3' })],
    windows: [[17, '09:00', '12:00']] });
  await generate(page);
  await expect(page.getByText('No new placement.')).toBeVisible();
  const unplaced = page.getByRole('region', { name: /Not placed/ });
  await expect(unplaced.getByRole('listitem').filter({ hasText: 'No length' })).toContainText('No duration yet');
  await expect(unplaced.getByRole('link', { name: 'Set a duration' })).toHaveAttribute('href', `/tasks/${id(1)}`);
  await expect(unplaced.getByRole('listitem').filter({ hasText: 'No priority' })).toContainText('No priority yet');
  await expect(unplaced.getByRole('link', { name: 'Set the priority' })).toHaveAttribute('href', '/matrix');
  await expect(unplaced.getByRole('listitem').filter({ hasText: 'Quick errand' })).toContainText('Q3 Handle quickly is not included');
  await expect(page.locator('.plan-page').getByText(/upgrade|paid|\bAI\b/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Apply/ })).toBeDisabled();

  await unplaced.getByRole('button', { name: 'Include Q3 and generate again' }).click();
  await expect(row(page, 'Quick errand')).toContainText('Add Thu 17 Dec 09:00–09:30');
  await expect(page.getByRole('region', { name: /Not placed/ })).toContainText('No length'); // still listed
  expect(api.blocks.size).toBe(0);
  api.assertContract();
});

test('discarding a preview changes nothing', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Write report')], windows: [[17, '09:00', '12:00']] });
  const before = api.snapshot();
  await generate(page);
  await page.getByRole('button', { name: 'Discard preview' }).click();
  await expect(page.getByRole('form', { name: 'Plan options' })).toBeVisible();
  await page.getByRole('link', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(/\/schedule$/);
  expect(api.calls.applyPlan).toBe(0);
  expect(api.snapshot()).toBe(before);
  api.assertContract();
});

test('a stale proposal keeps the existing schedule and offers a fresh plan', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Shared work'), task(2, 'Held work')], windows: [[17, '09:00', '12:00']], blocks: [[17, id(2), '11:00', '11:30', 'manual']] });
  await generate(page);
  await expect(page.getByRole('region', { name: /Kept as they are/ })).toContainText('1 existing block is not touched by this plan.');
  const before = api.snapshot();
  api.changeElsewhere();
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByRole('alert')).toContainText('changed after this plan was made. Nothing was saved and your schedule is as it was.');
  await expect(page.getByRole('button', { name: 'Apply 1 selected' })).toBeDisabled();
  expect(api.snapshot()).toBe(before);

  await page.getByRole('button', { name: 'Generate a new plan' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByText('1 block was saved to your schedule.')).toBeVisible();
  expect(api.calls.createPlan).toBe(2);
  api.assertContract();
});

test('re-placing an automatic block shows the exact move, and a manual block is never moved', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Auto work'), task(2, 'My own block')], windows: [[17, '09:00', '12:00'], [18, '09:00', '12:00']],
    blocks: [[18, id(1), '10:00', '10:30', 'auto'], [17, id(2), '09:00', '09:30', 'manual']] });
  await page.getByLabel(/Re-place my automatic blocks \(1\)/).check();
  await generate(page);
  await expect(row(page, 'Auto work')).toContainText('Move from Fri 18 Dec 10:00–10:30 to Thu 17 Dec 09:30–10:00');
  await expect(page.getByRole('region', { name: /Proposed changes/ })).not.toContainText('My own block');
  await expect(page.getByText('Apply will move 1 block. Nothing else changes.')).toBeVisible();
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByRole('list', { name: 'Saved blocks' })).toContainText('Thu 17 Dec 09:30–10:00');
  const blocks = [...api.blocks.values()];
  expect(blocks.find((b) => b.task_id === id(1))!.start_at).toBe('2026-12-17T06:30:00.000000Z');
  expect(blocks.find((b) => b.task_id === id(2))!.start_at).toBe(at(17, '09:00'));
  api.assertContract();
});

test('a lost answer is retried safely: the plan is not applied twice', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Write report')], windows: [[17, '09:00', '12:00']] });
  await generate(page);
  api.dropNextApplyAnswer();
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByRole('alert')).toContainText('We could not confirm the result.');
  await expect(page.getByRole('heading', { name: 'Plan applied' })).toHaveCount(0); // no false success
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByText('1 block was saved to your schedule.')).toBeVisible();
  expect(api.calls.applyPlan).toBe(2);
  expect(api.blocks.size).toBe(1);
  api.assertContract();
});

test('the review works from the keyboard and on a phone', async ({ page }) => {
  const api = await setUp(page, { tasks: [task(1, 'Write report'), task(2, 'Read chapter')], windows: [[17, '09:00', '12:00']] });
  const screenshotDirectory = process.env.PLAN_SCREENSHOT_DIR;
  if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByRole('button', { name: 'Generate plan' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (screenshotDirectory) {
    for (const width of [768, 1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: path.join(screenshotDirectory, `dc-019-review-${width}.png`), fullPage: true });
    }
  }
  await page.getByRole('checkbox', { name: 'Include Read chapter' }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('checkbox', { name: 'Include Read chapter' })).not.toBeChecked();
  await page.getByRole('button', { name: 'Apply 1 selected' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('1 block was saved to your schedule.')).toBeVisible();
  if (screenshotDirectory) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: path.join(screenshotDirectory, 'dc-019-applied-1440.png'), fullPage: true });
  }
  api.assertContract();
});
