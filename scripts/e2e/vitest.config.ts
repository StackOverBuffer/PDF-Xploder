import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import app from '../../vite.config';

/**
 * End-to-end tests (scripts/e2e/README.md): Chromium drives the production build.
 *
 *   npm run e2e
 */
export default defineConfig({
  root: resolve(import.meta.dirname, '../..'),
  // The app's aliases: the tests check saved files with the app's own code (src/lib).
  resolve: app.resolve,
  cacheDir: app.cacheDir,
  test: {
    environment: 'node',
    include: ['scripts/e2e/**/*.e2e.ts'],
    globalSetup: ['scripts/e2e/server.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
    // Few files: one after the other, so they do not compete for a CI runner's CPU.
    fileParallelism: false,
  },
});
