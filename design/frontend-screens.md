# Frontend screens

> Part of the [playground-cc spec](README.md). Related: [frontend](frontend.md), [worker protocol](worker-protocol.md), [errors](errors.md), [memory](memory.md#leak-report), [libc](libc.md#input), [licensing](licensing.md).

The layout of the one page ([frontend](frontend.md#one-page)): top bar, editor, console and input, on desktop and on phones, and where the 1.0 features go.

## Desktop

- **Top bar**: the name, the Run button (during a plain run it keeps its look but does nothing for the first second, so a short run does not flash Stop, then it is Stop until the run ends; disabled during a debug session, [worker protocol](worker-protocol.md#rules)), the run status, and one settings menu with the language (`es`, `en`), the theme (system, light, dark), and the Source code and Licenses links ([licensing](licensing.md#notices-and-source-agpl-sections-6-and-13)).
- **Run status**: ready (before the first run), running, waiting for input, exited with its status, stopped, or stopped by a diagnostic; during a debug session also paused ([debugger](debugger.md#session)).
- **Settings menu**: a button at the right end of the bar opens it over the page; each setting is a group of radio buttons, and a choice applies at once, the language included, without reloading the page. Escape or a click outside closes it.
- **Below the bar, side by side**: the editor on the left and the console on the right, with a divider that resizes them by dragging or, focused, with the arrow keys (5% per press; Home and End go to the ends). The editor starts at 60% of the width on every load and takes from 20% to 80% of it.

## Phones

- Below 768 px wide, the editor and the console become two tabs, **Code** and **Console**, under the top bar, and the run status shows on the Console tab instead of the bar, after its name (`Console · Running`). The left and right arrow keys move between the tabs. The editor keeps its code and history when the width crosses 768 px.
- Run switches to the Console tab. Choosing a diagnostic's range switches to the Code tab at that range.
- When the program waits for input while the Code tab is shown, the Console tab gets a mark; the input field is focused only once the console is visible.

## Editor

- C highlighting, line numbers, bracket matching and automatic indentation. No autocompletion: learners type their code.
- **Invisible characters show**: Unicode bidirectional controls (U+202A to U+202E, U+2066 to U+2069), C1 controls (U+0080 to U+009F), the line and paragraph separators and other invisible format characters are drawn as visible marks, so a shared program cannot read differently from what runs. A mark is the character's code point (`U+202E`), in its own color; a C0 control in the editor shows as in the console, as its C escape.
- **Read-only during a run**, so every range a run reports (diagnostics, stack frames, leak report) points at the code that ran.
- Diagnostic markers ([frontend](frontend.md#diagnostics)) are cleared when the code changes or the next run starts.

## Console

- **Before the first run**: a hint saying how to run (the Run button, Ctrl+Enter).
- **Cleared** when a run starts.
- **Output** in a monospace font, wrapping long lines. There is no terminal emulation: `\n` breaks the line and `\t` advances to the next multiple of 8 columns; every other control character shows as its C escape (`\0`, `\a`, `\b`, `\v`, `\f`, `\r`, and `\x01`-style hex for the rest, `\x7f` for DEL), in its own color so it never passes for text the program printed, so `\r`, `\b` and escape sequences are never hidden effects. Marks are ASCII, which every monospace font draws without falling back to another font, and a run of marks is drawn together, a space on each side of a code point (`U+200B U+200B`). Unicode bidirectional controls, C1 controls and other invisible format characters show as visible marks, as in the editor, in the output and in every diagnostic arg or debugger answer, so no text can reorder what is around it.
- **No final newline**: when a run ends with output whose last byte is not `\n`, an Enter-key icon (an arrow down and to the left, as on the key) in an outlined box, like a key, follows the last character, drawn as an icon so it reads the same in every font, so `printf("x")` and `printf("x\n")` look different. It is not program text: it has its own color, is never selected or copied, and is announced as "no newline at the end of the output". Empty output gets no mark.
- **Input echo**: each line the user sends is echoed in the console when it is sent, in a distinct style, as a terminal echoes typed-ahead input.
- **End of a run**, after the output:
  - exited: a line with the exit status, then the [leak report](memory.md#leak-report) when there are leaks;
  - stopped: a line saying so;
  - diagnostic: its message, its range when it has one and, during the run, its call stack, one frame per line (`in main` and its range), and from 0.8 (1.0) a "View memory" link ([memory view](memory-view.md#opening-and-closing)).
- **Links**: every range in the console (a diagnostic's, each stack frame's, each leaked block's allocation) switches to its file tab (from 0.9) and moves the editor to that place ([errors](errors.md#format)). Until 0.9 (1.0) a range shows as its line and column, without the file name; from 0.9 it always includes the file name (`file, line L, column C` in `en`, `file, línea L, columna C` in `es`).
- **Copying**: the output can be selected as text, and a copy button copies exactly what the program wrote, without echo or end lines.
- **Scrolling** follows new output, unless the user has scrolled up.

## Input field

- A one-line field at the bottom of the console, with an end-of-input button ([libc](libc.md#input)). Enter sends the line.
- Enabled while a run is active, so lines can be typed ahead; disabled otherwise.
- When the program waits for input ([worker protocol](worker-protocol.md#worker-to-ui)), the field is focused (if the console is visible), highlighted together with the run status, and the live region announces it ([frontend](frontend.md#accessibility)).

## 1.0 features

Where the beta features go; each one's own fragment holds its behavior.
- **Debugger** (0.7): a Debug button next to Run; the console becomes the gdb console, with the `(gdb)` prompt in the input field, and the editor highlights the paused line ([debugger](debugger.md#session)).
- **Memory view** (0.8): a Memory button next to Run opens a window over the page with its own stepping, and a diagnostic during a run gets a "View memory" link in the console ([memory view](memory-view.md#opening-and-closing)).
- **Files** (0.9): tabs above the editor for all `.c` and `.h` files, following the [file-name rule](sharing.md#file-names) and [file limit](limits.md#run-limits). Any file (including `main.c`) can be renamed or deleted while at least one file remains; adding is disabled at the file limit; deleting a file with non-whitespace content asks for confirmation inside the UI (no native browser dialogs). Each file keeps its own undo history across tab switches. During a run, debug session or memory view session, editing, adding, renaming and deleting are disabled while switching tabs to read other files stays enabled. Diagnostic markers and the debugger's paused-line highlight show on their matching file, and pausing in another file switches to its tab.
- **Sharing and export** (0.11): a menu in the top bar, which also gets import (planned) ([sharing](sharing.md)).
