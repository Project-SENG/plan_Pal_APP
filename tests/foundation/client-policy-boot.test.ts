import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(new URL('../../apps/api/dist/server.js', import.meta.url));

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port assigned.');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

// DC-051: server.ts reads the client policy from the environment and must hand it to createApp. If that line is lost,
// the default policy is served and every other test stays green, so boot the built server and ask it.
it('the built server serves the client policy read from its environment', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      API_HOST: '127.0.0.1',
      API_PORT: String(port),
      DATABASE_URL: 'postgresql://planpal:local-only@127.0.0.1:1/planpal',
      CLIENT_MIN_VERSION_IOS: '7.8.9',
      CLIENT_LATEST_VERSION_IOS: '8.0.0',
      FEATURE_FLAGS: 'voice_capture=off',
    },
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  try {
    const deadline = Date.now() + 8000;
    while (!output.includes('Plan Pal API started.') && Date.now() < deadline && child.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(output).toContain('Plan Pal API started.');
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/client-policy`, { signal: AbortSignal.timeout(2000), headers: { connection: 'close' } });
    expect(response.status).toBe(200);
    const body = await response.json() as { platforms: { ios: { minimum_version: string; latest_version: string }; android: { minimum_version: string } }; flags: Record<string, boolean> };
    expect(body.platforms.ios.minimum_version).toBe('7.8.9');
    expect(body.platforms.ios.latest_version).toBe('8.0.0');
    expect(body.platforms.android.minimum_version).toBe('0.1.0');
    expect(body.flags.voice_capture).toBe(false);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
});
