import { defineConfig } from 'vitest/config';

const durabilityTests = [
  'test/invariant-files.test.ts',
  'test/invariant-lock-regressions.test.ts',
];

export default defineConfig({
  test: {
    maxWorkers: 8,
    testTimeout: 15_000,
    projects: [
      {
        test: {
          name: 'durability',
          // Durability regressions use real fsync (2 files -> at most 2 writers).
          include: durabilityTests,
          setupFiles: ['test/setup.ts'],
        },
      },
      {
        test: {
          name: 'unit',
          setupFiles: ['test/setup.ts', 'test/setup-nosync.ts'],
          exclude: [
            'test/*.integration.test.ts',
            ...durabilityTests,
            'node_modules/**',
          ],
        },
      },
    ],
  },
});
