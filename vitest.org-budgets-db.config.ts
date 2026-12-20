import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-071: organization budgets (per-seat and aggregate caps in the DC-065 reservation, funding context, suspension, departure,
// privacy-safe aggregate report) on scratch PostgreSQL databases.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/org-budgets-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
