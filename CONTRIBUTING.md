# Contributing

## Branches

| Branch | What it is | Deployed to |
| --- | --- | --- |
| `dev` | Where all day-to-day work lands. Every feature and fix branch starts from `dev` and its pull request targets `dev`. | <https://stackoverbuffer.github.io/PDF-Xploder/dev/> |
| `main` | Tested releases only. It changes only through a release pull request from `dev`. | <https://stackoverbuffer.github.io/PDF-Xploder/> |

### Day-to-day work

```bash
git fetch origin
git switch -c my-change origin/dev
# … commit …
git push -u origin my-change
```

Run `npm run check` before pushing: the type check, the unit tests and the bundle budget, the CI
checks that fail most often, in about a minute.

Open the pull request with **base: `dev`**. CI (`.github/workflows/ci.yml`) runs once per change: on
every pull request (a new push cancels the run for the older one) and on every push to `dev` and
`main`. A branch without a pull request is not checked; start CI on it by hand from the Actions tab
(**CI → Run workflow**) if needed. A pull request into `dev` gets the same checks as one into `main`.
Once it is merged, the dev site is redeployed within a few minutes.

The slow jobs (`corpus`, `pdfa`, `perf-large`, `e2e`, `fuzz`) run only when the change touches the code they
test (`scripts/ci/affected.mjs` follows their test scripts' imports; dependency and build changes count
for all of them); the job summary of the `changes` job says why each one runs or is skipped. Every
night the whole suite runs on `dev`, with fresh fuzz damage. The nightly run never fails, so it sends no
email: failures are collected in one issue, **Nightly CI is failing**, which is updated while it keeps
failing and closed when a night passes again.

### Releasing

1. Try the dev site (<https://stackoverbuffer.github.io/PDF-Xploder/dev/>): the changes since the last
   release, and the sample (**Try a sample** on the start page) in English and German.
2. Open a pull request from `dev` into `main`, titled for the release, listing what changes for users.
3. When CI is green, merge it with a **merge commit** (not squash), so `main` and `dev` keep the same
   history and the next release pull request shows only what is new.

A fix that cannot wait for the next release still goes into `dev` first; then release `dev` as above.

## How the two sites are deployed

`.github/workflows/pages.yml` runs on every push to `main` or `dev` (and on demand from the Actions tab).
GitHub Pages serves one artifact per site, so each run builds **both** branches: `main` at the site's
root, `dev` under `dev/`. It runs the type check and unit tests of the branch that was pushed first.

The dev build is made with `APP_CHANNEL=dev` (see the `pwa` plugin in `vite.config.ts`):

- its service worker keeps its own offline cache (`pdf-xploder-dev-…`), and the released app's service
  worker leaves everything under `dev/` alone, so neither replaces nor deletes the other's files;
- it shows a yellow **DEV** badge next to the name in the title bar;
- installed as an app it is called **PDF-Xploder Dev**, a separate app from the released one;
- it carries `<meta name="robots" content="noindex">`, so search engines list only the released site.

Both sites share one origin (`stackoverbuffer.github.io`), so they share browser storage: settings,
the restored session and the like. A change on `dev` that changes how something is
stored can affect the released app in the same browser; use a separate browser profile when testing
such a change.

To reproduce the dev build locally:

```bash
BASE_PATH=/PDF-Xploder/dev/ APP_CHANNEL=dev npm run build
```

## Repository settings (for the owner)

- **Environments**: deploys from `main` go through the `github-pages` environment (which allows only `main`),
  deploys from `dev` through `github-pages-dev`, which the first dev deploy creates. To make sure nothing
  else deploys through it, add a deployment branch rule for `dev` under **Settings → Environments →
  github-pages-dev**. Each deploy, from either branch, replaces the whole site (both builds).
- **Settings → Rules → Rulesets**: the `main` ruleset (no deletion, no force push, required checks) should
  cover `dev` as well.
- Optional: **Settings → General → Default branch** set to `dev`, so new pull requests target `dev`
  without changing the base by hand. The rulesets must then name `main` and `dev` explicitly instead of
  "Default branch".
