import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { Plugin } from 'vite';
import { CDN_PINS } from './src/lib/offline/pinned';
import { lazyStandardFonts } from './scripts/vite/standardFonts';

/**
 * Serve pdf.js's character maps (CJK and other CID fonts) and standard font
 * data (non-embedded fonts like Arial) and the image decoders (wasm) under pdfjs/ in dev and the build,
 * and the interpreter for scripts in forms (QuickJS: quickjs-eval.js and .wasm), which the form script
 * worker loads when a form with scripts is opened (src/lib/formScripts).
 */
function pdfjsAssets(): Plugin {
  const root = fileURLToPath(new URL('./node_modules/pdfjs-dist/', import.meta.url));
  const dirs = ['cmaps', 'standard_fonts', 'wasm'];
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = /\/pdfjs\/(cmaps|standard_fonts|wasm)\/([\w.-]+)$/.exec((req.url ?? '').split('?')[0]);
        if (!m) return next();
        try {
          res.setHeader('Content-Type', m[2].endsWith('.wasm') ? 'application/wasm' : m[2].endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
          res.end(readFileSync(`${root}${m[1]}/${m[2]}`));
        } catch {
          next();
        }
      });
    },
    generateBundle() {
      for (const dir of dirs) {
        for (const f of readdirSync(root + dir)) {
          if (/\.(bcmap|pfb|ttf|otf|wasm)$/.test(f) || f === 'quickjs-eval.js' || f.startsWith('LICENSE')) this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${f}`, source: readFileSync(`${root}${dir}/${f}`) });
        }
      }
    },
  };
}

/**
 * Write the offline service worker (pwa/sw.js) into the build with the list of every built file.
 * APP_CHANNEL=dev marks the dev build that GitHub Pages serves under /dev/ (CONTRIBUTING.md): it gets
 * its own offline cache, "Dev" in its installed app name, and is kept out of search engines.
 * The app shows a badge for it in the title bar (import.meta.env.VITE_APP_CHANNEL, src/components/Ribbon.tsx).
 */
const channel = process.env.APP_CHANNEL ?? '';
if (!/^[a-z]*$/.test(channel)) throw new Error(`APP_CHANNEL must be lower-case letters: ${channel}`);

function pwa(): Plugin {
  let outDir = 'dist';
  const list = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(join(dir, e.name)) : [join(dir, e.name)]));
  return {
    name: 'pwa-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml(html) {
      return channel ? html.replace('</head>', '    <meta name="robots" content="noindex" />\n  </head>') : html;
    },
    closeBundle() {
      if (channel) {
        const file = join(outDir, 'manifest.webmanifest');
        const manifest = JSON.parse(readFileSync(file, 'utf8'));
        const tag = channel[0].toUpperCase() + channel.slice(1);
        manifest.name = `${manifest.name} ${tag}`;
        manifest.short_name = `${manifest.short_name} ${tag}`;
        writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
      }
      // The spelling files (fetched on first use) with their hashes: offline.json for "Make available
      // offline" in Preferences (src/lib/offline), and with the CDN pins for the service worker's check.
      const sha = (f: string) => {
        const data = readFileSync(join(outDir, f));
        return { path: f, sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
      };
      const assets = readdirSync(join(outDir, 'assets'));
      const spellWorker = assets.find((f) => /^spellWorker-[\w-]+\.js$/.test(f));
      const spelling: Record<string, ReturnType<typeof sha>[]> = {};
      for (const f of assets) {
        const m = /^dict-(de|en-US|en-GB)-[\w-]+\.js$/.exec(f);
        if (m && spellWorker) spelling[m[1]] = [sha(`assets/${spellWorker}`), sha(`assets/${f}`)];
      }
      if (spellWorker && Object.keys(spelling).length !== 3) throw new Error(`Expected three spelling dictionaries in the build, found: ${Object.keys(spelling).join(', ')}`);
      writeFileSync(join(outDir, 'offline.json'), JSON.stringify({ spelling }, null, 1) + '\n');
      const pinned: Record<string, { sha256: string; size: number }> = { ...CDN_PINS };
      for (const f of Object.values(spelling).flat()) pinned[f.path] = { sha256: f.sha256, size: f.size };

      const files = list(outDir)
        .map((f) => relative(outDir, f).split(sep).join('/'))
        // Files for search engines, link previews and the install dialog are not needed offline.
        // The spell checker and its dictionaries (MBs) are cached when first used, not at install (see sw.js).
        .filter((f) => !/^assets\/(spellWorker|dict-)/.test(f))
        .filter((f) => f !== 'sw.js' && !f.endsWith('.map') && !/(^|\/)(LICENSE|OFL)[^/]*$/.test(f) && !/^(og-image\.jpg|screenshot-wide\.jpg|sitemap\.xml|robots\.txt)$/.test(f))
        .sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update(readFileSync(join(outDir, f)));
      const sw = readFileSync(fileURLToPath(new URL('./pwa/sw.js', import.meta.url)), 'utf8')
        .replace('self.__FILES__', JSON.stringify(files.map((f) => (f === 'index.html' ? './' : f)).concat('index.html')))
        .replace('self.__VERSION__', JSON.stringify(hash.digest('hex').slice(0, 12)))
        .replace('self.__CHANNEL__', JSON.stringify(channel))
        .replace('self.__PINNED__', JSON.stringify(pinned));
      writeFileSync(join(outDir, 'sw.js'), sw);
    },
  };
}

export default defineConfig({
  // Served from a sub-path on GitHub Pages (e.g. /PDF-Xploder/); see .github/workflows/pages.yml.
  base: process.env.BASE_PATH || '/',
  plugins: [react(), lazyStandardFonts(), pdfjsAssets(), pwa()],
  define: { 'import.meta.env.VITE_APP_CHANNEL': JSON.stringify(channel) },
  resolve: {
    alias: [
      // The spelling dictionaries' files (their packages only export a Node.js loader). See src/lib/spell/.
      { find: 'spell-dictionaries', replacement: fileURLToPath(new URL('./node_modules/', import.meta.url)) },
      // Internal module of @cantoo/pdf-lib (not in its package exports) used to
      // derive a file's encryption key from a password. See src/lib/security.ts.
      { find: 'pdf-lib-internal/crypto', replacement: fileURLToPath(new URL('./node_modules/@cantoo/pdf-lib/es/core/crypto.js', import.meta.url)) },
      // pdf-lib's colour parsing with sRGB only, instead of every colour space (src/lib/vendor/culoriRgb.ts).
      // Exactly "culori": the stand-in itself imports "culori/fn".
      { find: /^culori$/, replacement: fileURLToPath(new URL('./src/lib/vendor/culoriRgb.ts', import.meta.url)) },
      // XML escaping only, instead of every HTML entity name (src/lib/vendor/xmlEntities.ts).
      { find: /^html-entities$/, replacement: fileURLToPath(new URL('./src/lib/vendor/xmlEntities.ts', import.meta.url)) },
    ],
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ['pdfjs-dist'],
          'pdf-lib': ['@cantoo/pdf-lib'],
          react: ['react', 'react-dom'],
        },
      },
    },
  },
  // The PDF worker loads fonts and other parts on demand: it has to be a module.
  worker: { format: 'es', plugins: () => [lazyStandardFonts()] },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
  // Parallel checkouts of this repository (git worktrees) share one node_modules through
  // a junction: give each checkout its own vite cache, so concurrent test or build runs
  // cannot race on the same cache directory, and the parent directory (where the real
  // node_modules lives) is allowed, so tests may load packages through the junction.
  server: { fs: { allow: [process.cwd(), resolve(process.cwd(), '..')] } },
  cacheDir: `node_modules/.vite-${basename(process.cwd())}`,
  // RSA key generation and full-document round trips can take a while on slow disks.
  test: { environment: 'node', include: ['tests/**/*.test.ts'], setupFiles: ['tests/setup.ts'], testTimeout: 120_000 },
});
