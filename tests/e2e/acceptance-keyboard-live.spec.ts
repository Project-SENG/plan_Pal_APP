// DC-028: the four primary flows named by DC-005 (manual capture, classification clarification, plan review and
// voice preview), completed with the keyboard only on the real stack. No test in this file uses the pointer, and
// each one ends with a check of what the database saved. The AI provider is a local stand-in.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { interpretation } from '../fixtures/commands/intent-fixtures';
import { instant, nextWeek, requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
test.use({ permissions: ['microphone'], launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

let stack: LiveStack;
let provider: Server;
test.beforeAll(async () => {
  provider = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const model = interpretation({ intent: 'create_task', changes: { title: 'Return library books' } });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(request.url === '/v1/audio/transcriptions' ? { text: 'Add return library books' }
        : { object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(model) }] }] }));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  stack = await startLiveStack('dc028kb', { env: (owner) => ({
    COMMANDS_ENABLED: 'true', COMMANDS_ALLOWED_OWNERS: owner, TRANSCRIPTION_ENABLED: 'true', TRANSCRIPTION_ALLOWED_OWNERS: owner,
    OPENAI_BASE_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
    OPENAI_MODEL_ID: 'fixture', OPENAI_TRANSCRIPTION_MODEL_ID: 'gpt-transcribe', OPENAI_API_KEY: 'local-fixture',
  }) });
});
test.afterAll(async () => {
  await stack?.stop();
  await new Promise((resolve) => (provider ? provider.close(resolve) : resolve(undefined)));
});

/** Presses Tab until the control has focus, as a keyboard user would. */
async function reach(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 80 && !(await target.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(target).toBeFocused();
}
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, ...(typeof name === 'string' ? { exact: true } : {}) });

async function open(page: Page, path: string) {
  await stack.open(page, {}); // signing in is the shared setup; the flow under test starts after it
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  // The sign-in click leaves the browser's Tab starting point mid-page; start from the top, as on a fresh visit.
  await page.evaluate(() => { const start = document.createElement('span'); start.tabIndex = -1; document.body.prepend(start); start.focus(); start.remove(); });
}

test('manual capture: skip link, add, complete and move on', async ({ page }) => {
  await open(page, '/tasks');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await reach(page, button(page, 'Add task'));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add task' })).toBeVisible();
  await expect(page.getByLabel('Title')).toBeFocused();
  await page.keyboard.type('Keyboard only task');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Add task' })).toBeHidden();
  await expect(page.locator('.task-row', { hasText: 'Keyboard only task' })).toBeVisible();
  await reach(page, page.getByRole('checkbox', { name: /Keyboard only task/ }));
  await page.keyboard.press('Space');
  await expect(page.getByRole('checkbox', { name: /Keyboard only task/ })).toBeChecked();
  expect(await stack.query("SELECT status FROM tasks WHERE title = 'Keyboard only task'")).toEqual([{ status: 'completed' }]);
  await reach(page, page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Matrix' }));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/matrix$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Matrix' })).toBeFocused();
});

test('classification clarification: an unclear task gets a quadrant, focus stays on it, and Undo works', async ({ page }) => {
  // The free, manual path. AI clarification questions inside /ai are not shipped yet (that screen is a placeholder).
  await stack.call('POST', '/tasks', { title: 'Ask about the essay scope', duration_minutes: 30 });
  await open(page, '/matrix');
  const unclear = page.getByRole('region', { name: /Needs clarification/ });
  await expect(unclear).toContainText('Ask about the essay scope');
  const move = page.getByRole('combobox', { name: 'Move Ask about the essay scope to a quadrant' });
  await reach(page, move);
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('region', { name: /^Q1 Do first/ })).toContainText('Ask about the essay scope');
  await expect(move).toBeFocused();
  const saved = () => stack.query("SELECT c.quadrant FROM classifications c JOIN tasks t ON t.id = c.task_id WHERE t.title = 'Ask about the essay scope'");
  expect(await saved()).toEqual([{ quadrant: 'Q1' }]);
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('region', { name: /^Q2 Schedule/ })).toContainText('Ask about the essay scope');
  await expect(move).toBeFocused();
  expect(await saved()).toEqual([{ quadrant: 'Q2' }]);
  await reach(page, button(page, 'Undo'));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('region', { name: /^Q1 Do first/ })).toContainText('Ask about the essay scope');
  expect(await saved()).toEqual([{ quadrant: 'Q1' }]);
});

test('plan review: choose a range, generate, deselect one change and apply the rest', async ({ page }) => {
  const week = nextWeek();
  await stack.call('POST', '/availability', { start_at: instant(week.iso, '09:00'), end_at: instant(week.iso, '17:00') });
  for (const title of ['Write report', 'Read chapter']) {
    const task = await stack.call<{ id: string; version: number }>('POST', '/tasks', { title, duration_minutes: 30 });
    await stack.call('PATCH', `/tasks/${task.id}/priority`, { expected_version: task.version, quadrant: 'Q1' });
  }
  await open(page, '/today');
  await reach(page, page.getByRole('link', { name: 'Build schedule' }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Plan preview' })).toBeFocused();
  await reach(page, page.getByRole('radio', { name: 'Rest of this week' }));
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Next week', exact: true })).toBeChecked();
  await reach(page, button(page, 'Generate plan'));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeFocused();
  await reach(page, page.getByRole('checkbox', { name: 'Include Read chapter' }));
  await page.keyboard.press('Space');
  await expect(page.getByRole('checkbox', { name: 'Include Read chapter' })).not.toBeChecked();
  await reach(page, button(page, /^Apply \d+ selected$/));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Plan applied' })).toBeFocused();
  const blocks = await stack.query<{ title: string }>('SELECT t.title FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id');
  expect(blocks.map((b) => b.title)).toContain('Write report');
  expect(blocks.map((b) => b.title)).not.toContain('Read chapter');
});

test('voice preview: record, check the transcript, preview and confirm', async ({ page }) => {
  await open(page, '/voice');
  await reach(page, button(page, 'Start recording'));
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('voice-timer')).toBeVisible();
  await expect(button(page, 'Stop and transcribe')).toBeFocused();
  await page.waitForTimeout(1500); // enough real samples for the WAV check
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Transcript (you can edit it)')).toBeFocused();
  await expect(page.getByLabel('Transcript (you can edit it)')).toHaveValue('Add return library books');
  expect(await stack.query("SELECT id FROM tasks WHERE title = 'Return library books'")).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Create task' })).toBeFocused();
  await reach(page, button(page, 'Confirm'));
  await page.keyboard.press('Enter');
  await expect(page.getByText('Task saved · Return library books')).toBeFocused();
  expect(await stack.query("SELECT id FROM tasks WHERE title = 'Return library books'")).toHaveLength(1);
});
