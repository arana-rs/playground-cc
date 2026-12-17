---
title: Architecture
description: How playground-cc 0.3 is built.
sidebar:
  order: 2
---

The site is static files: there is no backend. A C program runs in the
browser, inside an engine written in TypeScript, in a Web Worker.

## The engine (`engine/`)

- **A pipeline**: lexer, preprocessor, parser, checker, then a bytecode
  interpreter backed by a block-based memory model with per-byte initialization
  and pointer provenance. It never generates JavaScript.
- **Steps**: every piece of work, before the run and during it, costs steps,
  against the step budget. The engine runs in slices of steps and can pause
  between any two, so a run can be stopped at any time.
- **Diagnostics are data**: a code, its arguments, a range (file, line and
  column, in UTF-16 units) and, during the run, the call stack. The engine
  writes no message text; the site translates each code.
- **Library**: `printf`, `putchar`, `puts` and the `<string.h>` functions run
  byte by byte across steps, with the same results and checks as glibc.
- The engine has no DOM or Worker types, and imports nothing from the site.

## The Worker

- One Worker per tab runs the engine in slices of 50,000 steps, and yields
  between slices so a Stop is answered at once.
- The page and the Worker exchange `run`, `stop`, `output` and `ended` messages.
  Each run has an id, so late messages of a stopped run are dropped.
- Output is decoded as UTF-8 as it streams. If the Worker does not answer a Stop
  within 2 seconds, the page terminates it, and starts a new one for the next run.

## The page (`web/`)

- Vite, React, Tailwind CSS with shadcn/ui components, and CodeMirror for the
  editor. Paraglide compiles the message catalogs (`web/messages/en.json` and
  `es.json`) into one function per message.
- Program output is always rendered as text, never as HTML.
- The build checks the bundle's licenses and writes the notices.
