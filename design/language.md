# C language

> Part of the [playground-cc spec](README.md). Related: [errors](errors.md), [engine](engine.md), [libc](libc.md), [memory](memory.md), [roadmap](roadmap.md).

The C the engine accepts: the standard, the target platform, what is supported in each phase and what is not supported at all. The standard library subset is a separate topic.

## Standard and target

- **Standard**: C11 (ISO/IEC 9899:2011), with no GNU or other extensions.
- **Target**: x86-64 Linux with the System V ABI (LP64). Every implementation-defined behavior is what GCC does there; the oracle tests run on that platform.
- **Constraint violations are errors**: whatever C11 requires a diagnostic for stops the program before it starts, even where GCC only warns (calling an undeclared function, for example). Those codes (areas `syntax`, `name`, `type`) are added as each check is built, each with its row in [checks](#checks) and in [errors](errors.md).
- **Order of evaluation**: where C11 leaves it unspecified (operands, function arguments), the engine evaluates left to right. A program whose output depends on that order is outside the GCC guarantee ([principles](README.md#principles)).
- **Character set**: source and execution character set are UTF-8, as in GCC; a non-ASCII character in a string literal takes its UTF-8 bytes.
- **Line breaks**: `\n` is the only one, the one the editor writes; a `\r` is whitespace, like a tab, so a `\` before `\r\n` splices no line. Diagnostic ranges count lines the same way ([errors](errors.md#format)).
- **Empty parentheses**: `()` in a function declaration or definition means no parameters, like `(void)`; calling such a function with arguments is an error. Old-style (K&R) definitions are not supported.

## Types

| Type | Size (bytes) | Notes |
|---|---|---|
| `char` | 1 | Signed |
| `signed char`, `unsigned char`, `_Bool` | 1 | |
| `short`, `unsigned short` | 2 | |
| `int`, `unsigned int` | 4 | |
| `long`, `unsigned long`, `long long`, `unsigned long long` | 8 | `size_t` is `unsigned long`, `ptrdiff_t` is `long` |
| `float` | 4 | IEEE 754 binary32, computed in float precision (`FLT_EVAL_METHOD` 0) |
| `double` | 8 | IEEE 754 binary64 |
| Pointers | 8 | |

- Alignment and struct layout follow the System V ABI: each scalar aligned to its size, members in order with padding, the size rounded up to the largest member alignment.
- Signed integers are two's complement. Converting an out-of-range integer to a signed integer type wraps modulo 2ⁿ; `>>` on a negative value is arithmetic.
- Floating-point arithmetic follows IEEE 754 as in GCC: dividing a floating-point value by zero gives an infinity or NaN, not undefined behavior.
- An enum type is `unsigned int` when no constant is negative and `int` otherwise, as in GCC.
- `long double` is not supported: its 80-bit format has no JavaScript equivalent.

## Supported, by phase

Unmarked phases are MVP ([roadmap](roadmap.md)).

| Phase | Constructs |
|---|---|
| 0.1 | Every C11 lexical element (comments, constants, escapes, trigraphs, digraphs, line splicing); `int` and `void`; functions with parameters and return values, recursion; local variables and block scope; arithmetic, comparison, logical, assignment and compound assignment operators (the bitwise ones from 0.2), `++`, `--`, `?:` and the comma operator; `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue`, `return`; string literals as arguments of library functions; `#include` of the supported standard headers, the null directive and `#error` |
| 0.2 | Every integer type, `_Bool`, `float`, `double`; casts, integer promotions and the usual arithmetic conversions; bitwise operators and shifts; `sizeof`, `_Alignof`, `_Static_assert`; global variables, `static` (block and file scope) and `const`; object-like `#define` |
| 0.3 | Arrays (multidimensional too) and their initializers; pointers, `&`, `*`, pointer arithmetic and comparison, `void *`, pointers to pointers, `NULL`; strings as `char` arrays; the `int main(int argc, char *argv[])` form |
| 0.5 | `struct`, `union`, `enum`, `typedef`; `.` and `->`; structs assigned, passed and returned by value; designated initializers |
| 0.9 (1.0) | Several files: `extern`, internal linkage across files (`static` at file scope), `#include "file.h"` up to the include depth ([limits](limits.md#run-limits)); function-like macros (including `#`, `##`, `...` and `__VA_ARGS__`), `#undef`, `#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`, `defined`, predefined macros (`__FILE__`, `__LINE__`, `__STDC__`, `__STDC_VERSION__`, `__STDC_HOSTED__`) |
| 0.10 (1.0) | Function pointers |

- **`main`**: `int main(void)` and `int main()` from 0.1 (`main` cannot be `static`). With the `argc`/`argv` form, `argc` is 1, `argv[0]` is a modifiable `"main"` and `argv[1]` is `NULL`, as C11 requires. Reaching the end of `main` returns 0, as C11 says. The exit status is the value returned by `main` or passed to `exit`, modulo 256, as Linux reports it.
- **Constants in 0.1**: a character constant is an `int`, as C11 says. A floating constant, or an integer constant whose type is not `int` (a suffix, or a value too large for `int`), is a construct of 0.2.
- **String literals in 0.1 and 0.2** are accepted only as arguments of a library function (`printf`, `puts`), the argument itself and not part of one (`puts(c ? "a" : "b")` is not); anywhere else they are an array, a construct of 0.3. A `0` where a library function takes a string is a null pointer, a construct of 0.3 too.
- **Directives**: the null directive (`#` alone) does nothing. `#error` stops before the run with `directive.error`, carrying `message`, its tokens as written (empty when there are none). `#line` is not supported. `#include` of a supported standard header declares its functions from that point on and defines its macros as glibc does (`EOF` is `(-1)`).
- **Local includes (0.9, 1.0)**: `#include "file.h"` searches the program's files by exact name (case-sensitive, flat namespace with no `/`); if none matches, it falls back to `<file.h>` for C11 standard headers (loading a supported one or reporting `unsupported.header`), and otherwise stops with `syntax.missing_header`. Nesting deeper than the include depth limit stops with `limit.include_depth` ([limits](limits.md#run-limits)).
- **Macros (0.9, 1.0)**: function-like macros support C11 `#` stringizing, `##` token pasting (empty arguments included) and C11 variadic macros (`...` and `__VA_ARGS__`, without GNU's `, ## __VA_ARGS__`). Predefined macros are `__FILE__`, `__LINE__`, `__STDC__` (`1`), `__STDC_VERSION__` (`201112L`) and `__STDC_HOSTED__` (`1`); `__DATE__` and `__TIME__` are left undefined so runs stay deterministic ([principles](README.md#principles)).
- **Translation units and linking (0.9, 1.0)**: every `.c` file in the program is compiled as a separate translation unit in the order given (tab order in the editor; alphabetical by file name in folder tests) with its own macros, file scope, `typedef`s, tags and `static` symbols, and linked together; `.h` files are only read when included, and a program with no `.c` files ends with `name.missing_main`. External linkage follows GCC 14 (`-fno-common`): tentative definitions merge within one translation unit, and each external variable or function may have at most one definition (initialized or tentative) across all translation units (a second definition in another file stops with `name.redefined`; incompatible external types stop with `type.conflicting_types`; a used `extern` variable defined nowhere stops with `name.undefined_variable`). `extern` is allowed at file scope (with an initializer as a definition, or without as a declaration) and at block scope without an initializer. Across translation units, `struct`, `union` and `enum` types follow C11 6.2.7 structural compatibility (same tag if any, same members or enumerators in order with compatible types or values).
- **Function pointers (0.10, 1.0)**: function-pointer declarators and abstract declarators work in variables, parameters (function parameters adjust to function pointers), `typedef`s, `struct` and `union` members, arrays, functions returning function pointers, casts, `sizeof` and `_Alignof`. Function names decay to function pointers, `&fn` takes a function's address, `*fp` yields a function designator, indirect calls accept `fp(...)` and `(*fp)(...)`, `==`, `!=` and `?:` accept compatible function pointers and null pointer constants (`0`, `NULL`), static initializers may hold function addresses, and casts between function pointer types are allowed. Casting between an object pointer (including `void *`) and a function pointer stops before the run with `type.incompatible_types`, as GCC `-std=c11 -pedantic-errors` requires. Any non-variadic subset library function declared in scope may have its address taken and be called through a function pointer; variadic function-pointer declarators (`...`) and taking the address of variadic library functions (`printf`, `scanf`) stop before the run with `unsupported.construct` (`variadic_function`).

### Before its phase

A construct whose phase has not been released yet is reported like an unsupported one, with `unsupported.construct` and its keyword as the key (`char`, `static`, `sizeof`, `struct`, `extern`), or one of these keys when it has none:

| Key | Construct | Phase |
|---|---|---|
| `float_constant` | Floating constants | 0.2 |
| `non_int_constant` | Integer constants whose type is not `int` | 0.2 |
| `cast` | Casts | 0.2 |
| `bitwise_operator` | Bitwise operators and shifts, their compound assignments included | 0.2 |
| `global_variable` | Variables at file scope | 0.2 |
| `define` | Object-like `#define` | 0.2 |
| `array` | Arrays, their initializers, and string literals anywhere but as a library function's argument | 0.3 |
| `pointer` | Pointer declarators, `&`, unary `*` | 0.3 |
| `member_access` | `.` and `->` | 0.5 |
| `designated_initializer` | Designated initializers | 0.5 |
| `local_include` | `#include "file.h"` | 0.9 (1.0) |
| `function_macro` | Function-like macros | 0.9 (1.0) |
| `undef` | `#undef` | 0.9 (1.0) |
| `conditional_directive` | `#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`, `defined` | 0.9 (1.0) |
| `function_pointer` | Function pointers, and a function's name used other than to call it | 0.10 (1.0) |

## Not supported

Each of these stops the program before it starts with `unsupported.construct` ([errors](errors.md)), whose `construct` is the key below: the keyword itself when there is one. None is on the roadmap ([not on the roadmap](roadmap.md#not-on-the-roadmap)).

| Key | Construct |
|---|---|
| `goto` | `goto` and labels |
| `variadic_function` | Defining a function with `...`, declaring a variadic function pointer, or taking the address of a variadic library function (calling the library's, like `printf`, is supported) |
| `vla` | Variable length arrays |
| `bit_field` | Bit-fields |
| `long_double` | `long double` (two keywords, so a short name) |
| `_Complex`, `_Imaginary` | Complex types |
| `_Generic` | Generic selection |
| `_Atomic` | Atomic types |
| `_Thread_local` | Thread storage |
| `_Alignas` | Alignment specifier |
| `volatile`, `restrict` | Those qualifiers |
| `register`, `auto` | Those storage classes |
| `inline`, `_Noreturn` | Those function specifiers |
| `compound_literal` | Compound literals |
| `anonymous_member` | Anonymous struct and union members |
| `flexible_array_member` | Flexible array members |
| `old_style_definition` | Old-style (K&R) function definitions |
| `integer_to_pointer` | Converting an integer to a pointer, other than a null pointer constant ([memory](memory.md#pointers)) |
| `wide_char` | Wide and Unicode character constants and strings (`L`, `u`, `U`, `u8` prefixes) |
| `pragma` | Any `#pragma`, `#pragma once` included (header guards with `#ifndef` replace it), and the `_Pragma` operator |
| `line_directive` | `#line` |
| `extension` | GNU extensions (`__attribute__`, statement expressions, `__typeof__`, case ranges, nested functions, zero-length arrays). `typeof` is not one: in C11 it is an ordinary identifier, as GCC reads it with `-std=c11` |

## Undefined behavior

Each detected undefined behavior stops the program during the run with its code ([errors](errors.md)). Undefined behavior of memory and pointers is in [memory](memory.md#detected-errors).

| Phase | Undefined behavior | Code |
|---|---|---|
| 0.1 | Integer division or remainder by zero | `ub.division_by_zero` |
| 0.1 | Signed integer overflow, `INT_MIN / -1` included; carries `type` | `ub.signed_overflow` |
| 0.1 | Reading a value with bytes never written ([memory](memory.md#blocks)); carries `name` for a variable | `ub.uninitialized_read` |
| 0.1 | Two unsequenced modifications of the same object, or a modification and an unsequenced read of it (`i = i++`, `a[i] = i++`); carries `name`. Detected even though the engine evaluates left to right | `ub.unsequenced` |
| 0.1 | Using the value of a call to a non-`void` function that ended without `return` (`main` excepted); carries `function` | `ub.missing_return` |
| 0.2 | A shift by a negative count or by at least the width of the promoted left operand, or a left shift of a negative value or whose result does not fit; carries `type` | `ub.invalid_shift` |
| 0.2 | Converting a floating-point value to an integer type that cannot hold its integer part, NaN and infinities included; carries `type` | `ub.float_conversion` |

## Checks

Each check of a constraint violation before the run ([standard and target](#standard-and-target)) gets a row here, in a table of its code and what it checks, when the check is built; each code also has its row in [errors](errors.md).

| Code | Check |
|---|---|
| `syntax.unterminated_comment` | A `/*` comment with no `*/` before the end of the file; the range is the `/*` |
| `syntax.unterminated_char` | A `'` with no closing `'` on its line; the range runs to the end of the line |
| `syntax.unterminated_string` | A `"` with no closing `"` on its line; the range runs to the end of the line |
| `syntax.stray_character` | A character that starts no token (`$`, `@`, `` ` ``, a `\` outside a literal, a character not allowed in identifiers); carries `character` |
| `syntax.invalid_identifier_character` | A universal character name in an identifier outside C11 Annex D.1, or an identifier starting with a character of Annex D.2; carries `character`, as written. UTF-8 characters of Annex D.1 are accepted in identifiers, as GCC does |
| `syntax.invalid_ucn` | A universal character name that is incomplete or names a character C11 6.4.3 forbids (below U+00A0 except `$`, `@` and `` ` ``, a surrogate, past U+10FFFF); carries `ucn` |
| `syntax.invalid_escape` | A backslash in a literal followed by no escape sequence (`\q`, `\x` with no digit); carries `escape` |
| `syntax.escape_out_of_range` | An octal or hex escape whose value does not fit in an `unsigned char`; carries `escape` |
| `syntax.empty_char_constant` | `''` |
| `syntax.invalid_number` | A number that is neither an integer nor a floating constant (`09`, `1x`, `0x`, `1e`, `1lL`); carries `number` |
| `syntax.constant_too_large` | An integer constant no type of its list holds (C11 6.4.4.1); carries `number` |
| `syntax.invalid_directive` | A `#` starting a line followed by a name C11 has no directive for (`#warning`, `#include_next`, `# 12`); carries `directive` |
| `syntax.invalid_include` | An `#include` not followed by a header name (`<stdio.h>` or `"file.h"`) |
| `syntax.extra_tokens` | Tokens after a directive's last one (`#include <stdio.h> x`); carries `directive` |
| `syntax.directive_whitespace` | A form feed or vertical tab between the tokens of a directive (C11 6.10) |
| `syntax.define_whitespace` | Missing whitespace between the macro name and its replacement list in `#define` (C11 6.10.3p3) |
| `syntax.macro_redefined` | A macro redefined with a different kind, parameter list or replacement list (C11 6.10.3p2); carries `name` |
| `syntax.invalid_paste` | `##` at the start or end of a `#define` replacement list, or producing an invalid preprocessing token (C11 6.10.3.3) |
| `syntax.missing_header` | A quoted `#include` whose name matches no file in the program and no C11 standard header (0.9, 1.0); carries `header` |
| `syntax.unterminated_conditional` | An `#if`, `#ifdef` or `#ifndef` with no matching `#endif` before the end of its file (0.9, 1.0) |
| `syntax.unexpected_directive` | An `#elif`, `#else` or `#endif` without a matching `#if`, or `#elif`/`#else` after `#else` (0.9, 1.0); carries `directive` |
| `syntax.duplicate_macro_param` | A parameter name repeated in a function-like `#define` (0.9, 1.0); carries `name` |
| `syntax.invalid_stringify` | `#` in a function-like `#define` replacement list not followed by a macro parameter name (0.9, 1.0) |
| `syntax.macro_arg_count` | A function-like macro invoked with the wrong number of arguments (0.9, 1.0); carries `name` |
| `syntax.unterminated_macro_args` | A function-like macro invocation whose `(` has no matching `)` before the end of the file (0.9, 1.0); carries `name` |
| `syntax.expected_token` | A punctuator or keyword missing where the grammar needs it (`;` after a statement, `)`, `while` after `do`); carries `token`; the range is the token found instead |
| `syntax.expected_expression` | An expression missing (`x = ;`, `{}` as an initializer) |
| `syntax.expected_identifier` | A declarator without its name (`int = 1;`) or `#define` without a macro name |
| `syntax.expected_string` | A string literal missing where expected (`_Static_assert` message) |
| `syntax.expected_type` | A declaration without a type specifier (`main(void)`, a parameter without one); C11 has no implicit `int` |
| `syntax.expected_declaration` | Something other than a declaration or a function definition at file scope (a stray `}` or `;`) |
| `syntax.expected_statement` | A declaration where only a statement may go: the body of `if`, `while`, `do` or `for`, or after a `case` or `default` label |
| `syntax.invalid_type_specifiers` | An invalid combination of type specifiers (`int int`, `void int`, `short double`, `unsigned float`) |
| `syntax.invalid_storage_class` | `static`, `extern` or `typedef` where forbidden (repeated, combined, on a parameter, in a `for` declaration, in a type name, on a member, `typedef` on a function definition, `static main`, `extern` with an initializer at block scope, or `static` after an external declaration) |
| `syntax.empty_declaration` | A declaration that declares no declarator, no tag and no enumerators (`int;`, `typedef int;`, `struct { int x; };`) |
| `syntax.empty_struct` | A `struct` or `union` definition with no members (`struct S {};`) |
| `syntax.empty_enum` | An `enum` definition with no enumerators (`enum E {};`) |
| `syntax.break_outside_loop` | A `break` outside a loop or a `switch` |
| `syntax.continue_outside_loop` | A `continue` outside a loop |
| `syntax.case_outside_switch` | A `case` or `default` label outside a `switch`; the range is the label |
| `syntax.duplicate_default` | A second `default` label in one `switch` |
| `syntax.for_declaration` | A function declared in the first clause of a `for` |
| `name.undeclared` | A name used where no declaration of it is in scope, a function included (C11 has no implicit declarations); carries `name` |
| `name.redefined` | A name declared twice in one scope, other than repeated declarations of a function, a function defined twice, a duplicate external variable or function definition across translation units (0.9, 1.0), a duplicate `struct` or `union` member, a duplicate enumerator, or a `struct`, `union` or `enum` tag redefined in one scope; carries `name`. Parameters share a scope with the outermost block of their function |
| `name.unnamed_parameter` | A parameter without a name in a function definition |
| `name.undefined_function` | A function called but defined nowhere, which a native build reports when linking; carries `name`; the range is its first call |
| `name.undefined_variable` | An `extern` variable declared and used but defined in no translation unit (0.9, 1.0); carries `name`; the range is its first use |
| `name.missing_main` | A program without a definition of `main`; no range |
| `type.void_object` | A variable of type `void`; carries `name` |
| `type.void_value` | The value of a `void` expression used: in an operator, a condition, an initializer, an argument or a `return` |
| `type.not_assignable` | An assignment, `++` or `--` on something other than a modifiable lvalue (a non-lvalue or an array) |
| `type.const_assign` | Assigning, incrementing or decrementing a `const`-qualified lvalue; carries `name` for a variable |
| `type.expected_integer` | A non-integer operand where C11 requires an integer (`%`, `~`, `&`, `|`, `^`, `<<`, `>>`, their compound assignments, `switch`, `case`, `_Static_assert`); carries `type` |
| `type.invalid_sizeof` | `sizeof` of `void`, a function or an incomplete array, or `_Alignof` of `void` or an incomplete array; carries `operator` (`sizeof` or `_Alignof`) |
| `type.static_assert` | A `_Static_assert` whose condition evaluates to 0; carries `message` |
| `type.not_pointer` | Dereferencing `*` or subscripting `[]` a non-pointer and non-array; carries `type` |
| `type.not_struct` | `.` on something other than a `struct` or `union`, `->` on something other than a pointer to one, or `offsetof` on a non-`struct` and non-`union`; carries `type` |
| `type.unknown_member` | Accessing a member a `struct` or `union` does not have (`.`, `->`, designated initializer or `offsetof`); carries `member` and `type` |
| `type.function_member` | A `struct` or `union` member declared as a function; carries `name` |
| `type.not_addressable` | Taking the address `&` of something other than an lvalue |
| `type.incomplete_type` | Using an incomplete type where a complete object type is required (`*void_ptr`, `void_ptr + 1`, a local `int a[];`); carries `type` |
| `type.invalid_array_size` | A negative array size (`int a[-1];`) |
| `type.invalid_array_element` | An array whose element type is `void`, a function or an incomplete type; carries `type` |
| `type.function_returning_array` | A function declared to return an array (`int f(void)[3]`); carries `name` |
| `type.incompatible_types` | Incompatible types in an assignment, initializer, `return`, pointer subtraction or comparison, `?:` or cast; carries `from` and `to` |
| `type.invalid_operands` | Invalid operand types for an operator (`p + q`, `p * 2`, `-p`); carries `operator` |
| `type.not_callable` | A call of something other than a function |
| `type.too_few_arguments` | A call with fewer arguments than its function's parameters; carries `function` |
| `type.too_many_arguments` | A call with more arguments than its function's parameters, `()` being none; carries `function`; the range is the first extra argument |
| `type.argument_type` | An argument of the wrong type for a function's parameter (`puts(42)`, passing an incompatible pointer); carries `function` and `position`, from 1 |
| `type.return_value_in_void` | A `return` with a value, even a `void` one, in a `void` function; carries `function` |
| `type.missing_return_value` | A `return` without a value in a non-`void` function; carries `function` |
| `type.conflicting_types` | A function, global, `typedef` or tag declared again with another type or tag kind, a header's declaration or another translation unit's external declaration included; carries `name` |
| `type.invalid_void_parameter` | `void` as a parameter other than the whole list (`(void x)`, `(int a, void)`) |
| `type.function_returning_function` | A declarator with two parameter lists (`f(void)(void)`); carries `name` |
| `type.invalid_initializer` | An initializer for a function, a scalar's braced initializer holding other than one expression, an initializer with too many elements, or a string literal longer than its target array |
| `type.invalid_main` | `main` declared otherwise than `int main(void)`, `int main()` or `int main(int argc, char *argv[])` |
| `type.not_constant` | A `case` value, `_Static_assert` condition, `#if`/`#elif` expression (0.9, 1.0) or static-storage initializer that is not a constant expression: a variable, a call, an assignment, `++`, `--`, the comma operator, or an integer division by zero, outside an operand left unevaluated (`0 && x`) |
| `type.constant_overflow` | A constant expression (including `#if`/`#elif` expressions from 0.9, 1.0) whose computation overflows its signed type, has an invalid shift, or converts a floating-point value out of range of an integer type |
| `type.duplicate_case` | Two `case` labels with the same value in one `switch`; carries `value` |

- **Character constants** get the value GCC gives them: one byte is a signed `char`; several (`'ab'`, a non-ASCII character) make an `int` with each byte shifted in, the last four kept.
