/**
 * The app's Vite config for the fuzz test's worker processes (check.ts), which drive the real
 * store in Node: `pdfjs-dist` resolves to pdf.js's legacy build, which runs without a DOM
 * (the tests do the same with vi.mock, see tests/storeHarness.ts).
 */
import { fileURLToPath } from 'node:url';
import type { Alias, UserConfig } from 'vite';
import app from '../../vite.config';

const config = app as UserConfig;
const aliases = Object.entries((config.resolve?.alias ?? {}) as Record<string, string>).map(([find, replacement]): Alias => ({ find, replacement }));

export default {
  ...config,
  resolve: {
    ...config.resolve,
    alias: [...aliases, { find: /^pdfjs-dist$/, replacement: fileURLToPath(new URL('../../node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url)) }],
  },
} satisfies UserConfig;
