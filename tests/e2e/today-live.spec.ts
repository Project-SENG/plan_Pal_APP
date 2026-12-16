import path from 'node:path';
import { expect, test } from '@playwright/test';
import { instant, requireDatabase, startLiveStack, TIMEZONE, type LiveStack } from './live-stack';
import type { Task } from '../../apps/web/src/features/tasks/model';

requireDatabase();
let stack: LiveStack;
test.beforeAll(async () => { stack = await startLiveStack('dc024'); });
test.afterAll(async () => { await stack?.stop(); });
test.beforeEach(async ({ page }) => {
  await stack.open(page, { 'GET tasks': 'listTasks', 'GET tasks/{id}': 'getTask', 'PATCH tasks/{id}': 'patchTask' });
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
  stack.assertContract();
});

test('Today uses the profile day, counts filtered work and links to the real task and planner', async ({ page }) => {
  test.setTimeout(60000);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const midnight = Date.parse(instant(day, '00:00'));
  const at = (minutes: number) => new Date(midnight + minutes * 60000).toISOString();
  for (const [title, quadrant, start] of [
    ['Review brief', 'Q1', 0], ['Review notes', 'Q2', 540], ['Yesterday', 'Q2', -30],
    ['Tomorrow', 'Q2', 1440], ['Draft outline', 'Q2', null],
  ] as const) {
    const task = await stack.call<Task>('POST', '/tasks', { title, duration_minutes: 30 });
    await stack.call('PATCH', '/tasks/' + task.id + '/priority', { expected_version: task.version, quadrant });
    if (start === null) continue;
    const slot = { start_at: at(start), end_at: at(start + 30) };
    await stack.call('POST', '/availability', slot);
    const range = new URLSearchParams({ from: at(-60), to: at(1500) });
    const schedule = await stack.call<{ schedule_version: number }>('GET', '/schedule?' + range);
    const detail = await stack.call<{ task: Task }>('GET', '/tasks/' + task.id);
    await stack.call('POST', '/schedule', { ...slot, task_id: task.id, expected_task_version: detail.task.version,
      expected_schedule_version: schedule.schedule_version });
  }
  await stack.call('POST', '/tasks', { title: 'Ask about scope' });
  await page.goto('/today');
  await expect(page.getByText('Scheduled today (2)')).toBeVisible();
  await expect(page.getByText('Important unscheduled (1)')).toBeVisible();
  await expect(page.getByText('Needs clarification (1)')).toBeVisible();
  await expect(page.getByText('60 min planned today')).toBeVisible();
  await expect(page.locator('.task-row')).toHaveText([/Review brief.*00:00/, /Review notes.*09:00/, /Draft outline/]);
  await expect(page.getByText(/productivity|score/i)).toHaveCount(0);
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await expect.poll(() => page.locator('.workspace').evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    if (process.env.TODAY_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.TODAY_SCREENSHOT_DIR, 'today-' + width + '.png') });
  }
  await page.getByLabel('Quadrant').selectOption('Q2');
  await expect(page.getByText('30 min planned today')).toBeVisible();
  await expect(page.getByText('Needs clarification (0)')).toBeVisible();
  await page.getByPlaceholder('Search tasks').fill('notes');
  await expect(page.getByText('Important unscheduled (0)')).toBeVisible();
  await expect(page.locator('.task-row')).toHaveCount(1);
  await page.getByRole('link', { name: 'Details for Review notes' }).click();
  await expect(page.getByRole('heading', { name: 'Review notes' })).toBeVisible();
  await page.goto('/today');
  await page.getByRole('link', { name: 'Open schedule' }).click();
  await expect(page).toHaveURL(/\/schedule$/);
});

test('past deadlines, completion, status filter, undo and recovery from a failed request', async ({ page }) => {
  await stack.call('POST', '/tasks', { title: 'Renew card', due_at: '2025-01-01T00:00:00.000Z' });
  const listRequest = /\/api\/v1\/tasks\?/;
  await page.route(listRequest, route => route.abort());
  await page.goto('/tasks');
  await expect(page.getByText('Could not load tasks.', { exact: false })).toBeVisible();
  await page.unroute(listRequest);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByPlaceholder('Search tasks').fill('Renew card');
  const row = page.locator('.task-row').filter({ hasText: 'Renew card' });
  await expect(row).toContainText('Overdue');
  await page.getByLabel('Complete Renew card').click();
  await expect(row).toContainText('Completed');
  await page.getByRole('combobox', { name: 'Status' }).selectOption('completed');
  await expect(page.getByText('Tasks (1)', { exact: true })).toBeVisible();
  await expect(row).not.toContainText('Overdue');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/No matching tasks/)).toBeVisible();
  await page.getByRole('combobox', { name: 'Status' }).selectOption('open');
  await expect(row).toContainText('Overdue');
});

test('filtered cursor pages count all matches once, including the last page', async ({ page }) => {
  test.setTimeout(60000);
  for (let i = 0; i < 51; i++) await stack.call('POST', '/tasks', { title: 'Reading queue ' + i });
  await page.goto('/tasks');
  await page.getByPlaceholder('Search tasks').fill('Reading queue');
  await expect(page.getByText('Tasks (51)', { exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.locator('.task-row')).toHaveCount(25);
  for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Load more' }).click();
  expect(await page.locator('.task-row span').allTextContents()).toEqual(Array.from({ length: 51 }, (_, i) => 'Reading queue ' + i));
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
});
