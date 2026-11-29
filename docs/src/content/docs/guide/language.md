---
title: The C it accepts
description: The subset of C17 that playground-cc 0.1 runs, and the undefined behavior it detects.
sidebar:
  order: 2
---

playground-cc follows C17 as GCC and Clang read it with `-std=c17`, on x86-64
Linux: a program prints what a native build prints. Release 0.1 runs a small
subset of it. Anything outside the subset stops before the run with a
diagnostic that names it, never with a wrong result.

## The language

- Every lexical element of C17: comments, constants, escapes, trigraphs,
  digraphs and line splicing.
- The types `int` and `void`. A character constant (`'a'`) is an `int`, as in C.
- Functions with parameters and return values, and recursion.
- Local variables and block scope.
- Arithmetic, comparison, logical, assignment and compound assignment operators,
  `++`, `--`, `?:` and the comma operator.
- `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue` and `return`.
- String literals as arguments of a library function, like `printf("hi\n")`.
- `#include` of the headers below, the null directive (`#` alone) and `#error`.
- `main` as `int main(void)` or `int main()`. Reaching the end of `main` returns
  0. The exit status is the value `main` returns, or the one passed to `exit`,
  modulo 256.

Everything else, like other types, arrays, pointers, global variables, bitwise
operators, casts or `#define`, stops with `unsupported.construct`.

## The library

| Header | Contents |
|---|---|
| `<stdio.h>` | `printf` with `%d` and `%s`, `putchar`, `puts`, `EOF` |
| `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE` |

- `printf` takes `%d` and `%s` with no flags, width, precision or length
  modifier. Any other valid conversion, `%%` included, stops with
  `unsupported.conversion`.
- Output is UTF-8 bytes, written as they are. `printf`, `putchar` and `puts`
  return what glibc returns.
- Any other standard header stops with `unsupported.header`, and any other
  standard library function with `unsupported.function`.

## Undefined behavior

Each of these stops the program where it happens, with its diagnostic and the
call stack, even where a native build would seem to work:

- integer division or remainder by zero (`ub.division_by_zero`);
- signed integer overflow, `INT_MIN / -1` included (`ub.signed_overflow`);
- reading a variable that was never given a value (`ub.uninitialized_read`);
- modifying a variable twice, or modifying and reading it, without a sequence
  point between, as in `i = i++` (`ub.unsequenced`);
- using the value of a call to a function that ended without `return`, `main`
  excepted (`ub.missing_return`);
- a `printf` argument that does not match its conversion (`ub.format_mismatch`),
  fewer arguments than conversions (`ub.format_missing_argument`), and a
  malformed conversion like `%y` (`ub.format_invalid`). The text before the
  conversion is written first.

The output written before a diagnostic always stays in the console.
