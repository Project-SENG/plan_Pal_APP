import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/commands-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 15000, fileParallelism: false } });
