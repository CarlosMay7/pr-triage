import { defineConfig } from 'vitest/config';

// Git exports these to its hooks: the tests would write to the repository of the developer
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[name];

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 45_000,
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
    // The developer's own Git settings (hooks, signing, default branch, hash) must not reach the tests
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_DEFAULT_HASH: 'sha1' },
  },
});
