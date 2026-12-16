import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { requireDatabase, startLiveStack, type LiveStack } from './live-stack';
import type { Task } from '../../apps/web/src/features/tasks/model';
import type { MatrixTaskDetail } from '../../apps/web/src/features/matrix/model';

requireDatabase();
let stack: LiveStack;
let calls = 0;
const provider = createServer((_, res) => { calls++; res.writeHead(503).end(); });
test.beforeAll(async () => {
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  stack = await startLiveStack('dc012', { env: () => ({
    OPENAI_BASE_URL: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1',
    OPENAI_API_KEY: 'local-fixture', OPENAI_MODEL_ID: 'fixture',
  }) });
});
test.afterAll(async () => {
  await stack?.stop();
  provider.close();
});
test.beforeEach(async ({ page }) => {
  await stack.open(page, { 'POST tasks': 'createTask', 'GET tasks': 'listTasks', 'GET tasks/{id}': 'getTask',
    'PATCH tasks/{id}': 'patchTask', 'PATCH tasks/{id}/priority': 'patchPriority', 'POST tasks/{id}/clarify': 'clarifyTask' });
  await page.goto('/tasks');
  await expect(page.getByPlaceholder('Search tasks')).toBeVisible();
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); stack.assertContract(); expect(calls).toBe(0); });

const drawer = (page: Page) => page.getByRole('dialog');
const create = (page: Page) => page.getByRole('button', { name: 'New task' });
const row = (page: Page, title: string) => page.locator('.task-row').filter({ hasText: title });
const save = (page: Page) => drawer(page).getByRole('button', { name: /^(Save changes|Add task|Reapply edits)$/ });
async function shots(page: Page, state: string) {
  const dir = process.env.TASK_SCREENSHOT_DIR;
  if (!dir) return;
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await expect.poll(() => drawer(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (state !== 'capture' && state !== 'invalid') await drawer(page).evaluate(el => el.scrollTop = el.scrollHeight);
    await page.screenshot({ path: path.join(dir, state + '-' + width + '.png') });
  }
}

test('Free manual title-only capture by keyboard never asks for AI', async ({ page }) => {
  const ai: string[] = [];
  page.on('request', req => { if (/interpret|classif|openai/i.test(req.url())) ai.push(req.url()); });
  const profile = page.waitForResponse(r => r.url().endsWith('/api/v1/me') && r.ok());
  await create(page).focus();
  await page.keyboard.press('Enter');
  await expect(drawer(page)).toBeVisible();
  await profile;
  await expect(drawer(page).getByText('Times in Europe/Istanbul')).toBeVisible();
  await expect(drawer(page).getByRole('button', { name: /interpret|classif|suggest|\bAI\b/i })).toHaveCount(0);
  const title = drawer(page).getByLabel('Title');
  await expect(title).toBeFocused();
  await expect(drawer(page).getByText('Manual priority')).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(drawer(page).getByRole('button', { name: 'Close Add task' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Library books');
  await page.keyboard.press('Escape');
  await expect(create(page)).toBeFocused();
  // The browser returns focus just before the close event: reopen only once the app has closed the drawer too.
  await expect(page.locator('dialog .task-editor')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(title).toHaveValue('Library books');
  await title.press('Enter');
  await expect(row(page, 'Library books')).toContainText('Needs clarification');
  const results = page.waitForResponse(r => new URL(r.url()).searchParams.get('q') === 'Library' && r.ok());
  await page.getByPlaceholder('Search tasks').fill('Library');
  await results;
  await expect(row(page, 'Library books')).toBeVisible();
  expect(ai).toEqual([]);
});

test('full form persists after reload at phone width', async ({ page }) => {
  const profile = await stack.call<{ version: number }>('GET', '/me');
  await stack.call('PATCH', '/me', { expected_version: profile.version, goals: [
    { id: randomUUID(), title: 'Learn design', description: null, active: true },
  ] });
  await create(page).click();
  const d = drawer(page);
  await d.getByLabel('Title').fill('Prepare portfolio');
  await d.getByLabel('Notes').fill('Choose three sketches');
  await d.getByLabel('Duration').fill('45');
  await d.getByLabel('Deadline').fill('2031-10-15T16:30');
  await d.getByLabel('Goal').selectOption({ label: 'Learn design' });
  await d.getByLabel('Consequence').fill('Miss the review');
  await shots(page, 'capture');
  await page.setViewportSize({ width: 390, height: 844 });
  await save(page).click();
  await expect(row(page, 'Prepare portfolio')).toBeVisible();
  await page.reload();
  await row(page, 'Prepare portfolio').click();
  await expect(d.getByLabel('Notes')).toHaveValue('Choose three sketches');
  await expect(d.getByLabel('Duration')).toHaveValue('45');
  await expect(d.getByLabel('Deadline')).toHaveValue('2031-10-15T16:30');
  await expect(d.getByLabel('Goal').locator('option:checked')).toHaveText('Learn design');
  await expect(d.getByLabel('Consequence')).toHaveValue('Miss the review');
  await expect(d.getByText('Manual priority').first()).toBeVisible();
});

test('invalid fields are described and a failed request retains the draft', async ({ page }) => {
  await create(page).click();
  const d = drawer(page);
  await d.getByLabel('Title').fill('   ');
  await d.getByLabel('Duration').fill('5');
  await save(page).click();
  await expect(d.locator('[aria-invalid=true][aria-describedby]')).toHaveCount(2);
  await expect(d.locator('[name=duration]')).toHaveAccessibleDescription(/15–480/);
  await shots(page, 'invalid');
  await d.locator('[name=title]').fill('Draft notes');
  await d.locator('[name=duration]').fill('20');
  await d.getByLabel('Notes').fill('Keep this text');
  await page.route('**/api/v1/tasks', route => route.abort(), { times: 1 });
  await save(page).click();
  await expect(d.getByRole('alert')).toContainText('connection');
  await expect(d.getByLabel('Notes')).toHaveValue('Keep this text');
  await page.reload();
  await create(page).click();
  await expect(d.getByLabel('Notes')).toHaveValue('Keep this text');
  await save(page).click();
  await expect(row(page, 'Draft notes')).toBeVisible();
});

test('409 shows current data and reapplies only edited fields', async ({ page }) => {
  const item = await stack.call<Task>('POST', '/tasks', { title: 'Trip tickets' });
  await page.reload();
  await row(page, item.title).click();
  await drawer(page).getByLabel('Notes').fill('Keep the receipts');
  await stack.call('PATCH', '/tasks/' + item.id, { expected_version: item.version, title: 'Updated trip tickets', duration_minutes: 45, due_at: '2030-05-01T09:00:00Z' });
  await save(page).click();
  await expect(drawer(page)).toContainText('Updated trip tickets');
  await expect(drawer(page).getByLabel('Notes')).toHaveValue('Keep the receipts');
  await expect(drawer(page).locator('dl')).toContainText('45 min');
  await expect(drawer(page).locator('dl')).toContainText('2030-05-01 12:00 (Europe/Istanbul)');
  await shots(page, 'conflict');
  await save(page).click();
  await expect(drawer(page)).toBeHidden();
  expect((await stack.call<MatrixTaskDetail>('GET', '/tasks/' + item.id)).task)
    .toMatchObject({ title: 'Updated trip tickets', notes: 'Keep the receipts' });
});

test('stored contextual result supports clarification and independent override', async ({ page }) => {
  const item = await stack.call<Task>('POST', '/tasks', { title: 'Study calculus' });
  expect(item.classification_status).toBe('manual_required');
  // Capture does not dispatch. Supply only the stored output, then use the live lifecycle.
  const prompts = [
    { id: 'importance.consequence', question: 'What happens if you do not do this?' },
    { id: 'urgency.deadline', question: 'Is there a date by which this must be done?' },
  ];
  const flag = { value: null, evidence: null };
  await stack.query(`UPDATE classifications SET state='needs_clarification', source='evidence_policy',
    policy_version='dc011-policy-2', model_id='fixture', classified_at=now(), explanation=$2, evidence=$3,
    evidence_refs=jsonb_build_array('Study calculus'::text) WHERE task_id=$1`, [item.id, 'More context needed. Questions: ' +
    prompts.map(q => q.question).join(' '), JSON.stringify({ goal_matches: [], critical_obligation: flag, explicit_low_impact: flag,
      deadline_candidate: null, time_sensitive_consequence: flag, duration_candidate_minutes: null, ambiguities: [] })]);
  await stack.query(`INSERT INTO classification_inputs(task_id,owner_id,open_questions)
    SELECT id,owner_id,$2 FROM tasks WHERE id=$1 ON CONFLICT(task_id) DO UPDATE SET open_questions=$2`, [item.id, JSON.stringify(prompts)]);
  await page.reload();
  await row(page, item.title).click();
  const d = drawer(page);
  await d.getByLabel(/What happens/).fill('important');
  await d.getByLabel(/Is there a date/).fill('none');
  await shots(page, 'clarification');
  await save(page).click();
  await expect(d).toBeHidden();
  await row(page, item.title).click();
  await expect(d.getByText('Q2 Schedule', { exact: true })).toBeVisible();
  await d.getByLabel('Urgent').selectOption('yes');
  await save(page).click();
  await expect(d).toBeHidden();
  const read = async () => (await stack.call<MatrixTaskDetail>('GET', '/tasks/' + item.id)).classification;
  expect(await read()).toMatchObject({ quadrant: 'Q1', urgent_lock: true, important_lock: false });
  await row(page, item.title).click();
  await expect(d.getByLabel('Urgent').locator('option:checked')).toContainText('Locked');
  await shots(page, 'locked');
  await d.getByLabel('Urgent').selectOption('auto');
  await save(page).click();
  await expect(d).toBeHidden();
  expect(await read()).toMatchObject({ quadrant: 'Q2', urgent_lock: false });
});

test('list capture and explicit destination preserve the task', async ({ page }) => {
  await page.getByText('New list', { exact: true }).click();
  await page.getByLabel('List name').fill('Research');
  await page.getByRole('button', { name: 'Create list' }).click();
  await expect(page.getByRole('heading', { name: 'Research' })).toBeVisible();
  await create(page).click();
  await drawer(page).getByLabel('Title').fill('Read abstracts');
  await expect(drawer(page).getByLabel('List').locator('option:checked')).toHaveText('Research');
  await save(page).click();
  await expect(row(page, 'Read abstracts')).toBeVisible();
  await page.getByText('Manage list').click();
  await page.getByLabel('List name').fill('Papers');
  await page.getByLabel('Sort order').fill('17');
  await page.route('**/api/v1/lists/*', route => route.fulfill({ status: 409, json: {} }), { times: 1 });
  const submit = page.getByRole('button', { name: 'Save list' });
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('List changed');
  await submit.click();
  await expect(page.getByRole('heading', { name: 'Papers' })).toBeVisible();
  await page.reload();
  await page.getByText('Manage list').click();
  await expect(page.getByLabel('Sort order')).toHaveValue('17');
  await page.getByRole('button', { name: 'Archive list' }).click();
  await page.getByRole('link', { name: 'Papers (archived)' }).click();
  await page.getByText('Manage list').click();
  await page.getByRole('button', { name: 'Restore list' }).click();
  await expect(create(page)).toBeVisible();
  await page.getByLabel('Move tasks to').selectOption({ label: 'Inbox' });
  await page.getByRole('button', { name: 'Move tasks and delete list' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(row(page, 'Read abstracts')).toBeVisible();
});

test('a failed priority write can be retried without duplicate capture', async ({ page }) => {
  await create(page).click();
  await drawer(page).getByLabel('Title').fill('Arrange review');
  await drawer(page).getByLabel('Important').selectOption('yes');
  await page.route('**/api/v1/tasks/*/priority', route => route.abort(), { times: 1 });
  await save(page).click();
  await expect(drawer(page).getByRole('alert')).toContainText('Task saved');
  await save(page).click();
  await expect(drawer(page)).toBeHidden();
  const { items } = await stack.call<{ items: Task[] }>('GET', '/tasks?q=Arrange');
  expect(items).toHaveLength(1);
  expect((await stack.call<MatrixTaskDetail>('GET', '/tasks/' + items[0]!.id)).classification)
    .toMatchObject({ important_lock: true, urgent_lock: false });
});

const draftKeys = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith('task-draft:')));

test('sign out removes all drafts before signing back in', async ({ page }) => {
  await create(page).click();
  await drawer(page).getByLabel('Title').fill('Private notes');
  await page.keyboard.press('Escape');
  await expect.poll(() => draftKeys(page)).toHaveLength(1);
  await page.evaluate(() => sessionStorage.setItem('task-draft:other:123', 'private'));
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Email address')).toBeVisible();
  expect(await draftKeys(page)).toEqual([]);
  await page.getByLabel('Email address').fill('dc012-live@example.test');
  await page.getByLabel('Password', { exact: true }).fill('live-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
  await page.goto('/tasks');
  await create(page).click();
  await expect(drawer(page).getByLabel('Title')).toHaveValue('');
});

test('editor retains a priority change only until reverted', async ({ page }) => {
  await create(page).click();
  const important = drawer(page).getByLabel('Important');
  await important.selectOption('yes');
  await page.keyboard.press('Escape');
  await create(page).click();
  await expect(important).toHaveValue('yes');
  await important.selectOption('');
  await page.keyboard.press('Escape');
  expect(await draftKeys(page)).toEqual([]);
});
