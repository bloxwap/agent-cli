import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const durabilityTests = [
  'test/invariant-files.test.ts',
  'test/invariant-lock-regressions.test.ts',
  'test/coverage-core-a-lock.test.ts',
  'test/coverage-core-a.test.ts',
];

export default defineConfig({
  test: {
    testTimeout: 30_000,
    maxWorkers: Math.min(4, Math.max(1, availableParallelism())),
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
    projects: [
      {
        test: {
          name: 'durability',
          // Durability and lock tests use real fsync and real bakery file-locks.
          include: durabilityTests,
          setupFiles: ['test/setup.ts'],
        },
      },
      {
        test: {
          name: 'unit',
          setupFiles: ['test/setup.ts', 'test/setup-nosync.ts'],
          exclude: [...durabilityTests, 'node_modules/**'],
        },
      },
    ],
  },
});
