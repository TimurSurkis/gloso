import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts', 'tests/http/**/*.test.ts'],
    testTimeout: 10_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
