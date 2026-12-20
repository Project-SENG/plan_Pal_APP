import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-072: template preview and import through the real HTTP routes, on a scratch PostgreSQL database with two API replicas.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/templates-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
