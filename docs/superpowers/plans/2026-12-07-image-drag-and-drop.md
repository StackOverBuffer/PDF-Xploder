# Image drag and drop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Drop images (and PDFs) into the editor: no document → new document, between pages → new pages, onto a page → placed at the drop point.

**Architecture:** Pure helpers decide what was dragged (`lib/dropFiles.ts`) and where it lands in the viewer (`lib/dropTarget.ts`). One command module (`store/dropCommands.ts`) turns a target plus files into a document change, reusing `normaliseImage`, `insertDocument`, `commitInserted`, the annotation store and `applyContentEdits`. Components (welcome screen, viewer, thumbnails, tab bar) only compute the target and show feedback.

**Tech Stack:** React 18, zustand, pdf-lib (@cantoo), pdf.js, vitest (node).

**Spec:** Concept doc "Drag and drop images into PDF-Xploder: concept" (claude.ai artifact, approved by Jo 2026-12-07 with steps 1 and 2 and the recommended defaults).

## Global Constraints

- No new dependencies (AGENTS.md).
- New document page size: A4 (595.28 × 841.89 pt), Letter (612 × 792 pt) when the browser locale is en-US; turned to match the image; margin 0.
- Inserted pages: size of the page before the insertion point (first page when inserting at 0), turned to match the image, margin 0.
- Several files: natural name order (`Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`).
- Placed image: centred on the drop point, at most 60% of page width/height, at most natural size × 0.75; cascade offset 16 pt per extra image; clamped inside the page.
- Comment by default, page content when the Edit Content tool is active (same rule as Ctrl+V).
- One undo step per drop; notice offers Undo.
- Re-encoded images: long side ≤ 8000 px. SVG drawn at 2× (1000 px wide when it has no size).
- Every new user-facing string gets a German entry in `src/locales/de/ui.ts`.

## Review Focus

- A drop while a command runs: the busy shield swallows it (existing), nothing half-applied.
- A file that cannot be decoded (HEIC in Chrome) among good ones: good ones go in, one notice names the skipped files.
- Restricted document: no change; cursor shows no-drop and the label gives the reason.
- Rotated pages: the image lands under the pointer, upright on screen.
- Internal page drags (thumbnails, tab bar) keep working unchanged.

---

### Task 1: File sorting and drag inspection — `src/lib/dropFiles.ts`

Produces: `isImageFile(f: {name; type}): boolean`, `sortByName<T extends {name: string}>(files: T[]): T[]`, `classifyFiles<T>(files: T[]): { images: T[]; pdfs: T[]; texts: T[]; other: T[] }`, `dragSummary(dt: Pick<DataTransfer, 'items' | 'types'>): { files: boolean; images: number; pdfs: number; texts: number; other: number; known: boolean }`, `defaultPaperSize(locale?: string): [number, number]`.
Tests `tests/dropFiles.test.ts`: `scan-2` sorts before `scan-10`; `photo.HEIC` with empty type is an image; `dragSummary` with items lacking types sets `known: false`; en-US → Letter, de-DE → A4.

### Task 2: Viewer hit testing and placement — `src/lib/dropTarget.ts`

Produces: `viewerDropTarget(L: Layout, x: number, y: number, pageCount: number): { kind: 'page'; page: number; vx: number; vy: number } | { kind: 'gap'; at: number }` (x relative to the centre line, y from the top of `.pages`; gap zone = the GAP plus 6 px into each page, and the PAD above the first / below the last row; beside a page → nearest page in that row, point clamped) and `placedRects(page: {width; height}, sizes: {width; height}[], point: {x; y}): VRect[]`.
Tests `tests/dropTarget.test.ts`: point in a page → page and view coords; point 2 px above row 2's top → gap at 2; facing row → right page; beside page → nearest; cascade offsets 16 pt and clamps.

### Task 3: Drop commands — `src/store/dropCommands.ts`, `src/lib/organize.ts`, worker list

Produces: `documentFromParts(parts: ({ image: PageImage } | { pdf: Uint8Array })[], o: ImagePageOptions)` in organize (worker), `newDocumentFromFiles(files: File[])`, `insertFilesAsPages(files: File[], at: number)`, `placeImagesOnPage(files: File[], page: number, point: Pt)`, `newFromImages()` (picker), `dropTargetFor` types. Store tests `tests/dropCommands.test.ts` with `normaliseImage` mocked: new doc of 2 images has 2 A4 pages and is dirty; insert at 1 adds pages sized like page 0 and one undo step restores; placing 3 images adds 3 comments with one undo step; restricted doc refuses; failing image is skipped and named.

### Task 4: Components and feedback

Welcome, Viewer (target, page outline, gap line, label), Thumbnails (Files over items and empty space), TabBar ("+" and empty space), Ribbon New › From Images…, welcome button and corrected hint text, CSS, German strings.

### Task 5: normaliseImage limits and PWA share target

8000 px cap and SVG scale in `normaliseImage`; `share_target` in the manifest, POST handler in `pwa/sw.js`, pickup in `lib/pwa.ts` → `newDocumentFromFiles`.

### Task 6: Verify

`npm run typecheck`, `npm test -- <files>` on the new and touched test files, then a Playwright check against `npm run dev` with synthetic drops on each target.
