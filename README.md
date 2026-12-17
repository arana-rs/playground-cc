# playground-cc

Browser-based C playground for learning and teaching C, running completely client-side in a Web Worker with no backend.

## Current status (0.4)

Supports C11 (GCC x86-64 LP64 target) scalars, arrays, pointers, pointer arithmetic, strings, `<string.h>`, bitwise operators, `sizeof`/`_Alignof`, globals, `static`, `const`, object-like `#define`, `printf`, and interactive standard input (`scanf`, `getchar`, `fgets`, `stdin`, `FILE`), with explicit diagnostics for unsupported constructs, format checks, and undefined behavior.

## Commands

Requires Node 24+, the workspace `pnpm` version, and Docker for Playwright end-to-end tests and oracle regeneration.

- `pnpm install --frozen-lockfile`: install workspace dependencies (`engine/` and `web/`).
- `pnpm --filter web dev`: run the dev server on `localhost`.
- `pnpm --filter web build`: build the static site into `web/dist/` and verify bundle licenses.
- `docker compose -f deploy/compose.yaml up -d`: serve `web/dist/` on port `8080`.
- `pnpm check`: run Biome lint, TypeScript checks, `engine` and `web` tests, bundle build + license check, Playwright E2E tests, and spec link verification.

## Documentation and license

- Full specification and roadmap: [design/README.md](design/README.md)
- License: AGPL-3.0-or-later ([LICENSE](LICENSE))
