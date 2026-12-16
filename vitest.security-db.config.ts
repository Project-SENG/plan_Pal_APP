import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-029: privacy, provider limits and access hardening on a disposable PostgreSQL database.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/security-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 30000, fileParallelism: false } });
