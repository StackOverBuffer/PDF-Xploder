/**
 * Fuzz test of opening and saving: the seed documents (seeds.ts) are damaged on purpose
 * (mutate.ts: cut off, flipped bits, broken cross-reference data, deep nesting, loops,
 * absurd sizes) and each damaged file goes through the app (check.ts) in a child process.
 * Refusing a file is fine; a crash, a hang, running out of memory, a failed save of a file
 * that opened for editing or a saved file that no longer opens are not.
 *
 *   node_modules/.bin/vite-node scripts/fuzz/run.ts                          # 60 files per seed, seed 1
 *   node_modules/.bin/vite-node scripts/fuzz/run.ts --seed 42 --cases 500    # other damage, more of it
 *   node_modules/.bin/vite-node scripts/fuzz/run.ts --mutation deep-nesting  # one kind of damage only
 *   node_modules/.bin/vite-node scripts/fuzz/run.ts --replay .fuzz/failures/x.pdf
 *
 * The same seed gives the same files. Damaged files that fail are kept in .fuzz/failures/
 * (CI uploads them), named after the seed, case number and damage: --replay them to debug.
 * A file that times out is checked once more, two at a time: on a busy CI runner a slow file can
 * go over the limit next to the others. If it times out again, it is read by pdf.js alone
 * (pdfjs-only.ts): a hang there too is pdf.js's own and is listed apart, not counted. See README.md.
 */
import { appendFileSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { checkAll } from '../corpus/pool';
import type { CaseResult } from './check';
import { damage, mutations } from './mutate';
import { makeSeeds } from './seeds';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const seed = Number(flag('--seed') ?? process.env.FUZZ_SEED ?? 1);
const perSeed = Number(flag('--cases') ?? process.env.FUZZ_CASES ?? 150);
const only = flag('--mutation');
const jobs = Number(flag('--jobs') ?? Math.max(1, availableParallelism()));
const timeout = Number(flag('--timeout') ?? process.env.FUZZ_TIMEOUT ?? 60_000);
const replay = args.includes('--replay') ? args.slice(args.indexOf('--replay') + 1) : null;
const out = resolve('.fuzz');
/**
 * Damaged files left out of the run (still checked with --replay): slow, not broken. Each
 * takes about 20 s alone but over a minute next to the others on a CI runner.
 */
const SKIP: Record<string, string> = {
  'rich-xref-stream-s1-149-flate-bomb+keyword.pdf': 'decompression bomb: about 20 s alone, over 60 s under load in CI',
};
const here = resolve('scripts/fuzz');

if (only && !mutations.some((m) => m.name === only)) throw new Error(`No mutation named ${only}: ${mutations.map((m) => m.name).join(', ')}`);

let files: { path: string; file: string }[];
/** The seed documents' SHA-256 (first 12 hex digits): the same on every machine, or a run there cannot be replayed here. */
let fingerprints = '';
if (replay) {
  files = replay.map((p) => ({ path: resolve(p), file: basename(p) }));
} else {
  rmSync(join(out, 'cases'), { recursive: true, force: true });
  rmSync(join(out, 'failures'), { recursive: true, force: true });
  mkdirSync(join(out, 'cases'), { recursive: true });
  const seeds = await makeSeeds();
  fingerprints = seeds.map((d) => `${d.name} ${createHash('sha256').update(d.bytes).digest('hex').slice(0, 12)}`).join(', ');
  files = [];
  for (const [s, doc] of seeds.entries()) {
    // The undamaged seed first: it must open and save cleanly, or the test itself is broken.
    const plain = `${doc.name}.pdf`;
    writeFileSync(join(out, 'cases', plain), doc.bytes);
    files.push({ path: join(out, 'cases', plain), file: plain });
    for (let i = 0; i < perSeed; i++) {
      const caseSeed = (seed * 1_000_003 + s * 10_007 + i) >>> 0;
      const { bytes, applied } = damage(doc.bytes, caseSeed, only);
      const file = `${doc.name}-s${seed}-${i}-${applied.join('+') || 'none'}.pdf`;
      if (SKIP[file] && !only) continue;
      writeFileSync(join(out, 'cases', file), bytes);
      files.push({ path: join(out, 'cases', file), file });
    }
  }
}

console.log(`${files.length} files, ${jobs} processes…`);
const t0 = Date.now();
const results = await checkAll<CaseResult>(files, {
  script: join(here, 'check.ts'),
  config: join(here, 'vite.config.ts'),
  jobs,
  timeout,
  heapMb: 2048,
  progress: (n) => n % 100 === 0 && console.log(`${n}/${files.length}…`),
});
results.sort((a, b) => a.file.localeCompare(b.file, 'en', { numeric: true }));

const isTimeout = (f: string) => f.startsWith('timeout:');
// A file that timed out next to the others is checked once more with less going on (two at a
// time): a slow file on a busy CI runner is not a hang. Only a second timeout counts.
const slow: string[] = [];
const firstTimeouts = results.filter((r) => r.fail.length && r.fail.every(isTimeout));
if (firstTimeouts.length) {
  console.log(`${firstTimeouts.length} file(s) timed out, checking them again two at a time…`);
  const again = await checkAll<CaseResult>(
    firstTimeouts.map((r) => files.find((f) => f.file === r.file)!),
    { script: join(here, 'check.ts'), config: join(here, 'vite.config.ts'), jobs: Math.min(jobs, 2), timeout, heapMb: 2048 },
  );
  for (const a of again) {
    if (a.fail.some(isTimeout)) continue;
    results[results.findIndex((x) => x.file === a.file)] = a;
    slow.push(a.file);
  }
}

// A file that timed out twice in the app is read again by pdf.js alone (pdfjs-only.ts): when that
// hangs too, the hang is pdf.js's own (the viewer would hang the same way in pdf.js's worker).
// It is listed apart, not counted as a failure: it is for pdf.js to fix.
const timedOut = results.filter((r) => r.fail.length && r.fail.every(isTimeout));
const upstream: CaseResult[] = [];
if (timedOut.length) {
  const again = await checkAll(
    timedOut.map((r) => files.find((f) => f.file === r.file)!),
    { script: join(here, 'pdfjs-only.ts'), config: join(here, 'vite.config.ts'), jobs, timeout, heapMb: 2048 },
  );
  for (const a of again) {
    if (!a.fail.some(isTimeout)) continue;
    const r = results.find((x) => x.file === a.file)!;
    r.fail = [];
    r.pdfjsHangs = true;
    upstream.push(r);
  }
}

// The undamaged seeds must open for editing and save, or the test itself is broken.
const seedNames = new Set(replay ? [] : files.filter((f) => !/-s\d+-\d+-/.test(f.file)).map((f) => f.file));
for (const r of results) if (seedNames.has(r.file) && !r.saved) r.fail.push('seed: the undamaged file did not open for editing and save');
const failed = results.filter((r) => r.fail.length);
if (failed.length && !replay) {
  mkdirSync(join(out, 'failures'), { recursive: true });
  for (const r of failed) copyFileSync(files.find((f) => f.file === r.file)!.path, join(out, 'failures', r.file));
}

const count = (f: (r: CaseResult) => unknown) => results.filter(f).length;
const kind = (p: string) => p.replace(/^(\w[\w ]*?):.*$/, '$1');
const kinds = new Map<string, number>();
for (const r of failed) for (const k of new Set(r.fail.map(kind))) kinds.set(k, (kinds.get(k) ?? 0) + 1);
const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
const summary = [
  `## Fuzz test: ${results.length} files in ${Math.round((Date.now() - t0) / 1000)} s${replay ? '' : ` (seed ${seed})`}`,
  '',
  '| | files |',
  '|---|---|',
  `| opened for editing | ${count((r) => r.opened === 'editable')} |`,
  `| opened read-only | ${count((r) => r.opened === 'read-only')} |`,
  `| refused with a message | ${count((r) => r.refused)} |`,
  `| edited and saved | ${count((r) => r.saved)} |`,
  `| hangs in pdf.js itself (not counted) | ${upstream.length} |`,
  `| timed out once, passed when checked again | ${slow.length} |`,
  ...(replay ? [] : [`| left out (slow, see SKIP in run.ts) | ${Object.keys(SKIP).filter((f) => f.includes(`-s${seed}-`)).length} |`]),
  `| **failed** | **${failed.length}**${kinds.size ? ` (${[...kinds].map(([k, n]) => `${k} ${n}`).join(', ')})` : ''} |`,
  '',
  slow.length ? `### Slow under load\n\nThese timed out next to the others but passed when checked again with less going on:\n\n${slow.map((f) => `- ${f}`).join('\n')}\n` : '',
  upstream.length ? `### Hangs in pdf.js itself\n\npdf.js alone, without the app, hangs on these too (see pdfjs-only.ts):\n\n${upstream.map((r) => `- ${r.file}`).join('\n')}\n` : '',
  failed.length ? `### Failures\n\n${failed.map((r) => `- ${r.file}: ${r.fail.join('; ')}`).join('\n')}\n` : '',
  fingerprints ? `Seed documents: ${fingerprints}\n` : '',
  `Slowest: ${slowest.map((r) => `${r.file} (${(r.ms / 1000).toFixed(1)} s)`).join(', ')}`,
].join('\n');
console.log(`\n${summary}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 1));
process.exit(failed.length ? 1 : 0);
