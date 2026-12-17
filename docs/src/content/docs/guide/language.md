---
title: The C it accepts
description: The subset of C11 that playground-cc 0.3 runs, and the undefined behavior it detects.
sidebar:
  order: 2
---

playground-cc follows C11 as GCC reads it with `-std=c11`, on x86-64
Linux: a program prints what a native build prints. Release 0.3 runs scalars,
arrays, pointers and strings. Anything outside the subset stops before the run
with a diagnostic that names it, never with a wrong result.

## The language

- Every lexical element of C11: comments, constants, escapes, trigraphs,
  digraphs and line splicing.
- All LP64 scalar types: `void`, `_Bool`, `char` (signed, 1 byte),
  `signed char`, `unsigned char`, `short` and `unsigned short` (2 bytes),
  `int` and `unsigned int` (4 bytes), `long` and `unsigned long` (8 bytes),
  `long long` and `unsigned long long` (8 bytes), `float` (IEEE 754 single,
  4 bytes) and `double` (IEEE 754 double, 8 bytes), with C11 integer promotions,
  usual arithmetic conversions, explicit casts, `sizeof` and `_Alignof`. A
  character constant (`'a'`) is an `int`, as in C.
- Functions with parameters and return values, and recursion.
- Local variables with block scope, global variables (with tentative
  definitions and zero-initialization), `static` variables and functions (at
  block and file scope, except `main`), `const` variables, and `_Static_assert`.
- Pointers (`&`, `*`, `void *`, `NULL`), pointer arithmetic (`+`, `-`, `p - q`,
  `++`, `--`, `+=`, `-=`), pointer comparisons and casts between pointers and
  integers (other than non-zero integer-to-pointer casts).
- Single- and multidimensional arrays, subscripting (`[]`), brace-elision
  initializers, character arrays initialized from string literals, and
  array-to-pointer decay.
- Arithmetic, bitwise (`&`, `|`, `^`, `~`, `<<`, `>>`), comparison, logical,
  assignment and compound assignment operators (`&=`, `|=`, `^=`, `<<=`, `>>=`
  included), `++`, `--`, `?:` and the comma operator.
- `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue` and `return`.
- String literals as read-only `char` arrays anywhere a pointer or `char` array
  initializer is used.
- `#include` of the headers below, object-like `#define` (with `##` token
  pasting), the null directive (`#` alone) and `#error`.
- `main` as `int main(void)`, `int main()` or `int main(int argc, char *argv[])`
  (with `argc` = 1, writable `argv[0]` = `"main"` and `argv[1]` = `NULL`).
  Reaching the end of `main` returns 0. The exit status is the value `main`
  returns, or the one passed to `exit`, modulo 256.

Everything else, like structs, unions, enums, user `typedef`, dynamic heap
allocation, standard input, `long double`, macros with parameters, `#undef` or
`#if`, stops with `unsupported.construct`.

## The library

| Header | Contents |
|---|---|
| `<stdio.h>` | `printf` (all C11 conversions except `%n`, `%lc`, `%ls` and `L`), `putchar`, `puts`, `EOF`, `NULL`, `size_t` |
| `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE`, `NULL`, `size_t`, `wchar_t` |
| `<stdbool.h>` | `bool`, `true`, `false`, `__bool_true_false_are_defined` |
| `<limits.h>` | Integer limit macros (`CHAR_BIT`, `INT_MIN`, `INT_MAX`, `LLONG_MAX`…) |
| `<stdint.h>` | Fixed-width, minimum-width, fastest, pointer-sized and maximum-width integer types (`int8_t`…`uint64_t`, `intptr_t`, `intmax_t`…) and their limit macros |
| `<stddef.h>` | `size_t`, `ptrdiff_t`, `wchar_t`, `NULL` |
| `<float.h>` | `FLT_*` and `DBL_*` macros, `FLT_RADIX`, `FLT_ROUNDS`, `FLT_EVAL_METHOD`, `DECIMAL_DIG` |
| `<string.h>` | `strlen`, `strcpy`, `strncpy`, `strcat`, `strncat`, `strcmp`, `strncmp`, `strchr`, `strrchr`, `strstr`, `memcpy`, `memmove`, `memset`, `memcmp`, `size_t`, `NULL` |

- `printf` supports `d`, `i`, `u`, `o`, `x`, `X`, `c`, `s`, `p`, `f`, `F`, `e`,
  `E`, `g`, `G`, `a`, `A` and `%%`, with the flags `-`, `+`, space, `#` and `0`,
  width and precision (`*` included), and the length modifiers `hh`, `h`, `l`,
  `ll`, `j`, `z` and `t`, producing the same bytes as glibc (exact half-to-even
  rounding for floats, lowercase `0x` or `(nil)` for `%p`). Excluded valid C11
  conversions (`%n`, `%lc`, `%ls` and `L`) stop with `unsupported.conversion`.
- Output is UTF-8 bytes, written as they are. `printf`, `putchar` and `puts`
  return what glibc returns.
- Any other standard header stops with `unsupported.header`, and any other
  standard library function with `unsupported.function`.

## Undefined behavior

Each of these stops the program where it happens, with its diagnostic and the
call stack, even where a native build would seem to work:

- integer division or remainder by zero (`ub.division_by_zero`);
- signed integer overflow, `INT_MIN / -1` included (`ub.signed_overflow`);
- shifting by a negative count or by the type's bit width or more, or shifting
  a negative signed value left or overflowing a signed left shift
  (`ub.invalid_shift`);
- converting a floating-point value that is NaN, infinity or out of range to an
  integer type other than `_Bool` (`ub.float_conversion`);
- reading bytes that were never given a value (`ub.uninitialized_read`),
  except when copying through `unsigned char`, `memcpy` or `memmove`;
- modifying an object twice, or modifying and reading it, without a sequence
  point between, as in `i = i++` or `a[0] = a[0]++` (`ub.unsequenced`);
- accessing or stepping a pointer outside its object (`ub.out_of_bounds`,
  allowing one-past-the-end without dereferencing);
- dereferencing `NULL` or doing pointer arithmetic on it other than adding 0
  (`ub.null_dereference`);
- using an invalid pointer whose bytes were overwritten or mixed
  (`ub.invalid_pointer`);
- using a pointer to a local variable after its scope ended
  (`ub.dangling_pointer`);
- writing into a string literal (`ub.string_literal_write`) or a `const` object
  (`ub.const_write`);
- overlapping source and destination in `memcpy`, `strcpy`, `strncpy`, `strcat`
  or `strncat` (`ub.overlapping_copy`);
- using the value of a call to a function that ended without `return`, `main`
  excepted (`ub.missing_return`);
- a `printf` argument that does not match its conversion (`ub.format_mismatch`),
  fewer arguments than conversions (`ub.format_missing_argument`), and a
  malformed conversion like `%y` (`ub.format_invalid`). The text before the
  conversion is written first.

The output written before a diagnostic always stays in the console.
