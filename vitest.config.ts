import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 45_000,
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
    // The developer's own Git settings (hooks, signing, default branch) must not reach the tests
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' },
  },
});
