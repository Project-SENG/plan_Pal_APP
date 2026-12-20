import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';

// DC-066: Pro Plus and annual entitlement lifecycle on scratch PostgreSQL databases (store adapter is a signed test double).
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/lifecycle-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
