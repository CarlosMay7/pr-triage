import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 45000,
    hookTimeout: 30000,
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
  },
});
