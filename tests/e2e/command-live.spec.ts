import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { interpretation } from '../fixtures/commands/intent-fixtures';
import { instant, requireDatabase, startLiveStack, TIMEZONE, type LiveStack } from './live-stack';
import { addDays, localDate, mondayOf } from '../../apps/web/src/features/planner/time';

requireDatabase();
test.use({ permissions: ['microphone'], launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });
let stack: LiveStack;
let provider: Server;
let model = interpretation({});
test.beforeAll(async () => {
  provider = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(request.url === '/v1/audio/transcriptions' ? { text: 'Add conference notes' } :
        { object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(model) }] }] }));
    });
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  stack = await commandStack();
});

function commandStack() {
  return startLiveStack('dc023', { env: owner => ({
    COMMANDS_ENABLED: 'true', COMMANDS_ALLOWED_OWNERS: owner, TRANSCRIPTION_ENABLED: 'true', TRANSCRIPTION_ALLOWED_OWNERS: owner,
    OPENAI_BASE_URL: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/v1',
    OPENAI_MODEL_ID: 'fixture', OPENAI_TRANSCRIPTION_MODEL_ID: 'gpt-transcribe', OPENAI_API_KEY: 'local-fixture',
  }) });
}

test.afterAll(async () => {
  await stack?.stop();
  await new Promise(resolve => provider.close(resolve));
});
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const command = (page: Page) => page.getByRole('textbox', { name: 'Command', exact: true });
test.beforeEach(async ({ page }) => {
  await stack.open(page, { 'POST commands/interpret': 'interpretCommand', 'PATCH commands/{id}': 'patchCommand',
    'POST commands/{id}/confirm': 'confirmCommand' });
  await page.goto('/voice');
  await expect(command(page)).toBeVisible();
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
  stack.assertContract();
});

async function shots(page: Page, state: string) {
  const dir = process.env.COMMAND_SCREENSHOT_DIR;
  if (!dir) return;
  const original = page.viewportSize()!;
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
    await page.screenshot({ path: path.join(dir, state + '-' + width + '.png'), fullPage: true });
  }
  await page.setViewportSize(original);
}
async function preview(page: Page, text: string) {
  await command(page).fill(text);
  await command(page).press('Enter');
}

test('disclosure names only the command text as sent to OpenAI', async ({ page }) => {
  // The interpreter receives only the command text and fixed rules (route.ts: input = text).
  await expect(page.getByTestId('command-disclosure')).toHaveText('Paid command preview sends only the text of your command'
    + ' to OpenAI (no task names, IDs or dates). OpenAI may keep abuse-monitoring logs for up to 30 days.');
  await expect(page.getByTestId('voice-next-step')).toHaveText('Nothing has been saved.');
});

test('typed create reviews the patch and replays a lost response with one key', async ({ page }) => {
  model = interpretation({ intent: 'create_task', changes: { title: 'Write draft' } });
  await preview(page, 'Add Write draft');
  await page.getByLabel('Title', { exact: true }).fill('Write final report');
  await page.getByLabel('Duration (minutes)').fill('45');
  await button(page, 'Review changes').click();
  await expect(button(page, 'Confirm')).toBeEnabled();
  await shots(page, 'preview');
  const keys: string[] = [];
  await page.route('**/commands/*/confirm', async route => {
    const body = route.request().postDataJSON();
    keys.push(body.idempotency_key);
    if (keys.length === 1) {
      await stack.call('POST', new URL(route.request().url()).pathname.slice(7), body);
      await route.abort();
    } else await route.fallback();
  });
  await button(page, 'Confirm').evaluate(el => { (el as HTMLElement).click(); (el as HTMLElement).click(); });
  await expect(page.getByRole('alert')).toContainText('Retry confirmation');
  expect(keys).toHaveLength(1);
  await button(page, 'Retry confirmation').click();
  await expect(page.getByText('Task saved · Write final report')).toBeVisible();
  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(await stack.query("SELECT duration_minutes FROM tasks WHERE title='Write final report'")).toEqual([{ duration_minutes: 45 }]);
  await shots(page, 'done');
});

test('390px schedule saves edited profile-local times', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const day = addDays(localDate(Date.now(), TIMEZONE), 1);
  await stack.call('POST', '/tasks', { title: 'Prepare slides', duration_minutes: 30 });
  await stack.call('POST', '/availability', { start_at: instant(day, '09:00'), end_at: instant(day, '12:00') });
  model = interpretation({ intent: 'schedule', target: { title_phrase: 'Prepare slides' }, when: day + ' at 09:00' });
  await preview(page, 'Schedule Prepare slides ' + day + ' at 09:00');
  await expect(page.getByLabel('Start', { exact: true })).toHaveValue(day + 'T09:00');
  await page.getByLabel('Start', { exact: true }).fill(day + 'T10:00');
  await page.getByLabel('End', { exact: true }).fill(day + 'T10:30');
  await button(page, 'Review changes').click();
  await expect(button(page, 'Confirm')).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect((await button(page, 'Confirm').boundingBox())!.height).toBeGreaterThanOrEqual(48);
  await shots(page, 'schedule');
  await button(page, 'Confirm').click();
  await expect(page.getByText('Schedule updated')).toBeVisible();
  expect(await stack.query('SELECT start_at, end_at FROM schedule_blocks')).toEqual([
    { start_at: new Date(instant(day, '10:00')), end_at: new Date(instant(day, '10:30')) }]);
});

test('Escape cancels preview without a confirmation or task', async ({ page }) => {
  model = interpretation({ intent: 'create_task', changes: { title: 'Discard me' } });
  const confirms: string[] = [];
  page.on('request', r => { if (r.url().endsWith('/confirm')) confirms.push(r.url()); });
  await preview(page, 'Add Discard me');
  await expect(page.getByRole('heading', { name: 'Create task' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(command(page)).toBeFocused();
  expect(confirms).toEqual([]);
  expect(await stack.query("SELECT id FROM tasks WHERE title='Discard me'")).toEqual([]);
});

test('permission denial focuses typed input and a failed preview preserves text', async ({ page }) => {
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('', 'NotAllowedError'); }; });
  await button(page, 'Start recording').click();
  await expect(page.getByRole('alert')).toContainText('blocked');
  await expect(command(page)).toBeFocused();
  await page.route('**/commands/interpret', route => route.abort());
  await preview(page, 'Add field notes');
  await expect(page.getByRole('alert')).toContainText('connection');
  await expect(command(page)).toHaveValue('Add field notes');
  await expect(command(page)).toBeFocused();
});

test('keyboard selects one duplicate and confirms only that task', async ({ page }) => {
  const list = await stack.call<{ id: string }>('POST', '/lists', { name: 'Editing desk' });
  const ids: string[] = [];
  for (const [notes, extra] of [['First edition', {}], ['Second edition', { list_id: list.id }]] as const) {
    ids.push((await stack.call<{ id: string }>('POST', '/tasks', { title: 'Proofread', notes, ...extra })).id);
  }
  model = interpretation({ intent: 'complete_task', target: { title_phrase: 'Proofread' } });
  await command(page).focus();
  await page.keyboard.type('Complete Proofread');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('radio')).toHaveCount(2);
  // Duplicates are told apart by list name, never by internal task IDs.
  await expect(page.locator('.cmd-choice', { hasText: 'Second edition' })).toContainText('List: Editing desk');
  for (const label of await page.locator('.cmd-choice').allInnerTexts()) {
    for (const id of ids) expect(label).not.toContain(id.slice(-6));
  }
  await expect(page.getByRole('radio').first()).toHaveCSS('border-radius', '50%');
  await shots(page, 'clarification');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  const picked = await page.locator('.cmd-choice:has(:checked)').innerText();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(button(page, 'Confirm')).toBeEnabled();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Task saved · Proofread')).toBeVisible();
  const rows = await stack.query<{ notes: string }>("SELECT notes FROM tasks WHERE title='Proofread' AND status='completed'");
  expect(rows).toHaveLength(1);
  expect(picked).toContain(rows[0]!.notes);
});

test('spoken transcript can be corrected before preview and discarded', async ({ page }) => {
  model = interpretation({ intent: 'create_task', changes: { title: 'Conference agenda' } });
  // Wait for enough real samples for the WAV validator, independent of CPU speed.
  await page.evaluate(() => {
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
        super(context, name, options);
        let samples = 0;
        this.port.addEventListener('message', (event: MessageEvent<Float32Array>) => {
          samples += event.data.length;
          if (samples >= context.sampleRate / 2) document.body.dataset.audioReady = 'yes';
        });
      }
    };
  });
  await button(page, 'Start recording').click();
  await expect(page.getByTestId('voice-timer')).toBeVisible();
  await shots(page, 'listening');
  await expect(page.locator('body')).toHaveAttribute('data-audio-ready', 'yes');
  await button(page, 'Stop and transcribe').click();
  const box = page.getByLabel('Transcript (you can edit it)');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('Add conference notes');
  await box.fill('Add Conference agenda');
  await shots(page, 'transcript');
  const request = page.waitForRequest('**/commands/interpret');
  await button(page, 'Preview command').click();
  expect((await request).postDataJSON().text).toBe('Add Conference agenda');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Conference agenda');
  await button(page, 'Cancel').click();
  await expect(command(page)).toHaveValue('');
});

test('plan opens the generated proposal with no automatic apply', async ({ page }) => {
  await page.clock.install();
  model = interpretation({ intent: 'generate_plan', plan: { range: 'next_week' } });
  await preview(page, 'Plan next week');
  await button(page, 'Confirm').click();
  const link = page.getByRole('link', { name: 'Review plan' });
  await expect(link).toBeVisible();
  await page.clock.fastForward('06:00');
  await link.click();
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
  expect(await stack.query('SELECT id FROM plan_proposals')).toHaveLength(1);
  expect(await stack.query("SELECT id FROM schedule_blocks WHERE source='auto'")).toEqual([]);
});

test('"Plan my week" plans this week from now on, with no automatic apply', async ({ page }) => {
  // This week starts on Monday 00:00, which is already past (just past on Monday 00:xx).
  // The planner must place nothing before now, whatever the weekday. Free time covers the whole
  // week, so a planner that started at Monday 00:00 would place the Q1 task in the past.
  const monday = mondayOf(localDate(Date.now(), TIMEZONE));
  await stack.query('DELETE FROM availability'); // earlier windows would overlap the whole-week window
  await stack.call('POST', '/availability', { start_at: instant(monday, '00:00'), end_at: instant(addDays(monday, 7), '00:00') });
  const task = await stack.call<{ id: string; version: number }>('POST', '/tasks', { title: 'Week review', duration_minutes: 30 });
  await stack.call('PATCH', `/tasks/${task.id}/priority`, { expected_version: task.version, quadrant: 'Q1' });
  const before = await stack.query<{ count: string }>('SELECT count(*) FROM plan_proposals');
  const blocks = await stack.query<{ count: string }>('SELECT count(*) FROM schedule_blocks');
  model = interpretation({ intent: 'generate_plan', plan: { range: 'this_week' } });
  await preview(page, 'Plan my week');
  const now = Date.now();
  const confirmed = page.waitForResponse('**/commands/*/confirm');
  await button(page, 'Confirm').click();
  const answer = await (await confirmed).json() as { kind: string; value: { id: string } };
  expect(answer.kind).toBe('plan');
  await expect(page.getByRole('link', { name: 'Review plan' })).toBeVisible();
  expect((await stack.query<{ count: string }>('SELECT count(*) FROM plan_proposals'))[0]!.count).toBe(String(Number(before[0]!.count) + 1));
  const [row] = await stack.query<{ placements: { task_id: string; start_at: string }[]; unplaced: { task_id: string }[] }>(
    'SELECT placements, unplaced FROM plan_proposals WHERE id = $1', [answer.value.id]);
  expect([...row!.placements, ...row!.unplaced].map(p => p.task_id)).toContain(task.id);
  for (const placement of row!.placements) expect(Date.parse(placement.start_at)).toBeGreaterThanOrEqual(now);
  expect(await stack.query('SELECT count(*) FROM schedule_blocks')).toEqual(blocks);
  expect(await stack.query("SELECT id FROM schedule_blocks WHERE source='auto'")).toEqual([]);
});

test('reload explains the missing command plan and offers generation', async ({ page }) => {
  model = interpretation({ intent: 'generate_plan', plan: { range: 'next_week' } });
  await preview(page, 'Plan next week');
  await button(page, 'Confirm').click();
  await page.getByRole('link', { name: 'Review plan' }).click();
  await expect(page.getByRole('heading', { name: /Proposed changes/ })).toBeVisible();
  await page.reload();
  await expect(page.getByText('This plan preview is no longer available. Generate it again.')).toBeVisible();
  await expect(button(page, 'Generate plan')).toBeEnabled();
});

test('cancel aborts a pending interpretation and ignores the late answer', async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/commands/interpret', async route => {
    await hold;
    await route.fulfill({ json: {} });
  });
  const failed = page.waitForEvent('requestfailed', request => request.url().endsWith('/interpret'));
  await preview(page, 'Add tentative meeting');
  await expect(page.getByRole('heading', { name: /Reading command/ })).toBeFocused();
  await button(page, 'Cancel').click();
  release();
  await failed;
  await expect(command(page)).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('unresolved intent keeps editable text and requires another preview', async ({ page }) => {
  model = interpretation({});
  await preview(page, 'Maybe something later');
  await expect(page.getByRole('heading', { name: 'A little more detail' })).toBeVisible();
  await expect(command(page)).toHaveValue('Maybe something later');
  await expect(button(page, 'Confirm')).toHaveCount(0);
  model = interpretation({ intent: 'create_task', changes: { title: 'Review agenda' } });
  await preview(page, 'Add Review agenda');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Review agenda');
});

test.describe('command recovery', () => {
  // Use a fresh owner and API instance to stay within the rolling interpretation limit.
  test.beforeAll(async () => {
    await stack.stop();
    stack = await commandStack();
  });

  test('a valid interpretation delivered after cancel leaves the command editor empty', async ({ page }) => {
    model = interpretation({ intent: 'create_task', changes: { title: 'Late draft' } });
    const confirms: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/confirm')) confirms.push(r.url()); });
    // Delay delivery after the real response is parsed, beyond the reach of transport abort.
    await page.evaluate(() => {
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const data = await json.call(this);
        if (this.url.endsWith('/commands/interpret')) {
          document.body.dataset.draft = data.payload.title;
          await new Promise(resolve => window.addEventListener('release-draft', resolve, { once: true }));
        }
        return data;
      };
    });
    await preview(page, 'Add Late draft');
    await expect(page.locator('body')).toHaveAttribute('data-draft', 'Late draft');
    await button(page, 'Cancel').click();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('release-draft'));
      return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expect(command(page)).toHaveValue('');
    await expect(page.getByRole('heading', { name: 'Create task' })).toHaveCount(0);
    await expect(button(page, 'Confirm')).toHaveCount(0);
    expect(confirms).toEqual([]);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Type or speak a command');
  });

  test('rejected late schedule confirms with a fresh key after acknowledgment and PATCH', async ({ page }) => {
    const day = addDays(localDate(Date.now(), TIMEZONE), 3);
    await stack.call('POST', '/tasks', { title: 'Pack samples', duration_minutes: 30, due_at: instant(day, '09:15') });
    await stack.call('POST', '/availability', { start_at: instant(day, '09:00'), end_at: instant(day, '12:00') });
    model = interpretation({ intent: 'schedule', target: { title_phrase: 'Pack samples' }, when: day + ' at 09:00' });
    const keys: string[] = [];
    page.on('request', r => { if (r.url().endsWith('/confirm')) keys.push(r.postDataJSON().idempotency_key); });
    await preview(page, 'Schedule Pack samples ' + day + ' at 09:00');
    await button(page, 'Review changes').click();
    await button(page, 'Confirm').click();
    await expect(page.getByRole('alert')).toContainText('deadline');
    await page.getByRole('checkbox', { name: /Allow finishing/ }).check();
    await expect.soft(page.getByRole('alert')).toHaveCount(0, { timeout: 1000 });
    const patch = page.waitForRequest(r => r.method() === 'PATCH' && r.url().includes('/commands/'));
    await button(page, 'Review changes').click();
    expect((await patch).postDataJSON().edited_payload.late_acknowledged).toBe(true);
    await button(page, 'Confirm').click();
    await expect(page.getByText('Schedule updated')).toBeVisible();
    expect(keys).toEqual([expect.any(String), expect.any(String)]);
    expect(keys[1]).not.toBe(keys[0]);
    expect(await stack.query('SELECT id FROM schedule_blocks WHERE start_at = $1', [instant(day, '09:00')])).toHaveLength(1);
  });

  test('a competing PATCH keeps edits and explains how to recover from a stale version', async ({ page }) => {
    model = interpretation({ intent: 'create_task', changes: { title: 'Weekly report' } });
    await preview(page, 'Add Weekly report');
    const title = page.getByLabel('Title', { exact: true });
    await title.fill('My edited report');
    await page.route('**/commands/*', async route => {
      const request = route.request();
      const body = request.postDataJSON();
      body.edited_payload.title = 'Concurrent edit';
      await stack.call('PATCH', new URL(request.url()).pathname.slice(7), body);
      await route.fallback();
    }, { times: 1 });
    const response = page.waitForResponse(r => r.request().method() === 'PATCH');
    await button(page, 'Review changes').click();
    expect((await response).status()).toBe(409);
    await expect(title).toHaveValue('My edited report');
    await expect(page.getByRole('alert')).toContainText('Edit command');
    await button(page, 'Edit command').click();
    await expect(command(page)).toHaveValue('Add Weekly report');
    await preview(page, 'Add Weekly report');
    await expect(button(page, 'Confirm')).toBeEnabled();
  });

  test('leave without checking clears uncertainty without another confirm', async ({ page }) => {
    model = interpretation({ intent: 'create_task', changes: { title: 'Check invoice' } });
    let attempts = 0;
    await page.route('**/commands/*/confirm', route => { attempts++; return route.abort(); });
    await preview(page, 'Add Check invoice');
    await button(page, 'Confirm').click();
    await expect(page.getByRole('alert')).toContainText('may already be saved');
    await button(page, 'Leave without checking').click();
    await expect(command(page)).toBeFocused();
    await expect(command(page)).toHaveValue('');
    await expect(button(page, 'Retry confirmation')).toHaveCount(0);
    expect(attempts).toBe(1);
  });
});
