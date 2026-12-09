/**
 * Which of CI's slow jobs a change needs (.github/workflows/ci.yml, job "changes").
 *
 *   node scripts/ci/affected.mjs <base>      # base: a commit or ref to compare HEAD with
 *   node scripts/ci/affected.mjs             # no base: every job runs
 *
 * A job runs when the change touches a file its test script imports (followed through every
 * relative import, static or dynamic), its own folder under scripts/, or anything that affects
 * every job (dependencies, build and CI settings). The large-documents and end-to-end jobs
 * drive the whole built app, so any change under src/ counts for them. Without a base, or when the base cannot
 * be compared (a new branch, a force push), every job runs.
 *
 * Writes `<job>=true|false` lines to $GITHUB_OUTPUT and a table to the job summary. Plain
 * Node.js, no packages: it runs before `npm ci`.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

/** Each slow job: the scripts it runs (entries) and paths that count as a whole (prefixes). */
const JOBS = {
  // The end-to-end tests drive the whole built app, like perf-large.
  e2e: { entries: ['scripts/e2e/workflow.e2e.ts'], prefixes: ['scripts/e2e/', 'src/', 'public/', 'index.html', 'scripts/fuzz/signer.p12'] },
  corpus: { entries: ['scripts/corpus/run.ts', 'scripts/corpus/check.ts'], prefixes: ['scripts/corpus/'] },
  fuzz: { entries: ['scripts/fuzz/run.ts', 'scripts/fuzz/check.ts', 'scripts/fuzz/pdfjs-only.ts'], prefixes: ['scripts/fuzz/'] },
  pdfa: { entries: ['scripts/pdfa/run.ts'], prefixes: ['scripts/pdfa/'] },
  'perf-large': { entries: [], prefixes: ['scripts/perf/', 'src/', 'public/', 'index.html'] },
};
/** Changes that can break any of them. */
const EVERY_JOB = ['package.json', 'package-lock.json', '.npmrc', 'vite.config.ts', 'tsconfig.json', '.github/workflows/ci.yml', 'scripts/ci/'];

const base = process.argv[2] ?? '';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

/** Changed files, or null when there is nothing to compare with. */
function changedFiles() {
  if (!base || /^0+$/.test(base)) return null;
  try {
    return git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bnew\s+URL\s*\(\s*)['"](\.{1,2}\/[^'"?]+)(?:\?[^'"]*)?['"]/g;
const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx'];

function resolveImport(from, spec) {
  const path = normalize(join(dirname(from), spec));
  for (const ext of EXTENSIONS) {
    const file = path + ext;
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
}

/** Every repository file the entries import, directly or not. */
function importGraph(entries) {
  const seen = new Set();
  const todo = [...entries];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[mc]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const dep = resolveImport(file, m[1]);
      if (dep) todo.push(relative('.', dep));
    }
  }
  return seen;
}

const changed = changedFiles();
const result = {};
const why = {};
for (const [job, { entries, prefixes }] of Object.entries(JOBS)) {
  if (!changed) {
    result[job] = true;
    why[job] = base ? 'cannot compare with the base: running everything' : 'scheduled or started by hand';
    continue;
  }
  const graph = importGraph(entries);
  const hit = changed.find((f) => graph.has(f) || [...prefixes, ...EVERY_JOB].some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
  result[job] = Boolean(hit);
  why[job] = hit ? `changes ${hit}` : 'not affected';
}

const lines = Object.entries(result).map(([job, run]) => `${job}=${run}`);
console.log(lines.join('\n'));
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = Object.keys(result).map((job) => `| ${job} | ${result[job] ? 'runs' : 'skipped'} | ${why[job]} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['## Slow jobs for this change', '', '| Job | | Why |', '|---|---|---|', ...rows, ''].join('\n') + '\n');
}
