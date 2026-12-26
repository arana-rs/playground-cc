# Diagnostic codes

> Part of the [playground-cc spec](README.md). Related: [engine](engine.md), [architecture](architecture.md), [frontend](frontend.md).

Every diagnostic, with its code. The engine produces them all, except `engine.internal`, which the Worker loop produces when the engine fails, and the UI when the Worker fails to load or crashes. The rule that produces each one lives in the fragment linked from its row; this table is the index. `design/check_links.py` checks that every code written in the spec is listed here, and that every code listed here is used somewhere else.

## Format

- **A diagnostic is data, never text**: `code`, `args`, `range`, and `stack` for those raised during the run; `range` and `stack` are left out when no source location applies, as in `engine.internal`, `limit.source`, `limit.static_data` and `name.missing_main`. The engine never produces message text; the UI turns a diagnostic into a message with the message catalogs ([architecture](architecture.md#components)).
- **Code**: `area.reason`, lower case, the reason in snake case. A code never changes meaning; a new meaning gets a new code.
- **Args**: named values, strings or numbers, that fill the placeholders of the code's message. Identifiers, types and source text go as written in C (`count`, `unsigned long`), never translated; only fixed keys, like `construct`, are translated. A type is written with its `typedef` names, never expanded, as GCC writes it, everywhere a type is shown, except `ptype`, which expands only its outer level ([debugger](debugger.md#commands)). A string arg longer than the text length limit is cut with `…` ([limits](limits.md#run-limits)).
- **Range**: the file name, and the start and end line and column, 1-based. The end is exclusive, so a range where start equals end marks a point (the end of the file, for example). Columns count UTF-16 code units, the unit of JavaScript strings and of the editor.
- **Stack** (during the run only): the call stack when the program stopped, innermost first, each frame with its function name (cut at the text length limit) and range, up to the frames listed limit, plus the total number of frames ([limits](limits.md#run-limits)), so deep recursion shows "N more frames" instead of every one.
- **Every diagnostic is an error**: there are no warnings.
- **Before the run** (preprocessing, parsing, checking): only the first diagnostic found is reported, and the program does not start.
- **During the run**: the diagnostic stops the program between two steps ([engine](engine.md#execution-model)). The output written before it stays in the console, even where a native program would have lost its buffered output.
- **Translation**: each code has one message in each catalog (`es`, `en`), with placeholders named after its args. A code without a message shows a generic message with the code. C text in a message (an identifier, a type, a conversion, a `construct` key that is a keyword) is quoted as each language quotes code, `‘count’` in `en` and `«count»` in `es`; a `construct` key that is not a keyword shows as its translated name. Counts and sizes (`limit`, `position`) are formatted with the locale; a value of the program (`value`) shows as C writes it.
- Codes for syntax, name and type errors are added as each check is built ([language](language.md#checks)).

## Codes

| Code | When | Rule |
|---|---|---|
| `unsupported.construct` | Before the run: a C construct the engine does not support; carries `construct`, a fixed key the catalogs translate (`goto`, `vla`), and its range covers the whole construct. Also answers a construct whose phase has not been released yet | [language](language.md#not-supported) |
| `unsupported.function` | Before the run: the program calls a C11 standard library function outside the subset; carries `name` | [libc](libc.md#headers-and-functions) |
| `unsupported.header` | Before the run: a standard header outside the subset, or any other system header; carries `header` | [libc](libc.md#headers-and-functions) |
| `directive.error` | Before the run: an `#error` directive; carries `message`, its tokens as written | [language](language.md#supported-by-phase) |
| `syntax.unterminated_comment` | Before the run: a comment that never ends | [language](language.md#checks) |
| `syntax.unterminated_char` | Before the run: a character constant with no closing `'` | [language](language.md#checks) |
| `syntax.unterminated_string` | Before the run: a string literal with no closing `"` | [language](language.md#checks) |
| `syntax.stray_character` | Before the run: a character that starts no token; carries `character` | [language](language.md#checks) |
| `syntax.invalid_identifier_character` | Before the run: a character not allowed in an identifier, or not at its start; carries `character` | [language](language.md#checks) |
| `syntax.invalid_ucn` | Before the run: an incomplete or forbidden universal character name; carries `ucn` | [language](language.md#checks) |
| `syntax.invalid_escape` | Before the run: an unknown escape sequence; carries `escape` | [language](language.md#checks) |
| `syntax.escape_out_of_range` | Before the run: an octal or hex escape past a byte; carries `escape` | [language](language.md#checks) |
| `syntax.empty_char_constant` | Before the run: an empty character constant | [language](language.md#checks) |
| `syntax.invalid_number` | Before the run: a malformed number; carries `number` | [language](language.md#checks) |
| `syntax.constant_too_large` | Before the run: an integer constant too large for every type; carries `number` | [language](language.md#checks) |
| `syntax.invalid_directive` | Before the run: a directive C11 does not have; carries `directive` | [language](language.md#checks) |
| `syntax.invalid_include` | Before the run: an `#include` without a header name | [language](language.md#checks) |
| `syntax.extra_tokens` | Before the run: tokens after the end of a directive; carries `directive` | [language](language.md#checks) |
| `syntax.directive_whitespace` | Before the run: a form feed or vertical tab inside a directive | [language](language.md#checks) |
| `syntax.define_whitespace` | Before the run: missing whitespace after a macro name in `#define` | [language](language.md#checks) |
| `syntax.macro_redefined` | Before the run: a macro redefined with a different replacement list; carries `name` | [language](language.md#checks) |
| `syntax.invalid_paste` | Before the run: invalid use of `##` in `#define` | [language](language.md#checks) |
| `syntax.missing_header` | Before the run: a quoted `#include` naming no file in the program or C11 standard header (0.9, 1.0); carries `header` | [language](language.md#checks) |
| `syntax.unterminated_conditional` | Before the run: an `#if`, `#ifdef` or `#ifndef` with no matching `#endif` before the end of its file (0.9, 1.0) | [language](language.md#checks) |
| `syntax.unexpected_directive` | Before the run: an `#elif`, `#else` or `#endif` without a matching `#if`, or after `#else` (0.9, 1.0); carries `directive` | [language](language.md#checks) |
| `syntax.duplicate_macro_param` | Before the run: a parameter name repeated in a function-like `#define` (0.9, 1.0); carries `name` | [language](language.md#checks) |
| `syntax.invalid_stringify` | Before the run: `#` not followed by a parameter name in a function-like `#define` (0.9, 1.0) | [language](language.md#checks) |
| `syntax.macro_arg_count` | Before the run: wrong number of arguments in a function-like macro invocation (0.9, 1.0); carries `name` | [language](language.md#checks) |
| `syntax.unterminated_macro_args` | Before the run: unclosed `(` in a function-like macro invocation before the end of the file (0.9, 1.0); carries `name` | [language](language.md#checks) |
| `syntax.expected_token` | Before the run: a punctuator or keyword missing; carries `token` | [language](language.md#checks) |
| `syntax.expected_expression` | Before the run: an expression missing | [language](language.md#checks) |
| `syntax.expected_identifier` | Before the run: a declarator or `#define` without its name | [language](language.md#checks) |
| `syntax.expected_string` | Before the run: a string literal missing where expected | [language](language.md#checks) |
| `syntax.expected_type` | Before the run: a declaration without a type | [language](language.md#checks) |
| `syntax.expected_declaration` | Before the run: something other than a declaration at file scope | [language](language.md#checks) |
| `syntax.expected_statement` | Before the run: a declaration where only a statement may go | [language](language.md#checks) |
| `syntax.invalid_type_specifiers` | Before the run: an invalid combination of type specifiers | [language](language.md#checks) |
| `syntax.invalid_storage_class` | Before the run: an invalid `static`, `extern` or `typedef` storage class | [language](language.md#checks) |
| `syntax.empty_declaration` | Before the run: a declaration that declares nothing | [language](language.md#checks) |
| `syntax.empty_struct` | Before the run: a `struct` or `union` definition with no members | [language](language.md#checks) |
| `syntax.empty_enum` | Before the run: an `enum` definition with no enumerators | [language](language.md#checks) |
| `syntax.break_outside_loop` | Before the run: a `break` outside a loop or `switch` | [language](language.md#checks) |
| `syntax.continue_outside_loop` | Before the run: a `continue` outside a loop | [language](language.md#checks) |
| `syntax.case_outside_switch` | Before the run: a `case` or `default` label outside a `switch` | [language](language.md#checks) |
| `syntax.duplicate_default` | Before the run: a second `default` in one `switch` | [language](language.md#checks) |
| `syntax.for_declaration` | Before the run: a function declared in a `for` | [language](language.md#checks) |
| `name.undeclared` | Before the run: a name with no declaration in scope; carries `name` | [language](language.md#checks) |
| `name.redefined` | Before the run: a name, member, enumerator or tag defined twice in one scope, or a function or external variable defined twice; carries `name` | [language](language.md#checks) |
| `name.unnamed_parameter` | Before the run: a parameter without a name in a function definition | [language](language.md#checks) |
| `name.undefined_function` | Before the run: a function called but defined nowhere; carries `name` | [language](language.md#checks) |
| `name.undefined_variable` | Before the run: an `extern` variable used but defined nowhere (0.9, 1.0); carries `name` | [language](language.md#checks) |
| `name.missing_main` | Before the run: no `main` function | [language](language.md#checks) |
| `type.void_object` | Before the run: a variable of type `void`; carries `name` | [language](language.md#checks) |
| `type.void_value` | Before the run: the value of a `void` expression used | [language](language.md#checks) |
| `type.not_assignable` | Before the run: an assignment, `++` or `--` on something other than a modifiable lvalue | [language](language.md#checks) |
| `type.const_assign` | Before the run: assigning, incrementing or decrementing a `const`-qualified lvalue; carries `name` for a variable | [language](language.md#checks) |
| `type.expected_integer` | Before the run: a non-integer operand where C11 requires an integer; carries `type` | [language](language.md#checks) |
| `type.invalid_sizeof` | Before the run: `sizeof` of `void`, a function or an incomplete array, or `_Alignof` of `void` or an incomplete array; carries `operator` | [language](language.md#checks) |
| `type.static_assert` | Before the run: a `_Static_assert` that failed; carries `message` | [language](language.md#checks) |
| `type.not_pointer` | Before the run: dereferencing `*` or subscripting `[]` a non-pointer and non-array; carries `type` | [language](language.md#checks) |
| `type.not_struct` | Before the run: `.`, `->` or `offsetof` on a type that is not a `struct`, `union` or pointer to one; carries `type` | [language](language.md#checks) |
| `type.unknown_member` | Before the run: accessing a member that does not exist on the `struct` or `union`; carries `member` and `type` | [language](language.md#checks) |
| `type.function_member` | Before the run: a `struct` or `union` member declared as a function; carries `name` | [language](language.md#checks) |
| `type.not_addressable` | Before the run: taking the address `&` of something other than an lvalue | [language](language.md#checks) |
| `type.incomplete_type` | Before the run: using an incomplete type where a complete object type is required; carries `type` | [language](language.md#checks) |
| `type.invalid_array_size` | Before the run: a negative array size | [language](language.md#checks) |
| `type.invalid_array_element` | Before the run: an array with an invalid element type; carries `type` | [language](language.md#checks) |
| `type.function_returning_array` | Before the run: a function declared to return an array; carries `name` | [language](language.md#checks) |
| `type.incompatible_types` | Before the run: incompatible types in an expression or declaration; carries `from` and `to` | [language](language.md#checks) |
| `type.invalid_operands` | Before the run: invalid operand types for an operator; carries `operator` | [language](language.md#checks) |
| `type.not_callable` | Before the run: a call of something other than a function | [language](language.md#checks) |
| `type.too_few_arguments` | Before the run: too few arguments in a call; carries `function` | [language](language.md#checks) |
| `type.too_many_arguments` | Before the run: too many arguments in a call; carries `function` | [language](language.md#checks) |
| `type.argument_type` | Before the run: an argument of the wrong type for a function's parameter; carries `function` and `position` | [language](language.md#checks) |
| `type.return_value_in_void` | Before the run: a `return` with a value in a `void` function; carries `function` | [language](language.md#checks) |
| `type.missing_return_value` | Before the run: a `return` without a value in a non-`void` function; carries `function` | [language](language.md#checks) |
| `type.conflicting_types` | Before the run: a function, global, `typedef` or tag declared again with another type or tag kind; carries `name` | [language](language.md#checks) |
| `type.invalid_void_parameter` | Before the run: `void` as a parameter other than the whole list | [language](language.md#checks) |
| `type.function_returning_function` | Before the run: a function declared to return a function; carries `name` | [language](language.md#checks) |
| `type.invalid_initializer` | Before the run: an initializer that cannot initialize what it is for | [language](language.md#checks) |
| `type.invalid_main` | Before the run: `main` declared in a form the subset does not accept | [language](language.md#checks) |
| `type.not_constant` | Before the run: a `case`, `_Static_assert` or static initializer that is not a constant expression | [language](language.md#checks) |
| `type.constant_overflow` | Before the run: a constant expression whose computation overflows or is out of range | [language](language.md#checks) |
| `type.duplicate_case` | Before the run: two `case` labels with the same value; carries `value` | [language](language.md#checks) |
| `limit.steps` | During or before the run: the program, or the steps before it, used up the step budget; carries `limit`, the budget | [engine](engine.md#execution-model) |
| `ub.division_by_zero` | During the run: integer division or remainder by zero | [language](language.md#undefined-behavior) |
| `ub.uninitialized_read` | During the run: reading a value with bytes never written; carries `name` for a variable | [memory](memory.md#blocks) |
| `ub.unsequenced` | During the run: an object modified twice, or modified and read, without sequencing; carries `name` | [language](language.md#undefined-behavior) |
| `ub.missing_return` | During the run: the value of a non-`void` function that ended without `return` is used; carries `function` | [language](language.md#undefined-behavior) |
| `ub.signed_overflow` | During the run: signed integer overflow; carries `type` | [language](language.md#undefined-behavior) |
| `ub.invalid_shift` | During the run: a shift count out of range, or a left shift of a negative value or past the type; carries `type` | [language](language.md#undefined-behavior) |
| `ub.float_conversion` | During the run: a floating-point value that does not fit the integer type it is converted to; carries `type` | [language](language.md#undefined-behavior) |
| `ub.out_of_bounds` | During the run: an access or pointer arithmetic outside its block; carries `size`, `offset`, and `name` for a variable | [memory](memory.md#detected-errors) |
| `ub.null_dereference` | During the run: dereferencing a null pointer, or arithmetic on it other than adding 0 | [memory](memory.md#detected-errors) |
| `ub.invalid_pointer` | During the run: using a pointer with no block | [memory](memory.md#detected-errors) |
| `ub.dangling_pointer` | During the run: using a pointer to a local whose scope has ended; carries `name` | [memory](memory.md#detected-errors) |
| `ub.string_literal_write` | During the run: writing into a string literal | [memory](memory.md#detected-errors) |
| `ub.const_write` | During the run: writing into an object defined `const`; carries `name` | [memory](memory.md#detected-errors) |
| `ub.use_after_free` | During the run: using a pointer to a freed heap block (0.5) | [memory](memory.md#detected-errors) |
| `ub.double_free` | During the run: freeing a heap block twice (0.5) | [memory](memory.md#detected-errors) |
| `ub.invalid_free` | During the run: freeing a pointer that is not the start of a live heap block (0.5) | [memory](memory.md#detected-errors) |
| `ub.incompatible_call` | During the run: calling a function through a function pointer cast to an incompatible function type (0.10, 1.0); carries `expected` and `actual` | [memory](memory.md#detected-errors) |
| `ub.overlapping_copy` | During the run: a `<string.h>` copy whose source and destination overlap; carries `function` | [libc](libc.md#overlapping-copies) |
| `ub.invalid_ctype` | During the run: a `<ctype.h>` call with an argument outside 0 to 255 and not `EOF` (0.10, 1.0); carries `function` and `value` | [libc](libc.md#ctype) |
| `ub.format_mismatch` | During the run: a `printf` or `scanf` argument that does not match its conversion; carries `conversion` and `type` | [libc](libc.md#printf) |
| `ub.format_missing_argument` | During the run: fewer `printf` or `scanf` arguments than conversions; carries `conversion` | [libc](libc.md#printf) |
| `ub.format_invalid` | During the run: a malformed conversion in a format; carries `conversion` | [libc](libc.md#printf) |
| `unsupported.conversion` | During the run: a valid C11 `printf` or `scanf` conversion outside the subset (`%n`, `%Lf`); carries `conversion` | [libc](libc.md#printf) |
| `assert.failed` | During the run: a failed `assert` (0.10, 1.0); carries `expression` | [libc](libc.md#assert) |
| `limit.output` | During the run: a write that would take the program's output past its size limit; carries `limit`, the limit in bytes | [engine](engine.md#execution-model) |
| `limit.source` | Before the run: the source, all files together, is larger than its limit; carries `limit` | [limits](limits.md#run-limits) |
| `limit.include_depth` | Before the run: `#include`s nested deeper than the limit (1.0); carries `limit` | [limits](limits.md#run-limits) |
| `limit.nesting` | Before the run: expressions, statements, declarators or a resolved type nested deeper than the limit; carries `limit` | [engine](engine.md#before-the-run) |
| `limit.static_data` | Before the run: globals, `static` variables and string literals together larger than the limit; carries `limit` | [memory](memory.md#the-stack-and-the-heap) |
| `limit.stack` | During the run: a call or pending operand that does not fit in the stack; carries `limit`, the stack size in bytes | [memory](memory.md#the-stack-and-the-heap) |
| `engine.internal` | An unexpected failure inside the engine (a bug in the engine, never in the user's program), or a Worker that fails to load or crashes | [architecture](architecture.md#components), [worker protocol](worker-protocol.md#worker-to-ui) |

## Endings without a code

- The program ends on its own: `main` returns or `exit` is called. The UI shows the exit status.
- The user presses Stop ([architecture](architecture.md#components)).
- Reports shown after the program ends, like the [leak report](memory.md#leak-report) (0.5), are not diagnostics: they do not stop anything.
