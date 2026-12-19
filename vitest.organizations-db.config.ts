import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-069: organizations, memberships, invitations and seats on scratch PostgreSQL databases.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/organizations-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
