# Compare documents — design

*Companion to ROADMAP.md "Next up" item 3. Written unattended at the owner's request
("start working on the comparison feature in a new branch", "work unattended, no risky
actions"): every decision below is the builder's call, marked as such, made to be correctable
in review. Nothing was installed, nothing was pushed; all work sits on branch
`compare-documents`.*

## Intent and why

Two versions of the same document (a contract before/after redlines, a scan before/after
signing, yesterday's invoice vs today's) need their differences found without reading both
side by side by eye. Every commercial competitor ships this (Acrobat, Foxit, Nitro,
Stirling-PDF, PDF24); PDF-Xploder's roadmap has promised it since the research round. It
must stay true to the app's core promise: both documents stay on the device, nothing is
uploaded, and the start page does not get slower.

## Goals

- Compare the open document against a second document the user picks from disk.
- Show the compared page pair **side by side**, with word-level text differences marked on
  the page (missing words struck out in red on the left, added words highlighted in green
  on the right).
- Mark **visual differences** that the text layer cannot explain (image swaps, vector
  changes, moved graphics) as translucent red regions on both sides.
- A **change list** grouped by page pair: text changes with a context snippet, visual-only
  regions as "area changed"; clicking an entry shows that page pair.
- Works page-by-page with a user-adjustable page offset (for scans where a cover page was
  added), and says so plainly when page counts differ or a page pair has no text.

## Non-goals (v1)

- No content-based page matching (Acrobat-style "page 7 moved to page 12"): alignment is
  page index + offset only.
- No move/copy detection: a moved paragraph shows as delete + insert.
- No comparison of annotations, form values or bookmarks — page content only.
- No exported comparison report PDF (v2 candidate, next to the comment summary).
- No comparing against another open tab (v1 picks a file; tab bytes are reachable via
  `sessionTabs()` if wanted later).

## Anti-goals

- Any network access, any new dependency, any slowdown of the start page (the perf budget's
  `lazyOnly` list must gain `src/lib/compare` and `src/components/CompareDialog`, and CI
  enforces it).

## Constraints (from the project)

- `AGENTS.md`: no package installs, ever, without the human. The word diff is therefore an
  in-repo LCS (~60 lines), not a diff library.
- Every user-visible string needs a German entry in `src/locales/de/ui.ts`
  (`tests/locales.test.ts` enforces it); UI follows the ribbon/dialog conventions.
- DOM-free logic lives in `src/lib/` as `bytes/inputs → results` (the codebase's stated
  architecture); the dialog holds state locally, not in the store.
- Tests are vitest, DOM-free where possible; `tests/ocrEngine.test.ts` shows pdf.js can run
  in vitest, but rendering needs a canvas, so raster glue stays thin and everything
  decision-bearing is tested pure.

## Approaches considered

1. **Reuse the split view for two documents** — rejected: `src/store/panes.ts` keeps both
   panes on the *same* document (the store is the active document; the second pane only
   stores zoom/page). Making panes per-document means restructuring the viewer and store —
   far out of proportion for v1.
2. **A full compare workspace mode replacing the viewer** — rejected for v1: touches
   `Viewer`/store routing for the same information density a dialog can carry; revisit if
   the dialog proves cramped.
3. **A large dialog with side-by-side canvases and the change list** — **picked**: matches
   existing patterns (`PrintDialog` already renders live previews inside a dialog;
   `OrganizeDialogs` collect a second file as bytes), keeps the store untouched, loads
   lazily, and the diff core stays a pure, testable lib.

## The design (how it works)

**Sources.** The dialog's file row reads the second document as bytes (the
`InsertFileDialog` pattern). `openPdf(bytes, ask)` from `src/lib/pdfjs.ts` loads it
password prompts reuse the existing `ask()` helper; an unreadable file notifies, not
crashes. The left document is the active one, read through the same `pageTextRuns` /
`renderToCanvas` helpers the app already uses.

**Text diff** (`src/lib/compare.ts`, pure). `wordsOf(runs)` splits each `TextRun.str` on
whitespace into words; a multi-word run's width is divided across its words proportionally
to character counts (approximate boxes are fine for marking). `diffWords(a, b)` runs an LCS
over words (case-sensitive; whitespace-insensitive) and yields
`{ type: 'equal' | 'insert' | 'delete', words }` ops. `textChanges(leftRuns, rightRuns)`
merges consecutive non-equal ops into `TextChange { kind: 'insert' | 'delete' | 'replace',
left, right, context }`, where `context` is up to ~60 characters of neighbouring equal text.
A page with more than 3000 words on either side falls back to a single whole-page `replace`
change (guards the LCS table size; a pathological page is reported as "page differs", not
hung).

**Raster diff** (same lib, pure over pixel arrays). Both pages of a pair render at a common
fixed box (~560 px wide each) into canvases; `luminanceGrid` reduces each bitmap to mean
luminance per ~8 px cell; `changedCells` flags cells whose luminance differs beyond a
threshold; `cellRects` merges flagged cells into rectangles (horizontal runs per row, then
vertical merge of equal runs); `userRect` maps a cell rectangle back to user space (y
flipped). The dialog draws those rectangles translucent red over both pages. Pages of
different sizes are each rendered to the box and compared independently of aspect ratio —
letterboxing shows as a change and the overlay says what it can.

**UI** (`src/components/CompareDialog.tsx`, lazy like every dialog). Opens from
**Review › Compare documents** (the Review tab already hosts the comment workflow; my call —
PDF-XChange keeps Compare in its Document tab, but Xploder's Review tab is where
document-inspection features live). Dialog layout:

```
┌ Compare documents ─────────────────────────────────────────────┐
│ [this document] vs [choose PDF…]   page offset [0]  [Compare]  │
├──────────────────────────────┬─────────────────────────────────┤
│  left canvas      │ right canvas (side by side, fitted)        │
│  red = removed    │ green = added, red boxes = visual changes  │
├──────────────────────────────┴─────────────────────────────────┤
│ Pair 3 / 12          ‹ ›  (also: click a change below)         │
│ Changes on this pair:                                          │
│  • "net 30 days" → "net 45 days"        (replace, §2)          │
│  • area changed, top right              (visual)               │
└────────────────────────────────────────────────────────────────┘
```

A progress bar runs while pairs are compared (the store's `reportProgress` pattern is not
available inside a dialog — the dialog shows its own inline progress; my call). The change
list covers the whole document, grouped by pair; the header shows pair navigation and the
legend. Comparing runs on demand (the Compare button), not on file pick, so a wrong pick
costs nothing.

**What a builder can decide freely:** exact visual styling within the app's conventions,
internal dialog state shape, exact threshold defaults (start: luminance diff > 8/255 per
cell, cell 8 px at the fixed box), exact context-snippet length.

**Verification:** `npm test` (new `tests/compare.test.ts` for the pure core), `npm run
typecheck`, `npm run build`, and the perf job's bundle check (`npm run perf:bundle`) after
adding the two `lazyOnly` entries. UI gets exercised through the sample document (open it,
compare against a modified copy) in a manual pass recorded in the final report.
