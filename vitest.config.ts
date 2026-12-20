import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    globalSetup: ['./tests/global-setup.ts'],
    setupFiles: ['tests/setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          environment: 'jsdom',
          include: ['tests/**/*.test.tsx'],
          name: 'react',
          setupFiles: ['tests/setup.ts'],
        },
      },
    ],
  },
});
