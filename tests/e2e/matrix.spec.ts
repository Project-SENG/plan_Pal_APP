import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const owner = '10000000-0000-4000-8000-000000000088';
const sessionId = '10000000-0000-4000-8000-000000000089';

type Quadrant = 'Q1' | 'Q2' | 'Q3' | 'Q4';
type Task = {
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
  classification_status: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
type Classification = {
  task_id: string;
  important: boolean | null;
  urgent: boolean | null;
  quadrant: Quadrant | null;
  state: 'manual_required' | 'classified' | 'failed';
  source: 'manual' | 'evidence_policy' | null;
  explanation: string;
  reason_codes: string[];
  evidence_refs: string[];
  evidence: null;
  policy_version: string | null;
  model_id: string | null;
  classified_at: string | null;
  context_version: number;
  important_lock: boolean;
  urgent_lock: boolean;
  stale: boolean;
};

function makeTask(id: string, title: string): Task {
  const now = '2026-12-01T12:00:00.000Z';
  return {
    id,
    owner_id: owner,
    version: 1,
    title,
    notes: '',
    duration_minutes: null,
    due_at: null,
    goal_id: null,
    consequence: null,
    list_id: '10000000-0000-4000-8000-000000000099',
    status: 'open',
    classification_status: 'manual_required',
    created_at: now,
    updated_at: now,
    completed_at: null,
  };
}

function makeClassification(
  taskId: string,
  quadrant: Quadrant | null,
  source: Classification['source'] = 'manual',
  state?: Classification['state'],
): Classification {
  const dimensionMap: Record<Quadrant, [boolean, boolean]> = {
    Q1: [true, true],
    Q2: [true, false],
    Q3: [false, true],
    Q4: [false, false],
  };
  const dimensions: [boolean | null, boolean | null] = quadrant ? dimensionMap[quadrant] : [null, null];
  const classificationState = state ?? (quadrant ? 'classified' : 'manual_required');
  return {
    task_id: taskId,
    important: dimensions[0],
    urgent: dimensions[1],
    quadrant,
    state: classificationState,
    source: quadrant || classificationState === 'failed' ? source : null,
    explanation: source === 'evidence_policy'
      ? classificationState === 'failed' ? 'Provider timed out.' : 'Critical milestone tied to the launch.'
      : '',
    reason_codes: source === 'evidence_policy' ? ['goal.match'] : [],
    evidence_refs: [],
    evidence: null,
    policy_version: source === 'evidence_policy' ? 'dc010-policy-1' : null,
    model_id: source === 'evidence_policy' ? 'test-model' : null,
    classified_at: classificationState === 'classified' ? '2026-12-01T12:00:00.000Z' : null,
    context_version: 1,
    important_lock: Boolean(quadrant),
    urgent_lock: Boolean(quadrant),
    stale: false,
  };
}

async function setUpMatrix(page: Page, initial: Array<{
  id: string;
  title: string;
  quadrant: Quadrant | null;
  source?: Classification['source'];
  state?: Classification['state'];
}> = []) {
  const tasks = new Map<string, Task>();
  const classifications = new Map<string, Classification>();
  for (const item of initial) {
    tasks.set(item.id, makeTask(item.id, item.title));
    classifications.set(item.id, makeClassification(item.id, item.quadrant, item.source, item.state));
  }
  let createdCount = 0;

  await page.route('https://dc007-auth.example.test/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('https://dc007-auth.example.test/auth/v1/token**', async (route) => {
    const now = Math.floor(Date.now() / 1000);
    const token = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' +
      btoa(JSON.stringify({ sub: owner, session_id: sessionId, aud: 'authenticated', exp: now + 3600 })) + '.test-signature';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: token,
        refresh_token: 'matrix-test-refresh',
        token_type: 'bearer',
        expires_in: 3600,
        expires_at: now + 3600,
        user: { id: owner, email: 'matrix@example.test', aud: 'authenticated', role: 'authenticated' },
      }),
    });
  });
  await page.route('**/api/v1/identity/session', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ owner_id: owner, session_id: sessionId }) }));
  await page.route('**/api/v1/tasks**', async (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts.length === 3 && method === 'POST') {
      createdCount += 1;
      const body = route.request().postDataJSON() as { title: string; due_at?: string };
      const id = `10000000-0000-4000-8000-${String(90 + createdCount).padStart(12, '0')}`;
      const task = makeTask(id, body.title);
      if (body.due_at) task.due_at = body.due_at;
      tasks.set(id, task);
      classifications.set(id, makeClassification(id, null));
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(task) });
      return;
    }

    if (parts.length === 3 && method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [...tasks.values()], nextCursor: null }),
      });
      return;
    }

    const taskId = parts[3];
    const task = taskId ? tasks.get(taskId) : undefined;
    if (!task) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
      return;
    }
    if (parts.length === 5 && parts[4] === 'priority' && method === 'PATCH') {
      const body = route.request().postDataJSON() as { expected_version: number; quadrant: Quadrant };
      if (body.expected_version !== task.version) {
        await route.fulfill({ status: 409, contentType: 'application/json', body: '{}' });
        return;
      }
      task.version += 1;
      const classification = makeClassification(task.id, body.quadrant);
      classifications.set(task.id, classification);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(classification) });
      return;
    }
    if (parts.length === 4 && method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ task, classification: classifications.get(task.id), block: null }),
      });
      return;
    }
    if (parts.length === 4 && method === 'PATCH') {
      const body = route.request().postDataJSON() as { expected_version: number; status: Task['status'] };
      if (body.expected_version !== task.version) {
        await route.fulfill({ status: 409, contentType: 'application/json', body: '{}' });
        return;
      }
      task.version += 1;
      task.status = body.status;
      task.completed_at = body.status === 'completed' ? '2026-12-01T12:30:00.000Z' : null;
      task.updated_at = '2026-12-01T12:30:00.000Z';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(task) });
      return;
    }
    await route.fulfill({ status: 405, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill('matrix@example.test');
  await page.getByLabel('Password', { exact: true }).fill('matrix-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
  await page.goto('/matrix');
}

test('empty Matrix Add task creates, prioritises, completes, and reopens a task', async ({ page }) => {
  await setUpMatrix(page);
  const emptyState = page.getByRole('region', { name: 'No tasks to prioritise' });
  await expect(emptyState).toBeVisible();
  await emptyState.getByRole('button', { name: 'Add task', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Add task' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Title').fill('Publish the launch plan');
  await dialog.getByRole('button', { name: 'Add task', exact: true }).click();
  await expect(dialog).not.toBeVisible();

  let taskRow = page.locator('.matrix-row').filter({ hasText: 'Publish the launch plan' });
  await expect(taskRow).toBeVisible();
  await expect(page.locator('.matrix-summary')).toContainText('Clarification: 1');
  await taskRow.getByRole('combobox', { name: 'Move Publish the launch plan to a quadrant' }).selectOption('Q1');
  await expect(page.getByRole('heading', { name: /Q1 Do first/ })).toBeVisible();
  await expect(page.locator('.matrix-summary')).toContainText('Q1 Do first: 1');
  await expect(page.locator('.matrix-summary')).toContainText('Clarification: 0');
  await expect(taskRow).toContainText('Publish the launch plan');

  await page.reload();
  taskRow = page.locator('.matrix-row').filter({ hasText: 'Publish the launch plan' });
  await expect(taskRow).toBeVisible();
  await expect(page.locator('.matrix-summary')).toContainText('Q1 Do first: 1');
  await taskRow.getByRole('link', { name: 'Publish the launch plan' }).click();
  await expect(page.getByRole('heading', { name: 'Publish the launch plan' })).toBeVisible();
  await expect(page.getByText('Q1 Do first', { exact: true })).toBeVisible();
  await expect(page.getByText('Manual', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Matrix' }).click();

  taskRow = page.locator('.matrix-row').filter({ hasText: 'Publish the launch plan' });
  await taskRow.getByRole('button', { name: 'Complete Publish the launch plan', exact: true }).click();
  await page.getByLabel('Status').selectOption('completed');
  taskRow = page.locator('.matrix-row').filter({ hasText: 'Publish the launch plan' });
  await expect(taskRow.getByRole('button', { name: 'Reopen Publish the launch plan', exact: true })).toBeVisible();
  await taskRow.getByRole('button', { name: 'Reopen Publish the launch plan', exact: true }).click();
  await page.getByLabel('Status').selectOption('open');
  taskRow = page.locator('.matrix-row').filter({ hasText: 'Publish the launch plan' });
  await expect(taskRow.getByRole('button', { name: 'Complete Publish the launch plan', exact: true })).toBeVisible();
});

test('Matrix remains readable at mobile, tablet, and desktop widths', async ({ page }) => {
  const tasks: Array<{
    id: string;
    title: string;
    quadrant: Quadrant | null;
    source?: Classification['source'];
    state?: Classification['state'];
  }> = [
    { id: '10000000-0000-4000-8000-000000000101', title: 'Resolve launch-blocking issue', quadrant: 'Q1' as const, source: 'evidence_policy' as const },
    { id: '10000000-0000-4000-8000-000000000102', title: 'Prepare next sprint plan', quadrant: 'Q2' as const },
    { id: '10000000-0000-4000-8000-000000000103', title: 'Reply to time-sensitive customer', quadrant: 'Q3' as const },
    { id: '10000000-0000-4000-8000-000000000104', title: 'Review optional reading list', quadrant: 'Q4' as const },
    { id: '10000000-0000-4000-8000-000000000105', title: 'Clarify the provider failure', quadrant: null, source: 'evidence_policy', state: 'failed' },
  ];
  await setUpMatrix(page, tasks);
  await expect(page.getByRole('heading', { name: /Q1 Do first/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Q2 Schedule/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Q3 Handle quickly/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Q4 Consider later/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Needs clarification/ })).toBeVisible();
  await expect(page.getByText('Paid contextual assignment: Critical milestone tied to the launch.')).toBeVisible();
  await expect(page.getByText('Automated classification failed: Provider timed out.')).toBeVisible();

  const screenshotDirectory = process.env.MATRIX_SCREENSHOT_DIR;
  if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const columnCount = await page.locator('.matrix-grid').evaluate((element) =>
      getComputedStyle(element).gridTemplateColumns.split(' ').length);
    expect(columnCount).toBe(width <= 900 ? 1 : 2);
    if (screenshotDirectory) {
      const screenshotHeight = await page.evaluate(() => document.documentElement.scrollHeight + 80);
      await page.setViewportSize({ width, height: screenshotHeight });
      await page.screenshot({
        path: path.join(screenshotDirectory, `dc-013-matrix-${width}.png`),
        fullPage: true,
      });
    }
  }

  await page.setViewportSize({ width: 1440, height: 1000 });
  const priorityControl = page.getByRole('combobox', { name: 'Move Resolve launch-blocking issue to a quadrant' });
  await priorityControl.focus();
  await priorityControl.press('ArrowDown');
  await expect(page.locator('.matrix-summary')).toContainText('Q2 Schedule: 2');
});
