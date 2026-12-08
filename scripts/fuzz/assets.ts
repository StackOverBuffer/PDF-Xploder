/**
 * Fonts and the font subsetter's wasm, read from disk instead of fetched: in Node, the app's
 * own loaders would fetch them from the web (the donor fonts come from a CDN), so the files
 * the fuzz test makes and saves would depend on whether the machine is online.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setFontSource } from '../../src/lib/fonts';
import { setSubsetWasmLoader } from '../../src/lib/subset';

const require = createRequire(import.meta.url);
const fontFiles: Record<string, string> = {
  sans: 'public/fonts/NotoSans-Regular.ttf',
  sansBold: 'public/fonts/NotoSans-Bold.ttf',
  symbols: 'public/fonts/NotoSansSymbols2-Regular.ttf',
};

export function useLocalAssets() {
  setFontSource(async (key) => (fontFiles[key] ? new Uint8Array(await readFile(fontFiles[key])) : null));
  setSubsetWasmLoader(() => readFile(require.resolve('harfbuzzjs/dist/harfbuzz-subset.wasm')));
}
