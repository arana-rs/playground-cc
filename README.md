# playground-cc

Browser-based C playground for learning and teaching C, running completely client-side in a Web Worker with no backend.

## Current status (0.9 — Multiple files)

Supports C11 (GCC x86-64 LP64 target) multi-file `.c`/`.h` programs with local `#include "file.h"`, `extern` and file-scope `static` linkage, function-like macros (`#`, `##`, variadic macros), `#undef`, conditional compilation (`#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`), scalars, arrays, pointers, pointer arithmetic, strings, `struct`, `union`, `enum`, `typedef`, designated initializers, `sizeof`/`_Alignof`/`offsetof`, `<string.h>`, bitwise operators, globals, `static`, `const`, `printf`, interactive standard input (`scanf`, `getchar`, `fgets`, `stdin`, `FILE`), heap allocation (`malloc`, `calloc`, `realloc`, `free`), automatic local persistence in browser `localStorage`, an interactive gdb-style debugger (0.7), a step-by-step memory view (0.8), explicit diagnostics for unsupported constructs, format checks, undefined behavior (including use-after-free, double free, and invalid free), and leak reporting on normal exit.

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
