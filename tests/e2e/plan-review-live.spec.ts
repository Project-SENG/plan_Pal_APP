// DC-019 acceptance on the real stack: generate, deselect and apply a plan through the built API
// server and PostgreSQL (see live-stack.ts), including a stale proposal refused by the real API.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { instant, nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
type Task = { id: string; version: number };
let stack: LiveStack;
const week = nextWeek();

test.beforeAll(async () => {
  stack = await startLiveStack('dc019');
  await stack.call('POST', '/availability', { start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '12:00') });
  for (const [title, quadrant] of [['Write report', 'Q1'], ['Read chapter', 'Q2']] as const) {
    const created = await stack.call<Task>('POST', '/tasks', { title, duration_minutes: 30 });
    await stack.call('PATCH', `/tasks/${created.id}/priority`, { expected_version: created.version, quadrant });
  }
});
test.afterAll(async () => { await stack?.stop(); });

const PLAN_OPERATIONS = { 'POST plans': 'createPlan', 'POST plans/{id}/apply': 'applyPlan', 'GET schedule': 'getSchedule', 'GET availability': 'listAvailability' };
const saved = () => stack.query<{ title: string; start_at: Date; end_at: Date; source: string; locked: boolean }>(
  'SELECT t.title, b.start_at, b.end_at, b.source, b.locked FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id ORDER BY b.start_at');
const row = (page: Page, title: string) => page.getByRole('region', { name: /Proposed changes/ }).getByRole('listitem').filter({ hasText: title });
const generateNextWeek = async (page: Page) => {
  await page.goto('/plan');
  await page.getByRole('radio', { name: 'Next week', exact: true }).check();
  await page.getByRole('button', { name: 'Generate plan' }).click();
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
};
const localTimes = (text: string) => {
  const match = new RegExp(`${week.label} (\\d\\d:\\d\\d)–(\\d\\d:\\d\\d)`).exec(text);
  if (!match) throw new Error(`No ${week.label} time in "${text}"`);
  return { start_at: new Date(instant(week.iso, match[1]!)), end_at: new Date(instant(week.iso, match[2]!)) };
};

test('real API and database: generate saves nothing, only the selected change is applied, and a stale plan saves nothing', async ({ page }) => {
  const shots = process.env.PLAN_SCREENSHOT_DIR;
  if (shots) await mkdir(shots, { recursive: true });
  const shot = async (name: string) => { if (shots) await page.screenshot({ path: path.join(shots, `dc-019-live-${name}.png`), fullPage: true }); };
  await stack.open(page, PLAN_OPERATIONS);

  // Generate: a preview only.
  await generateNextWeek(page);
  await expect(page.getByText(/This is a preview\. Nothing is saved until you apply it\./)).toBeVisible();
  await expect(row(page, 'Write report')).toContainText(`Add ${week.label}`);
  await expect(row(page, 'Read chapter')).toContainText(`Add ${week.label}`);
  expect(await saved()).toEqual([]);
  await shot('1-preview');

  // Deselect one and apply: exactly the selected block is saved, as the success message says.
  await page.getByRole('checkbox', { name: 'Include Read chapter' }).uncheck();
  await expect(row(page, 'Read chapter')).toContainText('Not selected: stays as it is');
  await page.getByRole('button', { name: 'Apply 1 selected' }).click();
  await expect(page.getByRole('heading', { name: 'Plan applied' })).toBeVisible();
  await expect(page.getByText('1 block was saved to your schedule.')).toBeVisible();
  const list = page.getByRole('list', { name: 'Saved blocks' });
  await expect(list).toContainText('Write report');
  const shown = localTimes(await list.innerText());
  expect(await saved()).toEqual([{ title: 'Write report', ...shown, source: 'auto', locked: false }]);
  await shot('2-applied');

  // The applied block survives a reload of the schedule; the deselected task is still waiting.
  await page.getByRole('link', { name: 'Open schedule' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Next week' }).click();
  await expect(page.getByRole('listitem', { name: week.label }).locator('.planner-block')).toContainText('Automatic');
  await expect(page.getByRole('button', { name: 'Schedule Read chapter' })).toBeVisible();

  // Stale: availability changes on another device after the plan was made. The real API refuses it.
  await generateNextWeek(page);
  await expect(row(page, 'Read chapter')).toContainText(`Add ${week.label}`);
  const before = await saved();
  await stack.call('POST', '/availability', { start_at: instant(week.day(1).iso, '09:00'), end_at: instant(week.day(1).iso, '10:00') });
  await page.getByRole('button', { name: /^Apply \d+ selected$/ }).click();
  await expect(page.getByRole('alert')).toContainText('Nothing was saved and your schedule is as it was.');
  await expect(page.getByRole('button', { name: /^Apply \d+ selected$/ })).toBeDisabled();
  expect(await saved()).toEqual(before);
  await shot('3-stale');

  // A fresh plan applies.
  await page.getByRole('button', { name: 'Generate a new plan' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: /^Apply \d+ selected$/ }).click();
  await expect(page.getByRole('heading', { name: 'Plan applied' })).toBeVisible();
  expect((await saved()).map((block) => block.title).sort()).toEqual(['Read chapter', 'Write report']);

  stack.assertVerified();
  stack.assertContract();
});
