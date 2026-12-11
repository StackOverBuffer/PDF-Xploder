# End-to-end tests

Chromium drives the production build of the app the way a user does, and the files it saves are
checked again in Node.js. CI runs them in the `e2e` job (`.github/workflows/ci.yml`) whenever a change
touches the app (`scripts/ci/affected.mjs`).

```sh
npm run e2e                                # builds into .e2e/dist, then runs the tests
E2E_NO_BUILD=1 npm run e2e                 # reuses the last build (after changing only the tests)
E2E_CHROMIUM=/path/to/chromium npm run e2e # a browser other than Playwright's own
```

Playwright's Chromium is installed once with `npx playwright install chromium`.

## What is tested

`workflow.e2e.ts`, on a two-page form made by `fixtures.ts`:

1. **Open** it with Ctrl+O, **comment** (a note typed into its popup, a rectangle dragged on the
   page, both listed in the Comments panel), **fill** in the text field and the check box, and
   **save** with Ctrl+S. The saved file must hold the field values and both comments (read with
   pdf-lib).
2. **Reopen** the saved file in a fresh browser: the fields and comments are back, and the tab has
   no unsaved changes.
3. **Sign** it with Protect → Sign invisibly and the stored test identity `scripts/fuzz/signer.p12`.
   The signed file must pass the app's own signature check (`verifySignatures`) in Node.js, keep the
   form data and comments, and the app must report the signature as intact after reopening it.

`moveObject.e2e.ts`: a page object moved with Edit Objects, and a form field moved with Edit form,
must stay where they are dropped, frame by frame, until the page shows them there (never jump back
to where they came from meanwhile), and the saved file must hold them at their new place.

`formScripts.e2e.ts`: a form with Acrobat-style scripts. Filling it in formats an amount, refuses a
letter in a number field and calculates the total; the saved file holds the plain values; no request
leaves the app; and a field whose script never ends is stopped with a message while the page keeps working.

`renderSave.e2e.ts`: saving must not change how a document looks. Four documents (the app's
sample, a file of drawings and pictures with an embedded font, a turned and a cropped page, a page
of comments and filled fields written by another editor, and the form above; made by
`renderFixtures.ts` and `fixtures.ts`) are each opened, edited and saved twice: once after changing
the title in Document properties (the whole file is rewritten, nothing drawn changes), once after
adding a rectangle comment. Every page of the original and of the saved file is then drawn in
Node.js with pdf.js on `@napi-rs/canvas` (`render.ts`, already installed with pdfjs-dist) and compared
pixel by pixel:

1. the page without comments and fields, and the page with them outside their rectangles, may
   differ in at most 0.05 % of its pixels (in practice none do);
2. inside each comment or field of the original, at most 20 % of what it draws may change: the app
   redraws the comments it can edit, which can move an outline by a pixel, but a comment that
   disappears or changes colour changes all of it.

The comment the test adds is left out. When a page fails, its drawing before and after saving and a
picture of the differences (red: changed, blue: left out) are written to `.e2e/failures/render/`.

Each test starts with a fresh browser context: no restored session, no service worker. The open and
save dialogs of the File System Access API are switched off, so files go through the file input and
downloads. A page error fails the test. When a test fails, a screenshot of the page is written to
`.e2e/failures/` (the `e2e-failures` artifact in CI).

## Writing a test

- Click and type as a user would; use the store (`window.__store`, built in with
  `VITE_EXPOSE_STORE=1`) only to wait for the app (`waitIdle`), not to change the document.
- Check the saved bytes in Node.js too, not only what the app shows.
- Keep the whole run short: it runs on most pull requests.
