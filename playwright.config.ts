import { defineConfig, devices } from '@playwright/test';

const useSystemChrome = process.platform === 'win32';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  ...(process.env.CI
    ? { retries: 2, workers: 1, reporter: 'github' as const }
    : { retries: 0, reporter: 'list' as const }),
  use: {
      baseURL: process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(useSystemChrome ? { channel: 'chrome' } : {}),
      },
    },
  ],
});
