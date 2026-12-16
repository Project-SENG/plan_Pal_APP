import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const viteCli = path.join(root, 'node_modules/vite/bin/vite.js');
const playwrightCli = path.join(root, 'node_modules/@playwright/test/cli.js');
const port = Number(process.env.E2E_WEB_PORT ?? 5173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid E2E_WEB_PORT');
const origin = 'http://127.0.0.1:' + port;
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
      const response = await fetch(origin);
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for the E2E web server.\n${serverOutput.slice(-2000)}`);
}

function stopServer() {
  if (server.exitCode !== null || !server.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  } else {
    server.kill('SIGTERM');
  }
}

let finalStatus = 1;
try {
  await waitForServer();
  const result = spawnSync(process.execPath, [playwrightCli, 'test'], {
    cwd: root,
    env: { ...process.env, E2E_WEB_ORIGIN: origin },
    stdio: 'inherit',
    windowsHide: true,
  });
  finalStatus = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'E2E runner failed.');
} finally {
  stopServer();
}
process.exit(finalStatus);
