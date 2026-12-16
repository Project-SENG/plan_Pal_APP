// DC-020 acceptance on the real stack (see live-stack.ts): the built API server with voice switched on
// for the signed-in owner only, PostgreSQL, and the real OpenAI adapter. The adapter is pointed at a
// local stand-in for the provider (OPENAI_BASE_URL), so no key and no internet are needed, and the
// test can see exactly what would be sent to the provider.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import { checkWav } from '../../apps/api/src/modules/transcription/wav';
import { requireDatabase, startLiveStack, type LiveStack } from './live-stack';

requireDatabase();
test.use({
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const TEST_KEY = 'dc020-test-only-not-a-real-key';
const SPOKEN = 'Buy oat milk tomorrow';
type ProviderCall = { path: string; auth: string; model: string; seconds: number; fileName: boolean };

let stack: LiveStack;
let provider: Server;
const providerCalls: ProviderCall[] = [];

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const start = body.indexOf('RIFF');
      const check = start < 0 ? null : checkWav(body.subarray(start, body.indexOf('\r\n--', start)));
      providerCalls.push({
        path: request.url ?? '', auth: request.headers.authorization ?? '',
        model: /name="model"\r\n\r\n([^\r]*)/.exec(body.toString('latin1'))?.[1] ?? '',
        seconds: check?.ok ? check.seconds : -1, fileName: body.includes('filename="speech.wav"'),
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ text: SPOKEN }));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
  stack = await startLiveStack('dc020', {
    env: (owner) => ({
      TRANSCRIPTION_ENABLED: 'true', TRANSCRIPTION_ALLOWED_OWNERS: owner,
      OPENAI_API_KEY: TEST_KEY, OPENAI_TRANSCRIPTION_MODEL_ID: 'gpt-transcribe', OPENAI_BASE_URL: providerUrl,
    }),
  });
});
test.afterAll(async () => {
  await stack?.stop();
  await new Promise((resolve) => (provider ? provider.close(resolve) : resolve(undefined)));
});

test('real API and database: speech becomes editable text; nothing is saved, and no audio is stored or logged', async ({ page }) => {
  await stack.open(page, { 'POST transcriptions': 'transcribe' });
  await page.goto('/voice');
  await expect(page.getByRole('heading', { name: 'Type or speak a command', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.getByText('Recording', { exact: true })).toBeVisible();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Stop and transcribe' }).click();
  const box = page.getByLabel('Transcript (you can edit it)');
  await expect(box).toHaveValue(SPOKEN);

  // The built server sent one WAV of the real length to the provider, with the server-side key and model.
  expect(providerCalls).toHaveLength(1);
  expect(providerCalls[0]).toMatchObject({ path: '/v1/audio/transcriptions', auth: `Bearer ${TEST_KEY}`, model: 'gpt-transcribe', fileName: true });
  expect(providerCalls[0]!.seconds).toBeGreaterThan(1);
  expect(providerCalls[0]!.seconds).toBeLessThanOrEqual(30);

  await box.fill('Buy oat milk at five');
  await expect(box).toHaveValue('Buy oat milk at five'); // editable text is the outcome
  await expect(page.getByRole('button', { name: 'Add as task' })).toHaveCount(0);
  // The page stops at the transcript: no task was written (actions go through the command pipeline).
  expect(await stack.query('SELECT count(*)::int AS n FROM tasks')).toEqual([{ n: 0 }]);

  // Nothing about the recording was kept: no binary column holds data, and the server printed no audio,
  // transcript or key (it prints only its start line).
  const binary = await stack.query<{ table_name: string; column_name: string }>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'bytea'");
  for (const column of binary) {
    const [row] = await stack.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${column.table_name}" WHERE "${column.column_name}" IS NOT NULL`);
    expect(row!.n, `${column.table_name}.${column.column_name}`).toBe(0);
  }
  const logs = stack.logs();
  for (const secret of ['RIFF', SPOKEN, TEST_KEY, 'speech.wav']) expect(logs).not.toContain(secret);

  // The browser never talked to the provider.
  expect(providerCalls).toHaveLength(1);
  stack.assertVerified();
  stack.assertContract();
});
