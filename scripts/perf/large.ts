/**
 * Large documents: opens a 2,000-page text file and a 300 MB scan (made by fixtures.ts)
 * in the built app, in Chromium with the CPU slowed down 2×, and times what a reader does
 * first, as the median of several fresh loads:
 *
 *   - first page: choosing the file in the open dialog until its first page is drawn,
 *   - jump: going to the middle page until it is drawn,
 *   - scrolling: frames while scrolling through 30 pages quickly (the 95th percentile
 *     frame time), and how long the pages in view stay blank once the scrolling stops,
 *   - search: Ctrl+F and a word until the matches are listed (reads every page's text),
 *   - save: Ctrl+S after adding a comment, until the file is handed to the browser,
 *   - memory: the most the browser's processes used together (proportional set size,
 *     Linux only), and how much the file itself is.
 *
 * Fails when a median is over its budget under "large" in scripts/perf/budget.json.
 *
 *   npm run perf:large                   (builds into .perf/dist-large first)
 *   PERF_RUNS=1 PERF_ONLY=scan npm run perf:large
 *   PERF_NO_BUILD=1 npm run perf:large   (reuses the last build)
 */
import { chromium, type Browser, type Page } from 'playwright';
import { build, preview } from 'vite';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureFixtures, LONG_PDF, SCAN_PDF, SEARCH_WORD } from './fixtures';

type Metric = 'firstPageMs' | 'jumpMs' | 'scrollFrameP95Ms' | 'scrollSettleMs' | 'searchMs' | 'saveMs' | 'peakMemoryMB';
type Limits = Record<Metric, number>;
const budget: { large: { long: Limits; scan: Limits } } = JSON.parse(readFileSync(resolve('scripts/perf/budget.json'), 'utf8'));

const RUNS = Number(process.env.PERF_RUNS ?? 3);
const ONLY = process.env.PERF_ONLY;
const CPU_SLOWDOWN = 2;
const outDir = resolve('.perf/dist-large');

await ensureFixtures();

// The production build, with the store reachable from the test (VITE_EXPOSE_STORE, see main.tsx):
// the comment before saving is added through it.
if (!process.env.PERF_NO_BUILD || !existsSync(outDir)) {
  process.env.NODE_ENV = 'production';
  process.env.VITE_EXPOSE_STORE = '1';
  await build({ root: resolve('.'), mode: 'production', logLevel: 'error', build: { outDir, emptyOutDir: true } });
}

const server = await preview({ root: resolve('.'), logLevel: 'error', build: { outDir }, preview: { port: 0, strictPort: false } });
const url = server.resolvedUrls?.local[0];
if (!url) throw new Error('Preview server did not start');

/** Memory of the browser started by this process: the sum of its processes' proportional set sizes. */
function browserMemory(): number | null {
  if (!existsSync('/proc/self/stat')) return null;
  const parent = new Map<number, number>();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      parent.set(Number(d), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
    } catch {
      // Ended meanwhile.
    }
  }
  const ours = (pid: number): boolean => {
    for (let p = parent.get(pid); p; p = parent.get(p)) if (p === process.pid) return true;
    return false;
  };
  let kb = 0;
  for (const pid of parent.keys()) {
    if (!ours(pid)) continue;
    try {
      const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'));
      if (m) kb += Number(m[1]);
    } catch {
      // Ended meanwhile, or not readable.
    }
  }
  return kb * 1024;
}

const drawn = (index: number) => `.page[data-index="${index}"] canvas.page-canvas`;

async function waitIdle(page: Page) {
  await page.waitForFunction(() => !(window as unknown as { __store: { getState(): { busy: string | null } } }).__store.getState().busy, null, { timeout: 300_000 });
}

type Run = Record<Metric, number>;

async function measure(browser: Browser, file: string, searchWord: string): Promise<Run> {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  // The file input instead of the open dialog of the File System Access API, which a test cannot answer.
  await context.addInitScript(() => {
    (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker = undefined;
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));

  let peak = 0;
  const sample = () => (peak = Math.max(peak, browserMemory() ?? 0));
  const sampler = setInterval(sample, 200);
  try {
    await page.goto(url!);
    await page.locator('.welcome-actions button').first().waitFor({ state: 'visible', timeout: 60_000 });
    await page.waitForFunction(() => !!(window as unknown as { __store?: unknown; __app?: unknown }).__app, null, { timeout: 60_000 });

    // Open (once the app is idle: while restoring the last session it ignores shortcuts).
    await waitIdle(page);
    let chooser = null;
    for (let i = 0; i < 3 && !chooser; i++) {
      const next = page.waitForEvent('filechooser', { timeout: 10_000 }).catch(() => null);
      await page.keyboard.press('Control+o');
      chooser = await next;
    }
    if (!chooser) throw new Error('Ctrl+O did not show the open dialog');
    const t0 = Date.now();
    await chooser.setFiles(file);
    await page.locator(drawn(0)).waitFor({ state: 'attached', timeout: 300_000 });
    const firstPageMs = Date.now() - t0;
    await waitIdle(page);

    // Jump to the middle.
    const n: number = await page.evaluate(() => (window as unknown as { __store: { getState(): { pageIds: string[] } } }).__store.getState().pageIds.length);
    const mid = Math.floor(n / 2);
    const t1 = Date.now();
    await page.evaluate((p) => (window as unknown as { __store: { getState(): { goToPage(p: number): void } } }).__store.getState().goToPage(p), mid);
    await page.locator(drawn(mid)).waitFor({ state: 'attached', timeout: 120_000 });
    const jumpMs = Date.now() - t1;

    // Scroll through 30 pages, a step every frame (five pages a second at 60 frames a second).
    const scroll = await page.evaluate(async () => {
      const el = document.querySelector<HTMLElement>('.viewer')!;
      const pageH = document.querySelector<HTMLElement>('.page-slot')!.offsetHeight + 12;
      const total = pageH * 30;
      const step = pageH / 12;
      const frames: number[] = [];
      let last = performance.now();
      for (let y = 0; y < total; y += step) {
        el.scrollTop += step;
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        frames.push(now - last);
        last = now;
      }
      frames.sort((a, b) => a - b);
      return { p95: frames[Math.floor(frames.length * 0.95)] };
    });
    // The pages in view once the scrolling stops: how long until they are all drawn.
    const t2 = Date.now();
    await page.waitForFunction(
      () => {
        const el = document.querySelector<HTMLElement>('.viewer')!;
        const r = el.getBoundingClientRect();
        const inView = [...el.querySelectorAll<HTMLElement>('.page')].filter((p) => {
          const b = p.getBoundingClientRect();
          return b.bottom > r.top && b.top < r.bottom;
        });
        return inView.length > 0 && inView.every((p) => p.querySelector('canvas.page-canvas'));
      },
      null,
      { timeout: 120_000, polling: 'raf' },
    );
    const scrollSettleMs = Date.now() - t2;

    // Search.
    await page.keyboard.press('Control+f');
    const input = page.locator('.search-form input');
    await input.fill(searchWord);
    const t3 = Date.now();
    await input.press('Enter');
    await page.locator('.panel .muted.small.pad').filter({ hasText: /\d+ match/ }).waitFor({ timeout: 300_000 });
    const searchMs = Date.now() - t3;

    // Save after an edit (a note on the first page): the document is rebuilt with it.
    await page.evaluate(() => {
      const s = (window as unknown as { __store: { getState(): { addAnnotation(i: number, a: unknown): void; author: string } } }).__store.getState();
      s.addAnnotation(0, { id: 'perf-note', type: 'note', color: '#ffd400', opacity: 1, author: s.author, createdAt: Date.now(), at: { x: 100, y: 700 }, text: 'Checked' });
    });
    await waitIdle(page);
    const download = page.waitForEvent('download', { timeout: 300_000 });
    const t4 = Date.now();
    await page.keyboard.press('Control+s');
    const saved = await download;
    const saveMs = Date.now() - t4;
    const savedPath = await saved.path();
    if (statSync(savedPath).size < statSync(file).size * 0.5) throw new Error(`The saved file is much smaller than the original (${statSync(savedPath).size} bytes)`);
    sample();

    if (errors.length) throw new Error(`The page reported errors:\n${errors.join('\n')}`);
    return { firstPageMs, jumpMs, scrollFrameP95Ms: Math.round(scroll.p95), scrollSettleMs, searchMs, saveMs, peakMemoryMB: Math.round(peak / 1024 / 1024) };
  } finally {
    clearInterval(sampler);
    await context.close();
  }
}

const LABELS: Record<Metric, string> = {
  firstPageMs: 'First page drawn (from choosing the file)',
  jumpMs: 'Middle page drawn (after going to it)',
  scrollFrameP95Ms: 'Scrolling: 95th percentile frame',
  scrollSettleMs: 'Scrolling: pages in view drawn after stopping',
  searchMs: 'Search: matches listed',
  saveMs: 'Save after adding a comment',
  peakMemoryMB: 'Peak memory of the browser',
};
const unit = (m: Metric) => (m === 'peakMemoryMB' ? 'MB' : 'ms');

const browser = await chromium.launch(process.env.PERF_CHROMIUM ? { executablePath: process.env.PERF_CHROMIUM } : {});
const failures: string[] = [];
const sections: string[] = [];
try {
  const docs = [
    { key: 'long' as const, file: LONG_PDF, word: SEARCH_WORD, title: '2,000 pages of text' },
    { key: 'scan' as const, file: SCAN_PDF, word: SEARCH_WORD, title: 'Scanned pages' },
  ].filter((d) => !ONLY || d.key === ONLY);
  for (const doc of docs) {
    const runs: Run[] = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await measure(browser, doc.file, doc.word);
      console.log(`${doc.key} run ${i + 1}: ${Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      runs.push(r);
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const limits = budget.large[doc.key];
    const mb = statSync(doc.file).size / 1024 / 1024;
    const rows = (Object.keys(LABELS) as Metric[]).map((m) => {
      const v = median(runs.map((r) => r[m]));
      // No memory reading on this system (not Linux): nothing to compare.
      const skip = m === 'peakMemoryMB' && v === 0;
      if (!skip && v > limits[m]) failures.push(`${doc.title}: ${LABELS[m].toLowerCase()} was ${v} ${unit(m)}, over the budget of ${limits[m]} ${unit(m)}.`);
      return `| ${LABELS[m]} | ${skip ? 'n/a' : `${v} ${unit(m)}`} | ${limits[m]} ${unit(m)} |`;
    });
    sections.push(`### ${doc.title} (${mb.toFixed(0)} MB)`, '', '| | Median | Budget |', '|---|---:|---:|', ...rows, '');
  }
} finally {
  await browser.close();
  await new Promise<void>((done) => server.httpServer.close(() => done()));
}

const summary = [
  '## Large documents',
  '',
  `Median of ${RUNS} fresh loads, CPU slowed down ${CPU_SLOWDOWN}×, no service worker.`,
  '',
  ...sections,
  failures.length ? failures.map((f) => `- ❌ ${f}`).join('\n') : '✅ Within budget.',
  '',
].join('\n');
console.log('\n' + summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
if (failures.length) {
  console.error('If the slowdown is intended, raise the budget in scripts/perf/budget.json in the same pull request and say why.');
  process.exit(1);
}
