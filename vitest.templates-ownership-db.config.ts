import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-073: paid template-pack ownership (purchase, restore, forged proof, refund, duplicates, binding, deletion) on scratch PostgreSQL databases.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/templates-ownership-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
