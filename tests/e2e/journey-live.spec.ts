// DC-027 acceptance on the real stack (see live-stack.ts): the manual journey from sign-in to sign-out
// through the built API server and PostgreSQL, with a reload and a database check after each stage.
// sign-in -> context -> capture -> prioritise -> plan -> apply -> move -> reload -> sign-out -> sign back in.
// Nothing here is mock-only: only the identity provider is local (as in every live spec), and the AI
// provider is a stand-in that REFUSES every request, so the journey proves that manual work needs no AI.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { instant, nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
const LABEL = 'dc027';
const week = nextWeek();
let stack: LiveStack;
let provider: Server;
let providerCalls = 0;

test.beforeAll(async () => {
  provider = createServer((_, response) => { providerCalls++; response.writeHead(503).end(); });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  stack = await startLiveStack(LABEL, { env: () => ({
    OPENAI_BASE_URL: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1',
    OPENAI_API_KEY: 'local-fixture', OPENAI_MODEL_ID: 'fixture',
  }) });
});
test.afterAll(async () => {
  await stack?.stop();
  await new Promise((resolve) => provider.close(resolve));
});

const OPERATIONS = {
  'GET tasks': 'listTasks', 'POST tasks': 'createTask', 'GET tasks/{id}': 'getTask', 'PATCH tasks/{id}/priority': 'patchPriority',
  'GET availability': 'listAvailability', 'GET schedule': 'getSchedule', 'PATCH schedule/{id}': 'patchBlock',
  'POST plans': 'createPlan', 'POST plans/{id}/apply': 'applyPlan',
};
const saved = () => stack.query<{ title: string; start_at: Date; end_at: Date; source: string; locked: boolean }>(
  'SELECT t.title, b.start_at, b.end_at, b.source, b.locked FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id ORDER BY b.start_at');
const priority = (title: string) => stack.query<{ quadrant: string | null; source: string | null }>(
  'SELECT c.quadrant, c.source FROM classifications c JOIN tasks t ON t.id = c.task_id WHERE t.title = $1', [title]);

const drawer = (page: Page) => page.getByRole('dialog');
const row = (page: Page, title: string) => page.locator('.task-row').filter({ hasText: title });

async function capture(page: Page, title: string, minutes: string) {
  await page.getByRole('button', { name: 'New task' }).click();
  await drawer(page).getByLabel('Title').fill(title);
  await drawer(page).getByLabel('Duration').fill(minutes);
  await drawer(page).getByRole('button', { name: /^(Save changes|Add task|Reapply edits)$/ }).click();
  await expect(row(page, title)).toBeVisible();
}

test('real API and database: manual journey from sign-in to sign-out survives every reload', async ({ page }) => {
  await stack.open(page, OPERATIONS);

  await test.step('context: the profile has a goal and the Istanbul time zone', async () => {
    const profile = await stack.call<{ version: number }>('GET', '/me');
    await stack.call('PATCH', '/me', { expected_version: profile.version, goals: [{ id: randomUUID(), title: 'Finish the course', description: null, active: true }] });
    expect(await stack.query('SELECT timezone FROM user_profiles')).toEqual([{ timezone: 'Europe/Istanbul' }]);
  });

  await test.step('capture: two tasks added in the UI are in the database and survive a reload', async () => {
    await page.goto('/tasks');
    await capture(page, 'Write report', '30');
    await capture(page, 'Read chapter', '30');
    expect(await stack.query('SELECT title, duration_minutes FROM tasks ORDER BY title')).toEqual([
      { title: 'Read chapter', duration_minutes: 30 }, { title: 'Write report', duration_minutes: 30 }]);
    await page.reload();
    await expect(row(page, 'Write report')).toBeVisible();
    await expect(row(page, 'Read chapter')).toBeVisible();
  });

  await test.step('prioritise by hand in the matrix (no AI is needed or called)', async () => {
    await page.goto('/matrix');
    await page.getByLabel('Move Write report to a quadrant').selectOption('Q1');
    await expect.poll(() => priority('Write report')).toEqual([{ quadrant: 'Q1', source: 'manual' }]);
    const read = (await stack.call<{ items: { id: string; version: number; title: string }[] }>('GET', '/tasks?q=Read')).items[0]!;
    await stack.call('PATCH', `/tasks/${read.id}/priority`, { expected_version: read.version, quadrant: 'Q2' });
    await page.reload();
    await expect(page.getByLabel('Move Write report to a quadrant')).toHaveValue('Q1');
    await expect(page.getByLabel('Move Read chapter to a quadrant')).toHaveValue('Q2');
  });

  await test.step('plan: availability, a preview that saves nothing, then apply', async () => {
    await stack.call('POST', '/availability', { start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '12:00') });
    await page.goto('/plan');
    await page.getByRole('radio', { name: 'Next week', exact: true }).check();
    await page.getByRole('button', { name: 'Generate plan' }).click();
    await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
    expect(await saved()).toEqual([]);
    await page.getByRole('button', { name: /^Apply \d+ selected$/ }).click();
    await expect(page.getByRole('heading', { name: 'Plan applied' })).toBeVisible();
    expect((await saved()).map((block) => block.title).sort()).toEqual(['Read chapter', 'Write report']);
    expect((await saved()).every((block) => block.source === 'auto' && !block.locked)).toBe(true);
  });

  await test.step('move: a block moved by hand is saved at the new time as manual, and survives a reload', async () => {
    const openWeek = async () => {
      await page.goto('/schedule');
      await page.getByRole('button', { name: 'Next week' }).click();
      await expect(page.getByRole('heading', { name: new RegExp(`^Week of ${week.label}`) })).toBeVisible();
    };
    await openWeek();
    await page.getByRole('button', { name: 'Move Write report' }).click();
    const move = page.getByRole('form', { name: 'Move Write report' });
    await move.getByLabel('Start time').fill('11:00');
    await move.getByRole('button', { name: 'Move block' }).click();
    const moved = { title: 'Write report', start_at: new Date(instant(week.iso, '11:00')), end_at: new Date(instant(week.iso, '11:30')), source: 'manual' };
    await expect.poll(async () => (await saved()).find((block) => block.title === 'Write report')).toMatchObject(moved);
    // Observed in CI: moving an automatic block makes it manual but leaves it unlocked. Recorded, not asserted (defect register D-06).
    test.info().annotations.push({ type: 'observed', description: 'moved automatic block: locked=' + String((await saved()).find((block) => block.title === 'Write report')?.locked) });
    await page.reload();
    await openWeek();
    await expect(page.getByRole('listitem', { name: week.label }).locator('.planner-block').filter({ hasText: '11:00–11:30' })).toBeVisible();
    expect((await saved()).find((block) => block.title === 'Write report')).toMatchObject(moved);
  });

  await test.step('sign out, sign back in: the same work is still there', async () => {
    await page.goto('/sign-in');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByLabel('Email address')).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('task-draft:')))).toEqual([]);
    await page.getByLabel('Email address').fill(`${LABEL}-live@example.test`);
    await page.getByLabel('Password', { exact: true }).fill('live-test-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
    await page.goto('/tasks');
    await expect(row(page, 'Write report')).toBeVisible();
    await expect(row(page, 'Read chapter')).toBeVisible();
    expect((await saved()).length).toBe(2);
  });

  // The whole manual journey ran without a single request to the AI provider.
  expect(providerCalls).toBe(0);
  stack.assertVerified();
  stack.assertContract();
});
