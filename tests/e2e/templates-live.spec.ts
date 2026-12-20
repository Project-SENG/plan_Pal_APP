// DC-072 acceptance on the real stack: browse, preview and import a template pack through the built API server
// and PostgreSQL (see live-stack.ts). Preview writes nothing; import creates one editable task set; undo removes it;
// a second import needs a confirmation and creates a separate set.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
let stack: LiveStack;
const week = nextWeek();

test.beforeAll(async () => { stack = await startLiveStack('dc072'); });
test.afterAll(async () => { await stack?.stop(); });

const TEMPLATE_OPERATIONS = {
  'GET templates': 'listTemplates', 'POST templates/{id}/preview': 'previewTemplate',
  'POST template-imports': 'importTemplate', 'POST template-imports/{id}/undo': 'undoTemplateImport',
};
const counts = async () => (await stack.query<{ tasks: number; imports: number; active: number; lists: string[] }>(`
  SELECT (SELECT count(*)::int FROM tasks) AS tasks, (SELECT count(*)::int FROM template_imports) AS imports,
         (SELECT count(*)::int FROM template_imports WHERE undone_at IS NULL) AS active,
         (SELECT coalesce(array_agg(name ORDER BY name), '{}') FROM task_lists WHERE NOT is_inbox AND archived_at IS NULL) AS lists`))[0]!;

test('real API and database: preview writes nothing, import creates one editable set, undo removes it, a repeat needs confirmation', async ({ page }) => {
  const shots = process.env.TEMPLATES_SCREENSHOT_DIR;
  if (shots) await mkdir(shots, { recursive: true });
  const shot = async (name: string) => { if (shots) await page.screenshot({ path: path.join(shots, `dc-072-live-${name}.png`), fullPage: true }); };
  await stack.open(page, TEMPLATE_OPERATIONS);
  const empty = await counts();

  // TPL-01 gallery with category tabs and search; TPL-04 no results.
  await page.goto('/templates');
  const cards = page.getByRole('list', { name: 'Templates' }).getByRole('listitem');
  await expect(cards).toHaveCount(3);
  await expect(page.getByText('Paid plans')).toHaveCount(0); // every shipped pack is free
  await shot('1-gallery');
  await page.getByRole('radio', { name: 'Exam', exact: true }).check();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('Exam in two weeks');
  await page.getByLabel('Search templates').fill('zebra');
  await expect(page.getByRole('heading', { name: 'No templates found' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(cards).toHaveCount(3);

  // TPL-02 preview: exactly the tasks that will be created, with dates in the profile time zone. Nothing is saved.
  await page.getByRole('button', { name: /^Use template Exam/ }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByLabel('Start date').fill(week.iso);
  const planned = drawer.getByRole('list', { name: 'Tasks to create' }).getByRole('listitem');
  await expect(planned).toHaveCount(11);
  await expect(planned.first()).toContainText('List every topic on the syllabus');
  await expect(planned.first()).toContainText(`Due ${week.label} 18:00`);
  await expect(planned.nth(1)).toContainText(`Due ${week.day(1).label} 18:00`);
  expect(await counts()).toEqual(empty);
  await shot('2-preview');

  // TPL-03 import: one set of ordinary tasks in a new list, with Open list and Undo.
  await drawer.getByRole('button', { name: 'Add to list' }).click();
  await expect(drawer).toHaveCount(0);
  const banner = page.getByRole('status').filter({ hasText: 'Added 11 tasks' });
  await expect(banner).toContainText('to a new list “Exam preparation”');
  expect(await counts()).toMatchObject({ tasks: empty.tasks + 11, imports: 1, active: 1, lists: ['Exam preparation'] });
  await shot('3-imported');
  await banner.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Removed 11 tasks.')).toBeVisible();
  expect(await counts()).toMatchObject({ tasks: empty.tasks, imports: 1, active: 0, lists: [] });

  // After an undo the pack imports again without a question; a second import then needs a confirmation.
  await page.getByRole('button', { name: /^Use template Exam/ }).click();
  await drawer.getByLabel('Start date').fill(week.iso);
  await expect(planned).toHaveCount(11);
  await drawer.getByRole('button', { name: 'Add to list' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Added 11 tasks' })).toBeVisible();
  await page.getByRole('button', { name: /^Use template Exam/ }).click();
  await drawer.getByLabel('Start date').fill(week.iso);
  await expect(planned).toHaveCount(11);
  await drawer.getByRole('button', { name: 'Add to list' }).click();
  await expect(drawer.getByText('You already added this template.')).toBeVisible();
  expect(await counts()).toMatchObject({ tasks: empty.tasks + 11, active: 1 });
  await shot('4-repeat');
  await drawer.getByRole('button', { name: 'Add another copy' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: 'Added 11 tasks' })).toContainText('to a new list “Exam preparation (2)”');
  expect(await counts()).toMatchObject({ tasks: empty.tasks + 22, active: 2, lists: ['Exam preparation', 'Exam preparation (2)'] });

  // Imported tasks are ordinary tasks: the list opens and shows them.
  await page.getByRole('link', { name: 'Open list' }).click();
  await expect(page.getByRole('heading', { name: 'Exam preparation (2)' })).toBeVisible();
  await expect(page.getByText('List every topic on the syllabus')).toBeVisible();

  stack.assertVerified();
  stack.assertContract();
});
