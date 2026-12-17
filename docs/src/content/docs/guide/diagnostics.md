---
title: Diagnostics
description: Every diagnostic playground-cc 0.3 can show, and what it means.
sidebar:
  order: 4
---

When a program cannot run, or stops, the console shows a diagnostic: its message, the line and column it points at (choose them to move the editor there), and, during the run, the call stack. The editor marks the same place.

In the messages below, a word in braces stands for a detail of your program: a name, a type, a conversion or a limit. Every diagnostic also has a code, shown here, which is the same in every language.

## Syntax

The text is not valid C. These stop the program before it starts.

| Code | Message |
|---|---|
| `syntax.unterminated_comment` | This comment never ends: ‘*/’ is missing. |
| `syntax.unterminated_char` | This character constant has no closing ‘'’. |
| `syntax.unterminated_string` | This string has no closing ‘"’. |
| `syntax.stray_character` | The character ‘{character}’ cannot go here. |
| `syntax.invalid_identifier_character` | The character ‘{character}’ is not allowed here in a name. |
| `syntax.invalid_ucn` | Invalid universal character name ‘{ucn}’. |
| `syntax.invalid_escape` | Unknown escape sequence ‘{escape}’. |
| `syntax.escape_out_of_range` | The escape sequence ‘{escape}’ does not fit in a byte. |
| `syntax.empty_char_constant` | Empty character constant. |
| `syntax.invalid_number` | Invalid number ‘{number}’. |
| `syntax.constant_too_large` | The constant ‘{number}’ is too large. |
| `syntax.invalid_directive` | Unknown directive ‘#{directive}’. |
| `syntax.invalid_include` | ‘#include’ needs a header name, like <stdio.h>. |
| `syntax.extra_tokens` | Extra text at the end of ‘#{directive}’. |
| `syntax.directive_whitespace` | A form feed or vertical tab cannot go inside a directive. |
| `syntax.define_whitespace` | ‘#define’ needs whitespace between the macro name and its replacement. |
| `syntax.macro_redefined` | The macro ‘{name}’ is redefined with a different value. |
| `syntax.invalid_paste` | Invalid use of ‘##’ in ‘#define’. |
| `syntax.expected_token` | Expected ‘{token}’. |
| `syntax.expected_expression` | Expected an expression. |
| `syntax.expected_identifier` | Expected a name. |
| `syntax.expected_string` | Expected a string literal. |
| `syntax.expected_type` | Expected a type. |
| `syntax.expected_declaration` | Expected a declaration. |
| `syntax.expected_statement` | A declaration cannot go here, only a statement. |
| `syntax.invalid_type_specifiers` | Invalid combination of type specifiers in this declaration. |
| `syntax.invalid_storage_class` | ‘static’ is not allowed here. |
| `syntax.empty_declaration` | This declaration declares nothing. |
| `syntax.break_outside_loop` | ‘break’ outside a loop or ‘switch’. |
| `syntax.continue_outside_loop` | ‘continue’ outside a loop. |
| `syntax.case_outside_switch` | ‘case’ or ‘default’ outside a ‘switch’. |
| `syntax.duplicate_default` | A second ‘default’ in the same ‘switch’. |
| `syntax.for_declaration` | A function cannot be declared in a ‘for’. |

## Names

A name is missing, repeated or used where C does not allow it. Before the run.

| Code | Message |
|---|---|
| `name.undeclared` | ‘{name}’ is not declared. |
| `name.redefined` | ‘{name}’ is already declared. |
| `name.unnamed_parameter` | A parameter of a function definition needs a name. |
| `name.undefined_function` | The function ‘{name}’ is called but never defined. |
| `name.missing_main` | The program has no ‘main’ function. |

## Types

A value, call or declaration does not fit the types C requires. Before the run.

| Code | Message |
|---|---|
| `type.void_object` | The variable ‘{name}’ cannot have type ‘void’. |
| `type.void_value` | A ‘void’ expression has no value to use. |
| `type.not_assignable` | Cannot assign, increment or decrement this value: it is not modifiable. |
| `type.const_assign` | Cannot modify the ‘const’ variable ‘{name}’. |
| `type.expected_integer` | Expected an integer, not ‘{type}’. |
| `type.invalid_sizeof` | Cannot apply ‘{operator}’ to this type. |
| `type.static_assert` | Static assertion failed: {message} |
| `type.not_pointer` | Cannot dereference or subscript type ‘{type}’. |
| `type.not_addressable` | Cannot take the address of this expression. |
| `type.incomplete_type` | Type ‘{type}’ is incomplete here. |
| `type.invalid_array_size` | Array size cannot be negative. |
| `type.invalid_array_element` | An array cannot have element type ‘{type}’. |
| `type.function_returning_array` | ‘{name}’ cannot return an array. |
| `type.incompatible_types` | Incompatible types: cannot use ‘{from}’ as ‘{to}’. |
| `type.invalid_operands` | Invalid operands for operator ‘{operator}’. |
| `type.not_callable` | Only a function can be called. |
| `type.too_few_arguments` | Too few arguments in the call to ‘{function}’. |
| `type.too_many_arguments` | Too many arguments in the call to ‘{function}’. |
| `type.argument_type` | Argument {position} of ‘{function}’ has the wrong type. |
| `type.return_value_in_void` | ‘{function}’ returns ‘void’, so its ‘return’ cannot have a value. |
| `type.missing_return_value` | ‘{function}’ returns a value, so its ‘return’ cannot be empty. |
| `type.conflicting_types` | ‘{name}’ is declared again with another type. |
| `type.invalid_void_parameter` | ‘void’ can only be the whole parameter list. |
| `type.function_returning_function` | ‘{name}’ cannot return a function. |
| `type.invalid_initializer` | This initializer does not fit what it initializes. |
| `type.invalid_main` | ‘main’ must be ‘int main(void)’, ‘int main()’ or ‘int main(int argc, char *argv[])’. |
| `type.not_constant` | This expression must be a constant expression. |
| `type.constant_overflow` | This constant expression overflows or is out of range. |
| `type.duplicate_case` | Two ‘case’ labels with the value {value}. |

## Directives

An `#error` directive stops the program before it starts, with its text.

| Code | Message |
|---|---|
| `directive.error` | #error {message} |

## Not supported

Valid C that this release does not run: a construct, a header, a library function or a `printf` conversion outside the subset ([the C it accepts](../language/)).

| Code | Message |
|---|---|
| `unsupported.function` | The function ‘{name}’ is not supported. |
| `unsupported.conversion` | The conversion ‘{conversion}’ is not supported. |
| `unsupported.construct` | Not supported: {construct}. |
| `unsupported.header` | The header ‘{header}’ is not supported. |

## Undefined behavior

The program did something C leaves undefined. A native build could print anything, crash or seem to work; the playground stops it there, during the run, with the call stack.

| Code | Message |
|---|---|
| `ub.division_by_zero` | Division by zero. |
| `ub.signed_overflow` | Overflow: the result does not fit in ‘{type}’. |
| `ub.invalid_shift` | Invalid shift for type ‘{type}’. |
| `ub.float_conversion` | Floating-point value does not fit in ‘{type}’. |
| `ub.uninitialized_read` | ‘{name}’ is read before it has a value. |
| `ub.unsequenced` | ‘{name}’ is modified and used again with no sequence point between them. |
| `ub.out_of_bounds` | Out-of-bounds access on ‘{name}’: offset {offset} is outside {size} bytes. |
| `ub.null_dereference` | Null pointer dereference or invalid arithmetic on NULL. |
| `ub.invalid_pointer` | Using an invalid pointer. |
| `ub.dangling_pointer` | Using a pointer to ‘{name}’ after its lifetime has ended. |
| `ub.string_literal_write` | Cannot write into a string literal. |
| `ub.const_write` | Cannot write into the ‘const’ object ‘{name}’. |
| `ub.overlapping_copy` | Overlapping source and destination in ‘{function}’. |
| `ub.missing_return` | ‘{function}’ ended without ‘return’, but its value is used. |
| `ub.format_mismatch` | ‘{conversion}’ does not take an argument of type ‘{type}’. |
| `ub.format_missing_argument` | ‘{conversion}’ has no argument. |
| `ub.format_invalid` | ‘{conversion}’ is not a valid conversion. |

## Limits

The program, or its source, went past one of the [run limits](../limits/).

| Code | Message |
|---|---|
| `limit.static_data` | Global data and strings are larger than their limit of {limit} bytes. |
| `limit.stack` | Stack overflow: this call does not fit in the stack of {limit} bytes. |
| `limit.output` | The output reached its limit of {limit} bytes. |
| `limit.source` | The code is larger than its limit of {limit} bytes. |
| `limit.steps` | The program used up its {limit} steps. |
| `limit.nesting` | Nested deeper than the limit of {limit} levels. |

## Internal error

A bug in the playground, never in your program. Reload the page and try again.

| Code | Message |
|---|---|
| `engine.internal` | Internal error of the playground, not of your program. Reload the page and try again. |
