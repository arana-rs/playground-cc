---
title: Building and testing
description: Building and testing playground-cc 0.1.
sidebar:
  order: 1
---

playground-cc is a pnpm workspace with three packages: `engine/` (the C engine),
`web/` (the site) and `docs/` (this site). You need Node 24 or later, the pnpm
version the workspace names (`packageManager` in `package.json`), and Docker for
the end-to-end tests and the oracle.

## Commands

Run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check                  # everything CI runs
pnpm --filter web dev       # the site from the source, on localhost
pnpm --filter web build     # the static site in web/dist/, after the license check
pnpm --filter web e2e       # the build, then the end-to-end tests against it
pnpm --filter docs dev      # this site, at http://localhost:4321/playground-cc/
pnpm --filter docs build    # this site in docs/dist/
```

`pnpm check` runs Biome, the TypeScript check, every test, the build with its
license check, the end-to-end tests and the spec's link check. It must pass
before a change is done.

## Tests

- **Unit tests** (Vitest) for the engine and the site.
- **Oracle tests**: C programs whose expected output and exit status come from
  GCC and Clang. `pnpm --filter engine oracle:generate` rewrites them in a
  container with GCC 14 and Clang 19, building each program at `-O0` and `-O2`
  and with sanitizers; the builds must agree.
- **Engine tests**: programs with their expected output and diagnostic, at least
  one for every diagnostic.
- **Robustness**: random and mutated programs that must always end in an exit or
  a diagnostic. `ROBUSTNESS_RUNS` and `ROBUSTNESS_SEED` change how many and
  which.
- **End-to-end tests** (Playwright, Chromium) against the production build served
  by the Compose file, with its security headers; a CSP violation fails them.

CI runs all of them on every push, and regenerates the oracle results when the
corpus or the compiler image changes.

## Licenses

The build checks the license of every package in the bundle against
`web/license-allowlist.json`, and fails on any other. It writes `LICENSE.txt` and
`THIRD-PARTY-LICENSES.txt` next to the page. playground-cc is licensed under the
AGPL, version 3 or later.
