---
title: Run limits
description: The limits of a run in playground-cc 0.3.
sidebar:
  order: 3
---

Every run has limits, so no program can freeze the page or use up its memory.
They are counted in steps, bytes or levels, never in time, so a program stops at
the same point on every computer. Going past one stops the program with its
diagnostic.

| Limit | Value | Diagnostic |
|---|---|---|
| Steps: operations of the program, and of reading and checking it before the run | 50,000,000 | `limit.steps` |
| Output | 1 MiB | `limit.output` |
| Stack | 8 MiB | `limit.stack` |
| Static data: globals, `static` variables and string literals | 16 MiB | `limit.static_data` |
| Source size | 256 KiB | `limit.source` |
| Nesting of expressions, statements and declarators | 256 levels | `limit.nesting` |

- A step is one operation: one operator, one jump, one call or one return. A
  library function and a local array initializer take one step per byte they
  process.
- An endless loop ends at the step limit, in a few seconds, if you do not stop
  it first.
- Two values only shorten what is shown: a diagnostic shows up to 100 stack
  frames (and says how many more there are), and a name or text in a diagnostic
  is cut at 200 characters.
- These values may change in later releases.
