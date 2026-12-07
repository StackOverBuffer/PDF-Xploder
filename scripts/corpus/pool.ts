/**
 * Child processes that check files one at a time (the corpus test and the fuzz test): a file
 * that hangs past the timeout gets its process killed, and a process that dies (out of memory,
 * a stack overflow) is replaced. Either counts against the file as `timeout` or `crash`.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';

export interface Checked {
  file: string;
  fail: string[];
  ms: number;
}

export interface PoolOptions {
  /** The worker script (run with vite-node); it answers each { path, file } with a result. */
  script: string;
  /** Vite config for the worker (vite-node --config). */
  config?: string;
  jobs: number;
  /** Per file, in ms. */
  timeout: number;
  /** The worker's heap limit in MB. */
  heapMb: number;
  /** Called with each result as it comes in. */
  progress?(done: number): void;
}

interface Worker {
  proc: ChildProcess;
  busy?: { file: string; timer: NodeJS.Timeout; resolve(r: Checked): void };
}

const viteNode = resolve('node_modules/vite-node/vite-node.mjs');

function spawn(o: PoolOptions): Promise<Worker> {
  return new Promise((ready) => {
    const proc = fork(viteNode, [...(o.config ? ['--config', o.config] : []), o.script], {
      execArgv: [`--max-old-space-size=${o.heapMb}`],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    const w: Worker = { proc };
    proc.stderr!.on('data', () => {}); // pdf.js warnings
    proc.on('message', (m: Checked | { ready: true }) => {
      if ('ready' in m) return ready(w);
      const b = w.busy;
      if (!b) return;
      clearTimeout(b.timer);
      w.busy = undefined;
      b.resolve(m);
    });
    proc.on('exit', (code, signal) => {
      const b = w.busy;
      if (!b) return;
      clearTimeout(b.timer);
      w.busy = undefined;
      b.resolve({ file: b.file, fail: [`crash: process exited (${signal ?? code})`], ms: 0 });
    });
  });
}

async function runOne<R extends Checked>(w: Worker, o: PoolOptions, path: string, file: string): Promise<{ result: R; dead: boolean }> {
  let dead = false;
  const t0 = Date.now();
  const result = await new Promise<Checked>((res) => {
    const timer = setTimeout(() => {
      dead = true;
      w.busy = undefined;
      w.proc.kill('SIGKILL');
      res({ file, fail: [`timeout: over ${o.timeout / 1000} s`], ms: o.timeout });
    }, o.timeout);
    w.busy = { file, timer, resolve: res };
    w.proc.send({ path, file });
  });
  if (!result.ms) result.ms = Date.now() - t0;
  return { result: result as R, dead: dead || w.proc.exitCode !== null || w.proc.signalCode !== null };
}

/** Check every file (path and name) in `o.jobs` processes; results in the order they finish. */
export async function checkAll<R extends Checked>(files: { path: string; file: string }[], o: PoolOptions): Promise<R[]> {
  const results: R[] = [];
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.min(o.jobs, files.length) }, async () => {
      let w = await spawn(o);
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { result, dead } = await runOne<R>(w, o, next.path, next.file);
        results.push(result);
        o.progress?.(results.length);
        if (dead) w = await spawn(o);
      }
      w.proc.kill();
    }),
  );
  return results;
}
