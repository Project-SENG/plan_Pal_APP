// DC-020 voice capture in the real app shell, with Chrome's fake microphone (a real audio pipeline fed
// by a test tone). The transcription API is an in-memory stand-in that applies the server's own WAV
// check (apps/api/src/modules/transcription/wav.ts); the real route is covered by
// tests/foundation/transcription.test.ts and, end to end, by voice-live.spec.ts.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { checkWav } from '../../apps/api/src/modules/transcription/wav';

const owner = '10000000-0000-4000-8000-000000000320';
const sessionId = '10000000-0000-4000-8000-000000000321';

test.use({
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

type Upload = { seconds: number; bytes: number; peak: number; part: string };
type Mode = 'paid' | 'free' | 'off' | 'provider-down' | 'slow';

/** Count every microphone stream and AudioContext the page creates, so "stopped" can be checked. */
function spyOnAudio() {
  const w = window as unknown as { __streams: MediaStream[]; __contexts: AudioContext[]; __micRequests: number };
  w.__streams = []; w.__contexts = []; w.__micRequests = 0;
  if (!navigator.mediaDevices) return;
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    w.__micRequests += 1;
    const stream = await original(constraints);
    w.__streams.push(stream);
    return stream;
  };
  const Real = window.AudioContext;
  window.AudioContext = class extends Real {
    constructor(options?: AudioContextOptions) { super(options); w.__contexts.push(this); }
  } as typeof AudioContext;
}

const audioState = (page: Page) => page.evaluate(() => {
  const w = window as unknown as { __streams: MediaStream[]; __contexts: AudioContext[]; __micRequests: number };
  return {
    micRequests: w.__micRequests,
    liveTracks: w.__streams.flatMap((stream) => stream.getTracks()).filter((track) => track.readyState !== 'ended').length,
    contexts: w.__contexts.map((context) => context.state),
  };
});

/** Browser storage as the page sees it: keys and whether anything looks like audio. */
const storage = (page: Page) => page.evaluate(async () => {
  const values = [...Object.keys(localStorage).map((k) => localStorage.getItem(k) ?? ''), ...Object.keys(sessionStorage).map((k) => sessionStorage.getItem(k) ?? '')];
  return {
    keys: [...Object.keys(localStorage).map((k) => `local:${k}`), ...Object.keys(sessionStorage).map((k) => `session:${k}`)].sort(),
    audioLike: values.some((v) => v.includes('RIFF') || v.includes('UklGR') || v.length > 20_000),
    indexedDb: (await indexedDB.databases()).map((d) => d.name),
    caches: await caches.keys(),
  };
});

async function setUp(page: Page, mode: Mode = 'paid', options: { clock?: boolean } = {}) {
  const uploads: Upload[] = [];
  const created: unknown[] = [];
  const hosts = new Set<string>();
  page.on('request', (request) => hosts.add(new URL(request.url()).host));
  await page.addInitScript(spyOnAudio);
  await page.route('https://dc007-auth.example.test/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('https://dc007-auth.example.test/auth/v1/token**', async (route) => {
    const now = Math.floor(Date.now() / 1000);
    const token = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' +
      btoa(JSON.stringify({ sub: owner, session_id: sessionId, aud: 'authenticated', exp: now + 3600 })) + '.test-signature';
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access_token: token, refresh_token: 'voice-test-refresh',
      token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, user: { id: owner, email: 'voice@example.test', aud: 'authenticated', role: 'authenticated' } }) });
  });
  await page.route('**/api/v1/identity/session', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ owner_id: owner, session_id: sessionId }) }));
  const error = (status: number, code: string, message: string) => ({ status, contentType: 'application/json', body: JSON.stringify({ error: { code, message, requestId: 'test-request' } }) });
  await page.route('**/api/v1/transcriptions', async (route) => {
    const request = route.request();
    if (mode === 'off') return route.fulfill(error(503, 'PROVIDER_UNAVAILABLE', 'Voice transcription is not available right now. You can add tasks by typing.'));
    if (mode === 'free') return route.fulfill(error(429, 'QUOTA_EXHAUSTED', 'Voice capture is part of paid plans. You can add tasks by typing for free.'));
    const body = request.postDataBuffer() ?? Buffer.alloc(0);
    const start = body.indexOf('RIFF');
    if (start < 0) return route.fulfill(error(422, 'VALIDATION_ERROR', 'Attach one recording in the "audio" field.'));
    const end = body.indexOf('\r\n--', start);
    const wav = body.subarray(start, end);
    const headers = body.subarray(0, start).toString('latin1');
    const check = checkWav(wav);
    let peak = 0;
    for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    uploads.push({ seconds: check.ok ? check.seconds : -1, bytes: wav.length, peak, part: headers });
    if (!check.ok) return route.fulfill(error(422, 'VALIDATION_ERROR', 'The recording could not be used.'));
    if (mode === 'provider-down') return route.fulfill(error(503, 'PROVIDER_UNAVAILABLE', 'Transcription is unavailable right now. Nothing was saved. Try again or type the task.'));
    if (mode === 'slow') { // a long provider call, so Cancel can be pressed during the upload
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'Too late' }) }).catch(() => undefined);
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'Buy milk tomorrow' }) });
  });
  await page.route('**/api/v1/tasks', async (route) => {
    const body = route.request().postDataJSON() as { title: string; notes?: string };
    created.push(body);
    const now = new Date().toISOString();
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: '10000000-0000-4000-8000-000000000330', owner_id: owner, version: 1,
      title: body.title, notes: body.notes ?? '', duration_minutes: null, due_at: null, goal_id: null, consequence: null, list_id: '10000000-0000-4000-8000-000000000331',
      status: 'open', classification_status: 'manual_required', created_at: now, updated_at: now, completed_at: null }) });
  });

  await page.goto('/sign-in');
  await page.getByLabel('Email address').fill('voice@example.test');
  await page.getByLabel('Password', { exact: true }).fill('voice-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: /signed in/ })).toBeVisible();
  if (options.clock) await page.clock.install();
  await page.goto('/voice');
  await expect(page.getByRole('heading', { name: 'Type or speak a command', level: 1 })).toBeVisible();
  return { uploads, created, hosts };
}

const start = async (page: Page) => {
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByText('Recording', { exact: true })).toBeVisible();
};

test('records the microphone, uploads one 16 kHz WAV and shows editable text; nothing is saved', async ({ page }) => {
  const api = await setUp(page);
  const before = await storage(page);
  expect((await audioState(page)).micRequests).toBe(0); // nothing is asked until the person starts
  // Spec section 6: the provider is named before anything is recorded.
  await expect(page.getByTestId('voice-disclosure')).toContainText('OpenAI');
  await expect(page.getByTestId('voice-disclosure')).toContainText('not used for training');

  await start(page);
  await expect(page.getByTestId('voice-timer')).toContainText('/ 0:30');
  // Wait on the page's own timer, not a fixed sleep: with 8 workers the audio thread can lag.
  await expect(page.getByTestId('voice-timer')).toHaveText(/^0:0[2-9] \/ 0:30$/, { timeout: 10_000 });
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  const box = page.getByLabel('Transcript (you can edit it)');
  await expect(box).toHaveValue('Buy milk tomorrow');

  expect(api.uploads).toHaveLength(1);
  const [sent] = api.uploads;
  expect(sent!.part).toContain('name="audio"; filename="speech.wav"');
  expect(sent!.part).toContain('Content-Type: audio/wav');
  // Loose on purpose (review: failed under load). Real captured audio, well above the 0.25 s minimum,
  // and nowhere near the limit; the exact length depends on how busy the machine is.
  expect(sent!.seconds).toBeGreaterThan(0.5);
  expect(sent!.seconds).toBeLessThan(10);
  expect(sent!.peak).toBeGreaterThan(1000); // real samples from the device, not silence
  expect(await audioState(page)).toMatchObject({ micRequests: 1, liveTracks: 0, contexts: ['closed'] });

  await box.fill('Buy oat milk at five');
  await expect(box).toHaveValue('Buy oat milk at five'); // the transcript is editable
  // The page stops here (Section 6: interpret -> preview -> confirm happens in the command panel).
  await expect(page.getByTestId('voice-next-step')).toContainText('Nothing has been saved');
  await expect(page.getByRole('button', { name: 'Add as task' })).toHaveCount(0);
  await page.context().grantPermissions(['microphone', 'clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy text' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Text copied.' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Buy oat milk at five');
  expect(api.created).toEqual([]); // no task was created

  // No audio in browser storage, and the browser only talked to Plan Pal and the (stubbed) sign-in service.
  const after = await storage(page);
  expect(after.keys).toEqual(before.keys);
  expect(after).toMatchObject({ audioLike: false, indexedDb: before.indexedDb, caches: [] });
  expect([...api.hosts].sort()).toEqual([new URL(page.url()).host, 'dc007-auth.example.test']);
});

test('cancel stops every microphone track, closes audio and sends nothing', async ({ page }) => {
  const api = await setUp(page);
  await start(page);
  await page.waitForTimeout(500);
  expect((await audioState(page)).liveTracks).toBe(1);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();
  expect(await audioState(page)).toMatchObject({ liveTracks: 0, contexts: ['closed'] });
  expect(api.uploads).toEqual([]);
});

/** Hold the browser's microphone prompt open until the test calls window.__allowMic(). */
async function holdMicPrompt(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __allowMic?: () => void };
    if (!navigator.mediaDevices) return;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => new Promise((resolve, reject) => {
      w.__allowMic = () => { void original(constraints).then(resolve, reject); };
    });
  });
}

test('leaving the page while the microphone prompt is open never starts a background recording (review fix)', async ({ page }) => {
  await holdMicPrompt(page);
  const api = await setUp(page, 'paid', { clock: true });
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByText('Waiting for the microphone')).toBeVisible();
  // In-app navigation (same document), the case where the old code kept going in the background.
  await page.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });
  await expect(page.getByRole('heading', { name: 'Type or speak a command', level: 1 })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __allowMic: () => void }).__allowMic()); // the person allows it late
  await expect.poll(async () => (await audioState(page)).micRequests).toBe(1);
  await page.waitForTimeout(500);
  await page.clock.runFor(31_000); // past the 30-second limit
  await page.waitForTimeout(500);
  const state = await audioState(page);
  expect(state.liveTracks).toBe(0); // the late microphone was closed at once
  expect(state.contexts.every((context) => context === 'closed')).toBe(true);
  expect(api.uploads).toEqual([]); // and nothing was ever sent
});

test('Cancel is offered while waiting for the microphone, and the late microphone is closed (review fix)', async ({ page }) => {
  await holdMicPrompt(page);
  const api = await setUp(page);
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByText('Waiting for the microphone')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __allowMic: () => void }).__allowMic());
  await expect.poll(async () => (await audioState(page)).micRequests).toBe(1);
  await page.waitForTimeout(800);
  expect((await audioState(page)).liveTracks).toBe(0);
  await expect(page.getByText('Recording', { exact: true })).toHaveCount(0);
  expect(api.uploads).toEqual([]);
});

test('Cancel during the upload aborts the request and ignores any answer (review fix)', async ({ page }) => {
  const api = await setUp(page, 'slow');
  const aborted: string[] = [];
  page.on('requestfailed', (request) => { if (request.url().includes('/api/v1/transcriptions')) aborted.push(request.failure()?.errorText ?? ''); });
  await start(page);
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  await expect(page.getByText('Transcribing…')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();
  await expect.poll(() => aborted.length).toBe(1);
  expect(aborted[0]).toContain('ABORTED');
  expect(api.uploads).toHaveLength(1); // it had been sent once; the answer is never shown
  await page.waitForTimeout(5_500);
  await expect(page.getByLabel('Transcript (you can edit it)')).toHaveCount(0);
});

test('capture stops by itself at 30 seconds and sends what was recorded', async ({ page }) => {
  const api = await setUp(page, 'paid', { clock: true });
  await start(page);
  await page.waitForTimeout(1000); // real audio flows while the page clock is driven by the test
  await page.clock.runFor(27_000);
  await expect(page.getByTestId('voice-timer')).toHaveText(/^0:2[89] \/ 0:30$/);
  expect((await audioState(page)).liveTracks).toBe(1); // still recording just before the limit
  await page.clock.runFor(3_000);
  await expect(page.getByText('Recording stopped at the 30-second limit.')).toBeVisible();
  await expect(page.getByLabel('Transcript (you can edit it)')).toHaveValue('Buy milk tomorrow');
  expect(await audioState(page)).toMatchObject({ liveTracks: 0, contexts: ['closed'] });
  expect(api.uploads).toHaveLength(1);
  expect(api.uploads[0]!.seconds).toBeGreaterThan(0.25);
  expect(api.uploads[0]!.seconds).toBeLessThanOrEqual(30);
});

test('denied microphone permission is explicit and offers typing instead', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
  });
  const api = await setUp(page);
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByRole('alert')).toContainText('Microphone access is blocked.');
  await page.getByRole('button', { name: 'Add task by typing' }).click();
  await expect(page.getByRole('dialog', { name: 'Add task' })).toBeVisible();
  expect(api.uploads).toEqual([]);
});

test('a missing or busy microphone is explicit', async ({ page }) => {
  await page.addInitScript(() => {
    let call = 0;
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('unavailable', call++ === 0 ? 'NotFoundError' : 'NotReadableError'));
  });
  await setUp(page);
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByRole('alert')).toContainText('No microphone was found.');
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByRole('alert')).toContainText('being used by another app');
});

test('a browser without microphone support says so before asking for anything', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(navigator, 'mediaDevices', { value: undefined }); });
  await setUp(page);
  await expect(page.getByRole('status').filter({ hasText: 'cannot record audio' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start recording' })).toBeDisabled();
});

test('a network outage during upload is explicit; the recording waits in memory and Retry sends it once', async ({ page }) => {
  const api = await setUp(page);
  await start(page);
  await page.waitForTimeout(1200);
  await page.route('**/api/v1/transcriptions', (route) => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  await expect(page.getByRole('alert')).toContainText('You appear to be offline, so the recording was not sent.');
  expect(api.uploads).toEqual([]);
  expect((await audioState(page)).liveTracks).toBe(0);
  await page.unroute('**/api/v1/transcriptions', undefined);
  await setUpTranscriptionAgain(page, api);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByLabel('Transcript (you can edit it)')).toHaveValue('Buy milk tomorrow');
  expect(api.uploads).toHaveLength(1);
});

/** After unroute() every handler for the URL is gone, so register the stand-in again for the retry. */
async function setUpTranscriptionAgain(page: Page, api: { uploads: Upload[] }) {
  await page.route('**/api/v1/transcriptions', async (route) => {
    const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    const begin = body.indexOf('RIFF');
    const wav = body.subarray(begin, body.indexOf('\r\n--', begin));
    const check = checkWav(wav);
    api.uploads.push({ seconds: check.ok ? check.seconds : -1, bytes: wav.length, peak: 0, part: '' });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'Buy milk tomorrow' }) });
  });
}

test('a transcription failure is explicit, and Discard drops the recording', async ({ page }) => {
  const api = await setUp(page, 'provider-down');
  await start(page);
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  await expect(page.getByRole('alert')).toContainText('Transcription is unavailable right now. Nothing was saved.');
  await page.getByRole('button', { name: 'Discard recording' }).click();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();
  expect(api.uploads).toHaveLength(1);
});

test('hiding the page (switching apps, locking the phone) stops capture and sends nothing', async ({ page }) => {
  const api = await setUp(page);
  await start(page);
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByRole('alert')).toContainText('Recording stopped because you left the page. Nothing was sent.');
  expect(await audioState(page)).toMatchObject({ liveTracks: 0, contexts: ['closed'] });
  expect(api.uploads).toEqual([]);
});

test('Free account: the paid empty state, and the microphone is never requested', async ({ page }) => {
  const api = await setUp(page, 'free');
  await expect(page.getByRole('heading', { name: 'Voice capture is a paid feature' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/plans');
  await page.getByRole('button', { name: 'Add task by typing' }).click();
  await expect(page.getByRole('dialog', { name: 'Add task' })).toBeVisible();
  expect((await audioState(page)).micRequests).toBe(0);
  expect(api.uploads).toEqual([]);
});

test('voice switched off on the server: explicit, and no microphone', async ({ page }) => {
  await setUp(page, 'off');
  await expect(page.getByRole('heading', { name: 'Voice capture is not available right now' })).toBeVisible();
  expect((await audioState(page)).micRequests).toBe(0);
});

test('the voice page fits phone, tablet and desktop widths', async ({ page }) => {
  await setUp(page);
  const shots = process.env.VOICE_SCREENSHOT_DIR;
  if (shots) await mkdir(shots, { recursive: true });
  await start(page);
  await page.waitForTimeout(1000); // at least the 0.25 s minimum of audio
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(page.getByRole('button', { name: 'Stop and transcribe' })).toBeVisible();
    if (shots) await page.screenshot({ path: path.join(shots, `dc-020-recording-${width}.png`), fullPage: true });
  }
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  await expect(page.getByLabel('Transcript (you can edit it)')).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (shots) await page.screenshot({ path: path.join(shots, `dc-020-transcript-${width}.png`), fullPage: true });
  }
});
