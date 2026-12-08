import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const viteCli = path.join(root, 'node_modules/vite/bin/vite.js');
const playwrightCli = path.join(root, 'node_modules/@playwright/test/cli.js');
const portProbe = createServer();
const port = await new Promise((resolve, reject) => {
  portProbe.once('error', reject);
  portProbe.listen(0, '127.0.0.1', () => {
    const address = portProbe.address();
    if (!address || typeof address === 'string') return reject(new Error('Could not reserve a web server port.'));
    portProbe.close(error => error ? reject(error) : resolve(address.port));
  });
});
const server = spawn(process.execPath, [viteCli, '--config', 'apps/web/vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: root,
  env: { ...process.env, VITE_SUPABASE_URL: 'https://dc007-auth.example.test', VITE_SUPABASE_PUBLISHABLE_KEY: 'test-only-publishable-key' },
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverOutput = '';
server.stdout.on('data', chunk => { serverOutput += chunk.toString(); });
server.stderr.on('data', chunk => { serverOutput += chunk.toString(); });

async function waitForServer() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`Vite exited before E2E tests started.\n${serverOutput.slice(-2000)}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}`);
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for the E2E web server.\n${serverOutput.slice(-2000)}`);
}

async function stopServer() {
  if (server.exitCode !== null || !server.pid) return;
  server.kill('SIGTERM');
  await new Promise(resolve => server.once('exit', resolve));
}

let finalStatus = 1;
try {
  await waitForServer();
  const result = spawnSync(process.execPath, [playwrightCli, 'test'], {
    cwd: root,
    env: { ...process.env, PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${port}` },
    stdio: 'inherit',
    windowsHide: true,
  });
  finalStatus = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'E2E runner failed.');
} finally {
  await stopServer();
}
process.exit(finalStatus);
