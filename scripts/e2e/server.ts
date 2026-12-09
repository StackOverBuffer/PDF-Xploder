/**
 * Vitest global setup for the end-to-end tests: builds the app for production (with the
 * store reachable from the test, VITE_EXPOSE_STORE, see src/main.tsx) into .e2e/dist, serves
 * it, and hands the address to the tests as inject('url').
 *
 *   E2E_NO_BUILD=1 npm run e2e   (reuses the last build)
 */
import { build, preview, type PreviewServer } from 'vite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    url: string;
  }
}

export const OUT_DIR = resolve('.e2e/dist');
let server: PreviewServer | undefined;

export async function setup(project: TestProject) {
  if (!process.env.E2E_NO_BUILD || !existsSync(OUT_DIR)) {
    const env = { NODE_ENV: process.env.NODE_ENV, VITE_EXPOSE_STORE: process.env.VITE_EXPOSE_STORE };
    process.env.NODE_ENV = 'production';
    process.env.VITE_EXPOSE_STORE = '1';
    try {
      await build({ root: resolve('.'), configFile: resolve('vite.config.ts'), mode: 'production', logLevel: 'warn', build: { outDir: OUT_DIR, emptyOutDir: true } });
    } finally {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  server = await preview({ root: resolve('.'), configFile: resolve('vite.config.ts'), logLevel: 'error', build: { outDir: OUT_DIR }, preview: { port: 0, strictPort: false } });
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error('Preview server did not start');
  project.provide('url', url);
}

export async function teardown() {
  await new Promise<void>((done) => (server ? server.httpServer.close(() => done()) : done()));
}
