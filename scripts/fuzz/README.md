# Fuzz test: opening and saving damaged PDFs

Damaged files are everyday input for a PDF editor: cut-off downloads, flipped bits, files edited
by tools that did not update the cross-reference table, and hostile files built to crash readers.
This test damages a few documents on purpose and sends every damaged file through the app. The
app may refuse a file (with a message) or open it read-only. It must not:

- **crash**: the process dies, for example out of memory or a stack overflow (`crash`);
- **hang**: a file takes over a minute (`timeout`);
- **fail to open a file pdf.js can show** (`open`): pdf.js's own viewer shows the pages it can read;
- **fail to save a file it opened for editing** (`save`): the user's edits would be lost;
- **save a file that no longer opens**, opens read-only or has other pages (`reopen`, `page count`);
- **throw an error nobody catches** (`unhandled`; pdf.js's own stray rejections in its worker excepted).

How it works:

- `seeds.ts` makes the documents with the app's own code: comments of each kind, a form,
  bookmarks, an attachment, an image, both kinds of cross-reference data (a table, and a stream
  with object streams), AES-128 and AES-256 encryption, and a signature (an incremental update).
- `mutate.ts` damages them, 1 to 3 times per file, reproducibly from a seed: cut off, flipped bits,
  bytes inserted or deleted (every offset after them is wrong), broken cross-reference tables,
  trailers and `startxref`, absurd numbers and lengths, deleted objects, references pointed at
  other objects (loops in the page tree and outlines, objects of the wrong type), nesting 100,000
  deep, a form XObject that draws itself, streams that expand to 512 MB, huge images.
- `check.ts` drives the real store in Node (pdf.js's legacy build, the editor without its web
  worker): open as File › Open does, read the pages, outline, attachments and form as the viewer
  and panes do, add a comment, build what Save writes, and open that again.
- `run.ts` runs the files in parallel child processes with a 2 GB heap and kills one that hangs.

```sh
node_modules/.bin/vite-node scripts/fuzz/run.ts                          # 150 files per seed, seed 1 (as CI)
node_modules/.bin/vite-node scripts/fuzz/run.ts --seed 42 --cases 500    # other damage, more of it
node_modules/.bin/vite-node scripts/fuzz/run.ts --mutation deep-nesting  # one kind of damage only
node_modules/.bin/vite-node scripts/fuzz/run.ts --replay .fuzz/failures/*.pdf   # check files again
```

The same seed gives the same files on every run and machine (the seed documents are made with
fixed randomness and dates, and signed with the stored test identity `signer.p12`, password
`pw`), named after the seed, case number and damage
(`rich-xref-table-s1-14-delete-bytes+key-value.pdf`). Files that fail are kept in
`.fuzz/failures/`, results in `.fuzz/results.json`. `--replay` also takes any other PDFs, such as
the corpus test's (`.corpus/pdfs/*.pdf`). Options: `--jobs n`, `--timeout ms` (default 60 s);
`FUZZ_SEED`, `FUZZ_CASES` and `FUZZ_TIMEOUT` do the same.

CI runs it as the `fuzz` job with seed 1 on pull requests and pushes to `dev` and `main` that
touch the code it tests: the same files every time, so a failure there is a regression. The
nightly CI run tries fresh damage, a new seed each night and 400 files per seed document, and
reports failures in the **Nightly CI is failing** issue instead of failing (see CONTRIBUTING.md);
**CI → Run workflow** in the Actions tab takes a seed and a number of files. Failing files are
uploaded as the `fuzz-failures` artifact. Fix what they show, and add the smallest file that
shows it to `tests/damagedFiles.test.ts`.

Slow, not hung: a file that times out next to the others is checked once more, two at a time. If
it passes then, it is listed under "Slow under load" and does not fail the run; only a second
timeout counts.

Hangs in pdf.js itself: a file that times out is read again by pdf.js alone, without the app
(`pdfjs-only.ts`). If that hangs too, the hang is pdf.js's (for example an endless loop on an image
whose `/BitsPerComponent` is an absurd number), and the viewer's pdf.js worker would hang the same
way. Such files are listed under "Hangs in pdf.js itself" and do not fail the run: report them to
pdf.js. Only a hang that pdf.js alone does not have counts as the app's.

Slow files left out: a damaged file that is only slow (no hang, no crash) but goes over the
time limit on a loaded CI runner is listed in `SKIP` in `run.ts` and left out of the run. Check
it with `--replay` after changing the code it is slow in.

Known limit: an image that claims to be huge (a 192 × 1,000,000 picture in a 100 KB file)
takes pdf.js about 15 seconds per page to decode. It does not crash, so the test only draws
the first page of each file.
