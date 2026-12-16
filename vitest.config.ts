import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: {
    // Tests use the DC-010 policy source directly (no build step needed).
    alias: domainAliases,
  },
  test: {
    include: [
      'packages/domain/planner/**/*.test.mjs',
      'tests/planner/**/*.test.mjs',
      'tests/foundation/**/*.test.ts',
      'tests/integration/classification/**/*.test.ts',
      'tests/evaluation/classification/**/*.ts',
      'tests/domain/**/*.test.ts',
    ],
    passWithNoTests: false,
    testTimeout: 15000,
    fileParallelism: false,
  },
});
