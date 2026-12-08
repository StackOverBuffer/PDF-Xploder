/**
 * Stand-in for the `culori` package as @cantoo/pdf-lib imports it (aliased in vite.config.ts).
 *
 * pdf-lib only calls `converter('rgb')`, to read CSS colour strings in drawSvg(), which the app
 * does not use. The full `culori` entry registers every colour space it knows (about 10 KB
 * gzipped of startup code); this registers sRGB only, which still reads hex, rgb(), rgba(),
 * named colours and `transparent`.
 */
import { converter, modeRgb, useMode } from 'culori/fn';

useMode(modeRgb);

export { converter };
