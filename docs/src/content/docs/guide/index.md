---
title: Using the playground
description: Writing and running a C program in playground-cc 0.1.
sidebar:
  order: 1
---

playground-cc runs C programs in your browser. Nothing is sent to a server: the
program runs in the page, in a background worker, so a long or endless program
never freezes the page.

## Write and run

- Write your program in the editor on the left. It starts with a hello world
  program. It highlights C and matches brackets, and does not complete code for
  you.
- Press **Run**, or **Ctrl+Enter** (**⌘+Enter** on macOS) anywhere on the page.
  While the program runs, the editor is read-only, so every line a diagnostic
  points at is the code that ran.
- After a second, **Run** turns into **Stop**, which ends the program at once.
  A short program ends before that, so the button never flashes.
- The code is not kept when you reload or close the page.

## The console

- The console, on the right, shows exactly what the program wrote. `\n` breaks
  the line and `\t` moves to the next multiple of 8 columns. There is no terminal
  emulation: every other control character shows as its C escape (`\r`, `\b`,
  `\x1b`), and invisible Unicode characters as their code point (`U+202E`), in a
  color of their own, so nothing in the output can hide or reorder text.
- When the output does not end with a newline, an Enter-key mark follows its last
  character, so `printf("x")` and `printf("x\n")` look different.
- A line after the output says how the program ended: its exit status, that it
  was stopped, or a [diagnostic](diagnostics/).
- The copy button copies exactly what the program wrote. Scrolling follows new
  output unless you scroll up.

## Diagnostics

When a program has an error, or does something C leaves undefined, it stops with
a diagnostic: a message, the line and column it points at, and, during the run,
the call stack. Choose a line and column to move the editor there. The editor
also underlines the place until you change the code or run again. The
[diagnostics page](diagnostics/) lists them all.

## Settings

The gear button at the right of the top bar opens the settings: the language
(English or Spanish) and the theme (system, light or dark). They follow your
browser and your system until you choose; a choice is kept on this device. The
menu also links to the source code and the third-party licenses.

## On a phone

Below 768 pixels wide, the editor and the console become two tabs, **Code** and
**Console**. Run switches to the console, which also shows the run status, and
choosing a line in a diagnostic switches back to the code.

## Keyboard

Every action works from the keyboard. In the editor, Tab indents; press Escape
and then Tab to move the focus out. The divider between the editor and the
console moves with the arrow keys when focused, or by dragging.
