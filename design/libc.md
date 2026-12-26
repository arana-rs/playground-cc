# Standard library

> Part of the [playground-cc spec](README.md). Related: [language](language.md), [memory](memory.md), [errors](errors.md), [engine](engine.md), [roadmap](roadmap.md).

The subset of the C11 standard library the engine provides, and how it behaves. Library functions read and write memory through the same checks as the program ([memory](memory.md#detected-errors)), so `strcpy` into a short array stops with `ub.out_of_bounds`, and `strlen` of an unterminated array too. Unmarked phases are MVP ([roadmap](roadmap.md)).

## Headers and functions

| Phase | Header | Contents |
|---|---|---|
| 0.1 | `<stdio.h>` | `printf` (`%d` and `%s`, [printf](#printf)), `putchar`, `puts`, `EOF` |
| 0.1 | `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE` |
| 0.2 | `<stdio.h>` | Every `printf` conversion ([printf](#printf)) |
| 0.2 | `<stdbool.h>`, `<limits.h>`, `<stdint.h>`, `<stddef.h>`, `<float.h>` | Their types and object macros (`bool`, `INT_MAX`, `int32_t`, `size_t`, `DBL_EPSILON`…); `NULL` from 0.3, `offsetof` from 0.5, `INT*_C` from 0.9; `DECIMAL_DIG` is 21 as in GCC; no `LDBL_*` or `max_align_t` |
| 0.3 | `<stdio.h>`, `<stdlib.h>`, `<stddef.h>` | `NULL` and `size_t` (`<stdlib.h>` also `wchar_t`) |
| 0.3 | `<string.h>` | `strlen`, `strcpy`, `strncpy`, `strcat`, `strncat`, `strcmp`, `strncmp`, `strchr`, `strrchr`, `strstr`, `memcpy`, `memmove`, `memset`, `memcmp`, `size_t`, `NULL` |
| 0.4 | `<stdio.h>` | `scanf`, `getchar`, `fgets` with `stdin` ([input](#input)) |
| 0.5 | `<stdlib.h>` | `malloc`, `calloc`, `realloc`, `free` ([heap](#heap)) |
| 0.10 (1.0) | `<math.h>` | `sqrt`, `cbrt`, `pow`, `exp`, `exp2`, `log`, `log2`, `log10`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `sinh`, `cosh`, `tanh`, `floor`, `ceil`, `round`, `trunc`, `fabs`, `fmod`, `hypot`, `fmin`, `fmax`, their `float` versions (`sqrtf`…), `isnan`, `isinf`, `NAN`, `INFINITY`, `HUGE_VAL`, `HUGE_VALF` ([math](#math)) |
| 0.10 (1.0) | `<stdlib.h>` | `qsort`, `bsearch`, `atoi`, `atol`, `atof`, `strtol`, `strtoul`, `strtod`, `abs`, `labs`, `llabs`, `rand`, `srand`, `RAND_MAX` |
| 0.10 (1.0) | `<ctype.h>` | `isalpha`, `isdigit`, `isalnum`, `isspace`, `isupper`, `islower`, `ispunct`, `isxdigit`, `iscntrl`, `isprint`, `isgraph`, `toupper`, `tolower` ([ctype](#ctype)) |
| 0.10 (1.0) | `<time.h>` | `time`, `clock`, `difftime`, `CLOCKS_PER_SEC`, `time_t`, `clock_t`, `size_t`, `NULL` ([determinism](#determinism)) |
| 0.10 (1.0) | `<assert.h>` | `assert`, honoring `NDEBUG` ([assert](#assert)) |

- **Outside the subset**, before the run: a C11 standard header the subset does not have yet, or any other system header (`<unistd.h>`, `<pthread.h>`), stops with `unsupported.header`; a call to a C11 standard library function outside the subset stops with `unsupported.function` ([errors](errors.md)), whether or not its header was included: the engine knows every C11 library name, so this comes before the undeclared-function error. A function the program defines is its own, whatever its name. One it only declares is the library's: a subset function declared with its type works without its header, and any other C11 library function stops with `unsupported.function` at its first call. Subset macros (`assert`, `isnan`, `isinf` from 0.10) have no library linkage, so using one without its header reports `name.undeclared`, as GCC does.
- **Files** (planned): `fopen` and the other file functions over an in-browser file system. Until then `stdout` is the only output stream and `stdin` the only input stream, read by `scanf`, `getchar` and `fgets`.

## printf

- **Conversions in 0.1**: only `%d` and `%s`, with no flags, width, precision or length modifier. Any other valid C11 conversion, `%%` included, and any of those on `%d` or `%s`, stops with `unsupported.conversion`.
- **Conversions**: from 0.2, every C11 conversion except `%n`, `%lc`, `%ls`, and the `L` modifier (no `long double`), with `%p` from 0.3: `d`, `i`, `u`, `o`, `x`, `X`, `c`, `s`, `p` (0.3), `f`, `F`, `e`, `E`, `g`, `G`, `a`, `A` and `%%`, with the flags `-`, `+`, space, `#` and `0`, width and precision (`*` included), and the length modifiers `hh`, `h`, `l`, `ll`, `j`, `z` and `t`.
- **Same bytes as glibc**: floating-point conversions print the exact decimal value of the binary number, rounded half to even, as glibc does. JavaScript's `toFixed` and `toPrecision` round ties up, so they are not used. `%a` prints the normalized form (`0x1.8p+1`). Infinity and NaN print as `inf` and `nan` (with a sign when negative, `-nan` included), uppercase for `F`, `E`, `G` and `A`. `%p` prints `0x` and lowercase hex, and `(nil)` for a null pointer.
- **Width and precision** are checked against the output limit before the conversion is built: a conversion that would take the output past it writes only the bytes that fit and stops with `limit.output`, so `printf("%999999999d", 1)` never builds its text ([engine](engine.md#execution-model)).
- **Format checks** (from 0.1, during the run, when the call executes): an argument whose type does not match its conversion (`printf("%d", "hi")`) stops with `ub.format_mismatch`; fewer arguments than conversions with `ub.format_missing_argument`; a malformed conversion (`%y`) with `ub.format_invalid`. A valid C11 conversion outside the subset (`%n`, `%lc`, `%ls`, `%Lf`, and `%p` in 0.2) is not undefined behavior: it stops with `unsupported.conversion`. Extra arguments are evaluated and ignored, as C11 allows.
  - **Type matching**: after C11 default argument promotions (`_Bool`, `char`, `signed char`, `unsigned char`, `short` and `unsigned short` to `int`; `float` to `double`), the argument must match the conversion's category and integer rank (as GCC `-Wformat` checks), accepting either signed or unsigned of the same rank: `int` or `unsigned int` for `d`, `i`, `u`, `o`, `x`, `X` (without length modifier or with `hh`, `h`), `c`, and `*` width/precision; `long` or `unsigned long` for `l`, `j`, `z`, `t`; `long long` or `unsigned long long` for `ll`; `double` for `f`, `F`, `e`, `E`, `g`, `G`, `a`, `A`; `char *`, `signed char *` or `unsigned char *` (with or without `const` on the target) for `s`; and `void *`, `char *`, `signed char *` or `unsigned char *` (with or without `const` on the target) for `p` (from 0.3). Any rank or category mismatch stops with `ub.format_mismatch`.
  - **Malformed** is what C11 leaves undefined (7.21.6.1): an unknown conversion character, `%` at the end of the format, `%%` with anything between its two `%`, and `#`, `0`, a precision or a length modifier on a conversion that does not take it (`%#d`, `%0s`, `%.3c`, `%hs`, `%Ld`), or `%n` with flags, width or precision.
  - **Order**: `printf` writes its format from left to right and checks each conversion when it reaches it, so the text before a stopping conversion is written. A conversion is checked for being malformed, then for being outside the subset, then for its argument.
  - **Args and ranges**: `conversion` is the conversion as written, from `%` to its conversion character (`%y`, `%Lf`), or to the end of the format. A malformed or unsupported conversion is marked at the format, a missing argument at the call, and a mismatched argument at that argument; its `type` is the argument's type as C11 gives it (`int`, and `char *` for a string literal).

## Output

- **One byte is one write**: `printf`, `putchar` and `puts` write their output byte by byte, and each byte counts toward the output limit, so a run stopped by `limit.output` has written exactly the limit ([engine](engine.md#execution-model)). A null byte in a string ends it, as in C (`printf("a\0b")` writes `a`).
- **Steps**: `printf` charges one step per byte of its format it reads and per byte a conversion writes, `puts` one per byte of its string and one for the newline, and `putchar` one for its byte, on top of the call's step.
- **Return values** are glibc's: `printf` returns the bytes it wrote, `putchar` the byte it wrote (its argument converted to `unsigned char`), and `puts` the length of its string plus one.

## Input

- **`stdin` is interactive** (0.4): the program pauses when a read needs input that has not arrived ([engine](engine.md#execution-model)). Each line the user sends arrives as its UTF-8 bytes plus `\n`.
- **End of input**: the console has an "end of input" action (also Ctrl+D); once the input already sent has been read, reads return `EOF`, so `while ((c = getchar()) != EOF)` programs end.
- **`fgets`** works only with `stdin` until files arrive: it reads up to a newline (kept) or `n - 1` bytes and adds the terminating null; it returns `NULL` at end of input when nothing was read. A `FILE *` other than `stdin` cannot exist yet.
- **`getchar`** returns each byte as an `unsigned char` value (0 to 255) converted to `int`, or `EOF`.
- **`scanf`**: every C11 conversion except `%n`, `%p` and the `L` modifier (`d`, `i`, `u`, `o`, `x`, `X`, `c`, `s`, `[`, `f`, `F`, `e`, `E`, `g`, `G`, `a`, `A`, `%%`), with width, `*` and the length modifiers; the excluded ones stop with `unsupported.conversion`. It returns the number of items assigned, or `EOF`. A `%s` without a width that overruns its array stops with `ub.out_of_bounds`.
- **Format checks** (0.4), the same as `printf`'s: an argument that is not a pointer to the conversion's type (`scanf("%d", n)` without `&`) stops with `ub.format_mismatch`.

## Overlapping copies

`memcpy`, `strcpy`, `strncpy`, `strcat` and `strncat` with a source and destination that overlap stop with `ub.overlapping_copy` (0.3). `memmove` allows overlap.

## Conversions and overflow

- `abs(INT_MIN)`, `labs(LONG_MIN)` and `llabs(LLONG_MIN)` stop with `ub.signed_overflow` (0.10, 1.0).
- `atoi(s)` is `(int)strtol(s, NULL, 10)`, `atol(s)` is `strtol(s, NULL, 10)` and `atof(s)` is `strtod(s, NULL)`, matching glibc without an extra overflow diagnostic (0.10, 1.0).
- `strtol` and `strtoul` accept `base` 0 or 2 to 36 and return their type's limit on overflow; for a `base` outside 0 and 2 to 36 they return 0 and leave `*endptr` unchanged, as in glibc. `strtod` accepts C11 decimal, hexadecimal floating-point, `inf`/`infinity` and `nan`/`nan(...)` forms (case-insensitive) and returns `±HUGE_VAL` on overflow; `<errno.h>` is not in the subset, so `ERANGE` cannot be read.

## ctype

- Every `<ctype.h>` function (0.10, 1.0) operates under the C locale (ASCII). Passing an `int` outside 0 to 255 and not `EOF` (such as a negative signed `char`) is undefined behavior in C11 and stops with `ub.invalid_ctype`, carrying `function` and `value`.
- Classification predicates (`isalpha`, `isdigit`…) return `1` or `0`; C11 leaves the exact nonzero value unspecified, so a program whose output depends on a specific nonzero value is outside the GCC guarantee.

## Heap

The heap rules are in [memory](memory.md#the-stack-and-the-heap); these functions add:
- **`calloc`** gives zeroed memory, and `NULL` when `count * size` overflows or does not fit.
- **`realloc`** always moves the data to a new block and frees the old one, so a pointer kept from before stops with `ub.use_after_free` on every run, not only when glibc would have moved it. `realloc(NULL, n)` is `malloc(n)`, `realloc(NULL, 0)` included (a unique non-null pointer); `realloc(p, 0)` with a non-null `p` frees it and returns `NULL`, as glibc does. A pointer that is not the start of a live heap block stops as `free` would ([memory](memory.md#detected-errors)). When the new size does not fit, it returns `NULL` and the old block stays as it was.

## Math

- `NAN` and `INFINITY` have type `float`, `HUGE_VAL` has type `double` (`+inf`) and `HUGE_VALF` has type `float` (`+inf`), matching LP64 glibc and usable in constant expressions and static initializers. `isnan(x)` and `isinf(x)` are type-generic macros accepting `float` or `double` (non-floating arguments stop before the run with `type.argument_type`) and returning `int`: `isnan` returns `1` or `0`; `isinf` returns `1` for `+inf`, `-1` for `-inf` and `0` otherwise, as in glibc.
- `sqrt`, `floor`, `ceil`, `round`, `trunc`, `fabs`, `fmod`, `fmin` and `fmax` (and their `float` versions) have exactly defined results and match glibc bit for bit.
- The remaining functions (`cbrt`, `hypot`, `sin`, `exp`, `pow`… and their `float` versions) are a TypeScript port of musl's (MIT), never JavaScript's `Math`, whose accuracy the ECMAScript standard leaves to each browser: so every browser gives the same bits. They can differ from glibc in the last bit; a program whose output depends on that bit is outside the GCC guarantee, and the oracle tests print them with fewer digits.

## Determinism

The library never reads the real clock or real randomness ([principles](README.md#principles)).
- **`rand`** reproduces glibc's generator, written from its published algorithm rather than ported from glibc's source (the additive feedback generator behind `rand`, `RAND_MAX` 2147483647, seed 1 until `srand`, with `srand(0)` seeding 1 as in glibc), with isolated state per run, so a seed gives the same sequence as glibc.
- **`<time.h>`**: `time_t` and `clock_t` are `long`, `size_t` is `unsigned long`, and `CLOCKS_PER_SEC` is `1000000L`, as on LP64 glibc. **`time`** always returns 0, and stores it through its argument when that is not null, so `srand(time(NULL))` always gives the same sequence. **`clock`** returns the steps the program has executed since entering `main`, excluding steps before the run ([engine](engine.md#before-the-run)) and charging nothing for debugger or memory-view overhead, one step counting as one microsecond. Their output is deterministic instead of matching a native run, so both are outside the GCC guarantee. **`difftime`** computes the exact difference of its two `time_t` arguments before converting to `double`, with no signed `long` overflow.
- **`qsort` and `bsearch`**: both validate that `compar` is a valid compatible function pointer and that `base` (and `key` for `bsearch`) is a non-null pointer to a live block even when `nmemb` or `size` is 0, matching C11 7.1.4p1 and GCC UBSan (stopping with `ub.null_dereference`, `ub.invalid_pointer`, `ub.dangling_pointer`, `ub.use_after_free` or `ub.incompatible_call`). When `nmemb > 0` and `size > 0`, they check up front that `[base, base + nmemb * size)` fits in `base`'s block without overflow (and is writable for `qsort`). Each `compar` invocation runs as a normal call frame under the run's step budget and stack limit. `qsort` is a stable merge sort whose element moves copy raw byte cells (preserving pointer provenance and unwritten struct padding) and whose scratch buffer, the array's size in bytes, is charged to the stack size for the length of the call, though it is not a variable and nothing shows it; when it does not fit, the call stops with `limit.stack` before the buffer is made ([memory](memory.md#the-stack-and-the-heap)). The order of equal elements is unspecified in C11, so a program whose output depends on it is outside the GCC guarantee.

## assert

`<assert.h>` has no include guard: each `#include <assert.h>` redefines `assert` according to whether `NDEBUG` is defined at that point (`((void)0)` when defined; an active scalar check of type `void` when undefined). A failed `assert` (0.10, 1.0) stops the program with `assert.failed`, carrying `expression`, the C11 `#expr` stringization of the argument as written (before expanding macros inside it), cut at the text length limit with `…` ([limits](limits.md#run-limits)).
