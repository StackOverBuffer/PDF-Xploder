# Compare documents implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Roadmap item 3 — compare the open document against a picked file, side by side, with word-level text differences marked on the pages, visual-difference regions, and a change list that jumps between edits.

**Architecture:** A pure, DOM-free diff core in `src/lib/compare.ts` (word tokens + LCS over words; luminance grid + cell merging over RGBA buffers) carries every decision-bearing behaviour and is unit-tested. `src/components/CompareDialog.tsx` (lazy, like every dialog) owns all state locally: it picks the second file, pairs pages by index + offset, extracts text via `pageTextRuns`, renders via `renderToCanvas`, and draws overlays. The store is not touched.

**Tech Stack:** TypeScript, React, zustand (dialog open state only), pdf.js via the existing `src/lib/pdfjs.ts` helpers, `@cantoo/pdf-lib` in tests where a document is needed, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-23-compare-documents-design.md`

## Global Constraints

- No package installs of any kind (`AGENTS.md`); test with `npm test -- tests/compare.test.ts`, full suite `npm test`, types `npm run typecheck`, build `npm run build`.
- Every user-visible string: English key in code, German entry in `src/locales/de/ui.ts` (placeholders `{…}` survive; `tests/locales.test.ts` checks).
- `src/lib/compare.ts` stays DOM-free: its only DOM-adjacent input is already-extracted data (`TextRun[]`, `Uint8ClampedArray`); the canvas lives in the dialog.
- `src/lib/compare` and `src/components/CompareDialog` must never enter the start-up chunk: add both to `lazyOnly` in `scripts/perf/budget.json` in the dialog task.
- Do not modify `package.json`, `package-lock.json`, `.npmrc`, `osv-scanner.toml`, `scripts/supply-chain/`, `.github/` (AGENTS.md; `budget.json` is a perf budget, not supply-chain).
- Branch `compare-documents`. Never push; commit locally per task. Never run `git checkout`/`reset`/`rebase`/`stash`.
- Do not run `npm run corpus`, the perf timing scripts, `npm audit`, or a dev server.

## Review Focus

1. A second file that is unreadable or password-protected: the dialog notifies ("The file could not be read." / the open flow's password prompt) and stays usable — no crash, no half-compared state. Pinned manually in Task 4's verification (dialog-level); the empty-text-side case is pinned in Task 2.
2. Different page counts (or an offset) leave pages without a partner: the pair list includes one-sided pairs, the change list says "page … only on this side", both directions work. Dialog-level; the underlying empty-side behaviour is pinned by Task 2's tests.
3. Scanned pages without a text layer: `textChanges([], [])` yields no phantom changes, and the raster comparison still marks real differences. Pinned in Task 2 and Task 3.
4. Whitespace-only edits are not differences; case-only edits are. Pinned in Task 2 (`textChanges`) and Task 1 (`diffWords`).
5. Two identical documents: an empty change list, no raster flags, every pair navigable. Pinned in Task 2 and Task 3.

---

### Task 1: Word tokens and the LCS word diff

**Files:**
- Create: `src/lib/compare.ts`
- Test: `tests/compare.test.ts`

**Interfaces:**
- Consumes: `TextRun` (`src/lib/pdfjs.ts`, `{ str, rect }`, user-space), `Rect` (`src/lib/types.ts`, `{ x, y, w, h }`) — both type-only imports.
- Produces:
  - `export interface Word { text: string; rect: Rect }`
  - `export type DiffOp = { type: 'equal' | 'insert' | 'delete'; words: Word[] }`
  - `export function wordsOf(runs: TextRun[]): Word[]`
  - `export function diffWords(a: Word[], b: Word[]): { ops: DiffOp[] }`

- [ ] **Step 1: Write the failing tests** in `tests/compare.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { diffWords, wordsOf, type Word } from '../src/lib/compare';
import type { TextRun } from '../src/lib/pdfjs';

const run = (str: string, x = 0): TextRun => ({ str, rect: { x, y: 700, w: str.length * 5, h: 12 } });
const word = (text: string): Word => ({ text, rect: { x: 0, y: 0, w: 1, h: 1 } });

it('splits runs into words with boxes beside each other', () => {
  const ws = wordsOf([run('Hello wide world', 10)]);
  expect(ws.map((w) => w.text)).toEqual(['Hello', 'wide', 'world']);
  expect(ws[1].rect.x).toBeCloseTo(ws[0].rect.x + ws[0].rect.w, 5);
  expect(ws[0].rect.y).toBe(700);
});

it('keeps a single-word run box and drops whitespace-only runs', () => {
  expect(wordsOf([run('alone', 3)]).map((w) => w.rect)).toEqual([{ x: 3, y: 700, w: 25, h: 12 }]);
  expect(wordsOf([run('   ')])).toEqual([]);
});

it('finds everything equal when the words match', () => {
  const w = wordsOf([run('a b c')]);
  expect(diffWords(w, [...w]).ops.every((o) => o.type === 'equal')).toBe(true);
});

it('orders equal, insert and equal for an added word', () => {
  const { ops } = diffWords(wordsOf([run('a b')]), wordsOf([run('a x b')]));
  expect(ops.map((o) => o.type)).toEqual(['equal', 'insert', 'equal']);
  expect(ops[1].words.map((w) => w.text)).toEqual(['x']);
});

it('reports a removed word from the left side', () => {
  const { ops } = diffWords(wordsOf([run('a b c')]), wordsOf([run('a c')]));
  expect(ops.map((o) => o.type)).toEqual(['equal', 'delete', 'equal']);
  expect(ops[1].words.map((w) => w.text)).toEqual(['b']);
});

it('treats case and punctuation as part of the word', () => {
  expect(diffWords(wordsOf([run('Net')]), wordsOf([run('net')])).ops.some((o) => o.type !== 'equal')).toBe(true);
  expect(diffWords(wordsOf([run('end.')]), wordsOf([run('end')])).ops.some((o) => o.type !== 'equal')).toBe(true);
});
```

- [ ] **Step 2: Run `npm test -- tests/compare.test.ts` — expect FAIL** (`compare.ts` does not exist).

- [ ] **Step 3: Implement `wordsOf` and `diffWords` in `src/lib/compare.ts`**:
  - `wordsOf`: split each `run.str` on `/\s+/`, skipping whitespace-only runs; a multi-word run divides its width across its words proportionally to character counts, laid out left to right from `rect.x` (the run's `y`/`h` are kept as-is).
  - `diffWords`: LCS dynamic programming table over the two word arrays (numbers, rows of `Int32Array`), walk back from the end to produce the ops in order, merging consecutive words of the same op type into one `DiffOp`.

- [ ] **Step 4: Run `npm test -- tests/compare.test.ts` — expect PASS.**

- [ ] **Step 5: Commit**

```bash
git add src/lib/compare.ts tests/compare.test.ts
git commit -m "Compare: word tokens and the LCS word diff"
```

### Task 2: Text changes with context, empty sides and the size cap

**Files:**
- Modify: `src/lib/compare.ts`
- Test: `tests/compare.test.ts`

**Interfaces:**
- Consumes: `wordsOf`, `diffWords` (Task 1).
- Produces:
  - `export interface TextChange { kind: 'insert' | 'delete' | 'replace'; left: Word[]; right: Word[]; context: string }`
  - `export function textChanges(left: TextRun[], right: TextRun[]): TextChange[]`
  - A module-level `const MAX_TOKENS = 3000` (not exported).

- [ ] **Step 1: Write the failing tests** (append to `tests/compare.test.ts`):

```ts
import { textChanges } from '../src/lib/compare';

it('returns no changes for identical or whitespace-only-different text', () => {
  expect(textChanges([run('a b c')], [run('a  b   c')])).toEqual([]);
});

it('returns no changes when both pages have no text', () => {
  expect(textChanges([], [])).toEqual([]);
});

it('merges neighbouring edits into one replace and keeps context', () => {
  const cs = textChanges([run('The price is net 30 days EUR.')], [run('The price is net 45 days EUR.')]);
  expect(cs).toHaveLength(1);
  expect(cs[0].kind).toBe('replace');
  expect(cs[0].left.map((w) => w.text)).toEqual(['30']);
  expect(cs[0].right.map((w) => w.text)).toEqual(['45']);
  expect(cs[0].context).toContain('price');
  expect(cs[0].context).toContain('days');
});

it('reports an insert when the left page has no text', () => {
  const cs = textChanges([], [run('only here')]);
  expect(cs.map((c) => c.kind)).toEqual(['insert']);
  expect(cs[0].left).toEqual([]);
});

it('falls back to one whole-page replace beyond the token cap', () => {
  // 1501 two-word runs per side = 3002 tokens, past MAX_TOKENS = 3000.
  const left: TextRun[] = Array.from({ length: 1501 }, (_, i) => run(`a${i} b${i}`));
  const right: TextRun[] = Array.from({ length: 1501 }, (_, i) => run(`c${i} d${i}`));
  const changed = textChanges(left, right);
  expect(changed).toHaveLength(1);
  expect(changed[0].kind).toBe('replace');
  expect(changed[0].left).toHaveLength(3002);
  expect(changed[0].right).toHaveLength(3002);
});
```

(Shape the last test to what it pins — the cap behaviour of `textChanges`; drop the two `void` lines and the stray `diffWords` assertion if they read as noise, keeping exactly one clear test of the fallback: a left/right pair over 3000 tokens yields a single `replace` change carrying both sides' full word lists.)

- [ ] **Step 2: Run `npm test -- tests/compare.test.ts` — expect FAIL** (`textChanges` not exported).

- [ ] **Step 3: Implement `textChanges`** in `src/lib/compare.ts`: if either side tokenises beyond `MAX_TOKENS` words, return `[{ kind: 'replace', left: wordsOf(left), right: wordsOf(right), context: '' }]`; otherwise run `diffWords` and merge runs of consecutive non-equal ops into one change (`delete` → `insert` adjacency becomes `replace`; a change is `insert` when it has no left words, `delete` when no right words); `context` joins the up-to-6 equal words before and after the change with single spaces, capped at 60 characters.

- [ ] **Step 4: Run `npm test -- tests/compare.test.ts` — expect PASS**, then `npm test` (the whole suite must stay green).

- [ ] **Step 5: Commit**

```bash
git add src/lib/compare.ts tests/compare.test.ts
git commit -m "Compare: text changes with context, empty sides and the size cap"
```

### Task 3: The raster difference grid

**Files:**
- Modify: `src/lib/compare.ts`
- Test: `tests/compare.test.ts`

**Interfaces:**
- Produces:
  - `export interface GridSize { cols: number; rows: number }`
  - `export function luminanceGrid(data: Uint8ClampedArray | Uint8Array, width: number, height: number, cell: number): Float32Array` — mean luminance `0.299R + 0.587G + 0.114B` (0–255) per cell; `cols = ceil(width / cell)`, edge cells cover the remaining pixels.
  - `export function changedCells(ga: Float32Array, gb: Float32Array, threshold: number): boolean[]` — cell differs when the mean luminances differ by more than `threshold`.
  - `export function cellRects(flags: boolean[], g: GridSize): { col: number; row: number; cols: number; rows: number }[]` — horizontal runs per row, then vertically merged when `col`/`cols` match.
  - `export function userRect(r: { col: number; row: number; cols: number; rows: number }, cell: number, scale: number, pageHeight: number): Rect` — canvas pixels to user space with y flipped.

- [ ] **Step 1: Write the failing tests** (append to `tests/compare.test.ts`):

```ts
import { changedCells, cellRects, luminanceGrid, userRect, type GridSize } from '../src/lib/compare';

const bitmap = (w: number, h: number, grey: (x: number, y: number) => number): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = grey(x, y), i = (y * w + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  return data;
};

it('finds no changed cells for identical bitmaps', () => {
  const d = bitmap(16, 16, () => 200);
  expect(changedCells(luminanceGrid(d, 16, 16, 8), luminanceGrid(d, 16, 16, 8), 8).some(Boolean)).toBe(false);
});

it('flags every cell when one side is uniformly darker', () => {
  const ga = luminanceGrid(bitmap(16, 16, () => 200), 16, 16, 8);
  const gb = luminanceGrid(bitmap(16, 16, () => 100), 16, 16, 8);
  expect(changedCells(ga, gb, 8).every(Boolean)).toBe(true);
});

it('flags only the cells of the changed corner', () => {
  const ga = luminanceGrid(bitmap(16, 16, () => 200), 16, 16, 8);
  const gb = luminanceGrid(bitmap(16, 16, (x, y) => (x < 8 && y < 8 ? 0 : 200)), 16, 16, 8);
  const flags = changedCells(ga, gb, 8);
  expect(flags.filter(Boolean)).toHaveLength(1);
  expect(cellRects(flags, { cols: 2, rows: 2 })).toEqual([{ col: 0, row: 0, cols: 1, rows: 1 }]);
});

it('merges runs of changed cells into one rectangle', () => {
  // 3×2 grid with the middle row's two rightmost cells changed → one 2×1 rect.
  const g: GridSize = { cols: 3, rows: 2 };
  const flags = [false, true, true, false, true, true];
  expect(cellRects(flags, g)).toEqual([{ col: 1, row: 0, cols: 2, rows: 2 }]);
});

it('maps a cell rectangle to user space with y flipped', () => {
  // cell 8 px at scale 2 = 4 user units; page height 300.
  expect(userRect({ col: 0, row: 0, cols: 1, rows: 1 }, 8, 2, 300)).toEqual({ x: 0, y: 296, w: 4, h: 4 });
});
```

- [ ] **Step 2: Run `npm test -- tests/compare.test.ts` — expect FAIL** (raster functions not exported).

- [ ] **Step 3: Implement the four raster functions** in `src/lib/compare.ts` (pure; no canvas types).

- [ ] **Step 4: Run `npm test -- tests/compare.test.ts` — expect PASS.**

- [ ] **Step 5: Commit**

```bash
git add src/lib/compare.ts tests/compare.test.ts
git commit -m "Compare: luminance grid, changed cells and user-space rectangles"
```

### Task 4: The dialog, ribbon entry and wiring

**Files:**
- Create: `src/components/CompareDialog.tsx`
- Modify: `src/components/Dialogs.tsx` (lazy import, `DialogName`, `dialogFor`)
- Modify: `src/components/Ribbon.tsx` (Review tab)
- Modify: `src/locales/de/ui.ts`
- Modify: `scripts/perf/budget.json` (`lazyOnly`)

**Interfaces:**
- Consumes: `openPdf`, `pageTextRuns`, `renderToCanvas` (`src/lib/pdfjs.ts`); `askText` (`src/lib/ask.ts`); `tr`/language (`src/lib/i18n.ts`); `textChanges`, `luminanceGrid`, `changedCells`, `cellRects`, `userRect` (`src/lib/compare.ts`); the dialog registry (`useDialog`, `DialogName`) and the Review tab group pattern (`Ribbon.tsx`); the file-picking row pattern (`FileRow` in `OrganizeDialogs.tsx`); `notify` on the store for errors.
- Produces: `export default function CompareDialog()` (the registry's lazy default-export contract); dialog name `'compareDocuments'`.

**Dialog behaviour (pinned):**
- Header row: "[this document's name] vs [FileRow: choose PDF…]", a page-offset number input (default 0, min 0), a `Compare` button disabled until a file is chosen; both document page counts shown once known.
- `Compare` runs: `openPdf(bytes, (retry) => askText({ title: 'Password', message: tr(retry ? 'Incorrect password. Try again:' : 'This document is password protected. Enter password:'), password: true, ok: 'Open' }))` — the store's open-flow prompt, reused verbatim; on failure or unreadable bytes `S().notify(tr('The file could not be read.'), 'error')` and the dialog stays open with nothing compared.
- Pairs: `for i in 0 .. max(countLeft, countRight - offset) - 1` — left page `i` (missing when `i >= countLeft`), right page `i + offset` (missing when `i + offset >= countRight`). One-sided pairs contribute a change-list entry "Page N exists only in this document" (English keys `'Page {n} exists only in the open document.'` / `'Page {n} exists only in the chosen file.'`).
- For every two-sided pair: `pageTextRuns` on both pages → `textChanges`; `renderToCanvas` both at `scale = 560 / viewport-at-scale-1 width` → `getImageData` on both → `luminanceGrid(_, w, h, 8)` ×2 → `changedCells(ga, gb, 8)` → `cellRects` → `userRect(r, 8, scale, pageHeight)` per side (each page's own scale and height). Visual regions are recorded per pair.
- Inline progress text while working: `'Comparing page {k} of {n}…'`; the dialog stays responsive enough because the loop awaits each pair (pdf.js work is async).
- Result view: the current pair's two canvases side by side (red translucent boxes for visual regions on both, removed words' boxes outlined in red on the left, added words' boxes highlighted green on the right — draw the word marks as absolutely positioned divs over each canvas using the words' user-space rects through the page's scale); prev/next pair buttons and "Pair k / n"; below, the change list for the whole document grouped by pair, each entry clickable → sets the current pair. Text entries show kind + snippet: the change's words joined by spaces, trimmed to ~40 characters, left and right side separated by "→".
- Legend line under the canvases: `'removed'`, `'added'`, `'area changed'` (English keys, German entries required).
- No compare runs until `Compare` is clicked; closing the dialog frees the second document (`closePdf` from `pdfjs.ts`).

- [ ] **Step 1: Add `src/components/CompareDialog.tsx`** implementing the behaviour above, following the existing dialog conventions (translation via `tr`, `Btn`/`Choice`-style parts from `ribbonParts.tsx` where they fit, 2-space indent, single quotes).
- [ ] **Step 2: Register it**: lazy import + `'compareDocuments'` in the `DialogName` union + a `dialogFor` case in `src/components/Dialogs.tsx`.
- [ ] **Step 3: Ribbon entry**: Review tab, new group "Documents", `<Btn icon={<FileDiff size={L} />} label="Compare documents" title="Compare this document with another file" disabled={noDoc} onClick={() => show('compareDocuments')} />` (`FileDiff` exists in the installed lucide-react; follow how neighbouring groups reach `show` and `noDoc`).
- [ ] **Step 4: German strings** in `src/locales/de/ui.ts` for every new key, e.g. `'Compare documents': 'Dokumente vergleichen'`, `'Documents': 'Dokumente'`, `'Choose a PDF…'`, `'Page offset'`, `'Compare'`, `'Comparing page {k} of {n}…'`, `'Pair {k} of {n}'`, `'removed': 'entfernt'`, `'added': 'hinzugefügt'`, `'area changed': 'Bereich geändert'`, the two one-sided-page messages, `'The file could not be read.'` if not already present. (Wording is your call; keep `{…}` placeholders intact.)
- [ ] **Step 5: Add `"src/lib/compare"` and `"src/components/CompareDialog"` to `lazyOnly`** in `scripts/perf/budget.json`.
- [ ] **Step 6: Verify**: `npm test` green (including `tests/locales.test.ts`, `tests/ribbon.test.ts`, `tests/commandSearch.test.ts`), `npm run typecheck` clean, `npm run build` succeeds.
- [ ] **Step 7: Commit**

```bash
git add src/components/CompareDialog.tsx src/components/Dialogs.tsx src/components/Ribbon.tsx src/locales/de/ui.ts scripts/perf/budget.json
git commit -m "Compare documents: dialog with side-by-side pages and a change list"
```

### Task 5: Roadmap, README and final verification

- [ ] **Step 1: ROADMAP.md** — Next up item 3 becomes ✅ with "(Review › Compare documents: side-by-side pairs with a page offset, word-level text marks, visual-difference regions and a clickable change list)"; §9 row "Compare Documents" becomes ✅ with the same summary; leave the §16 Editor Plus row for later (it flips when Editor-Plus-only extras land).
- [ ] **Step 2: README.md** — add "Compare PDFs" to the "Comfortable" or feature bullets with one sentence.
- [ ] **Step 3: Final verification**: `npm test` (whole suite), `npm run typecheck`, `npm run build`, `npm run perf:bundle` — all green, and the perf summary must not list `compare` in the start-up chunk.
- [ ] **Step 4: Commit**

```bash
git add ROADMAP.md README.md
git commit -m "Roadmap and README: compare documents"
```
