import { domainAliases } from './vitest.domain.js';
import { defineConfig } from 'vitest/config';
// DC-067: the verified top-up wallet (purchase, binding, refund, ledger, spend order, caps) on scratch PostgreSQL databases.
export default defineConfig({
  resolve: { alias: domainAliases },
  test: { include: ['tests/wallet-db/**/*.test.mjs'], passWithNoTests: false, testTimeout: 60000, hookTimeout: 180000, fileParallelism: false },
});
