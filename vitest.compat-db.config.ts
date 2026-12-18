import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-051: the previous supported build's requests replayed on a disposable PostgreSQL database.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/compat-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 120000, fileParallelism: false },
});
