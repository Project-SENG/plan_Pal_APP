import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/planner-race-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, fileParallelism: false } });
