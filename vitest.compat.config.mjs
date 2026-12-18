import { defineConfig } from 'vitest/config';
// DC-051: expand/contract rule against the previous supported build (no database needed).
export default defineConfig({ test: { include: ['tests/compat/**/*.test.mjs'], passWithNoTests: false, testTimeout: 15000, fileParallelism: false } });
