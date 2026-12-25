import { describe, expect, it } from 'vitest';
import { type Diagnostic, DiagnosticError } from '../../src/diagnostic';
import { Lexer, type PPToken } from '../../src/lexer';
import { Preprocessor } from '../../src/preprocessor';
import { SourceFile } from '../../src/source';
import { Steps } from '../../src/steps';

function preprocessor(
  text: string,
  budget = 1000,
  nesting?: number,
): { pp: Preprocessor; steps: Steps } {
  const steps = new Steps(budget);
  const lexer = new Lexer(new SourceFile('main.c', text), steps);
  return {
    pp: new Preprocessor(lexer, steps, nesting !== undefined ? { nesting } : undefined),
    steps,
  };
}

function all(text: string, budget = 1000, nesting?: number): PPToken[] {
  const { pp } = preprocessor(text, budget, nesting);
  const tokens: PPToken[] = [];
  for (let token = pp.next(); token.kind !== 'eof'; token = pp.next()) tokens.push(token);
  return tokens;
}

/** Each token as `kind:text`. */
function spell(text: string): string[] {
  return all(text).map((token) => `${token.kind}:${token.text}`);
}

function ppError(text: string, budget = 1000, nesting?: number): Diagnostic | undefined {
  try {
    all(text, budget, nesting);
  } catch (error) {
    if (error instanceof DiagnosticError) return error.diagnostic;
    throw error;
  }
  return undefined;
}

const construct = (text: string): string | number | undefined => {
  const diagnostic = ppError(text);
  return diagnostic?.code === 'unsupported.construct' ? diagnostic.args.construct : undefined;
};

describe('Preprocessor', () => {
  it('passes the supported headers on as header tokens', () => {
    expect(spell('#include <stdio.h>\n  # include<stdlib.h>\nint x;')).toEqual([
      'header:<stdio.h>',
      'header:<stdlib.h>',
      'identifier:int',
      'identifier:x',
      'punctuator:;',
    ]);
    expect(spell('%:include <stdio.h>')).toEqual(['header:<stdio.h>']);
  });

  it("expands a header's macros only after its #include", () => {
    expect(spell('EOF\n#include <stdio.h>\nEOF EXIT_SUCCESS')).toEqual([
      'identifier:EOF',
      'header:<stdio.h>',
      'punctuator:(',
      'punctuator:-',
      'number:1',
      'punctuator:)',
      'identifier:EXIT_SUCCESS',
    ]);
    expect(spell('#include <stdlib.h>\nEXIT_SUCCESS EXIT_FAILURE')).toEqual([
      'header:<stdlib.h>',
      'number:0',
      'number:1',
    ]);
  });

  it('gives the tokens a macro produces its place, charging one step each', () => {
    const { pp, steps } = preprocessor('#include <stdio.h>\nreturn EOF;');
    pp.next();
    pp.next();
    const used = steps.used;
    const open = pp.next();
    expect(steps.used - used).toBe(1 + 4);
    expect(open).toMatchObject({ kind: 'punctuator', text: '(', start: 26, end: 29 });
  });

  it('reports a header outside the subset', () => {
    expect(ppError('#include <math.h>')).toEqual({
      code: 'unsupported.header',
      args: { header: '<math.h>' },
      range: { file: 'main.c', start: { line: 1, column: 10 }, end: { line: 1, column: 18 } },
    });
    expect(ppError('#include <unistd.h>')?.args).toEqual({ header: '<unistd.h>' });
    expect(ppError('#include <constructor>')?.code).toBe('unsupported.header');
  });

  it('answers a local #include as a construct of 0.9', () => {
    expect(ppError('#include "list.h"\n')).toEqual({
      code: 'unsupported.construct',
      args: { construct: 'local_include' },
      range: { file: 'main.c', start: { line: 1, column: 1 }, end: { line: 1, column: 18 } },
    });
  });

  it('reports an #include without a header name', () => {
    expect(ppError('#include stdio.h')).toMatchObject({
      code: 'syntax.invalid_include',
      range: { start: { line: 1, column: 10 }, end: { line: 1, column: 15 } },
    });
    expect(ppError('#include\nint x;')).toMatchObject({
      code: 'syntax.invalid_include',
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 9 } },
    });
    expect(ppError('#include <>')?.code).toBe('syntax.invalid_include');
    expect(ppError('#include <stdio.h')?.code).toBe('syntax.invalid_include');
  });

  it('reports tokens after the header name', () => {
    expect(ppError('#include <stdio.h> x y\n')).toEqual({
      code: 'syntax.extra_tokens',
      args: { directive: 'include' },
      range: { file: 'main.c', start: { line: 1, column: 20 }, end: { line: 1, column: 23 } },
    });
    expect(spell('#include <stdio.h> // comment\n')).toEqual(['header:<stdio.h>']);
  });

  it('does nothing for the null directive', () => {
    expect(spell('#\n# /* c */\nint # x\n#')).toEqual([
      'identifier:int',
      'punctuator:#',
      'identifier:x',
    ]);
  });

  it('stops at #error with its tokens as the message', () => {
    expect(ppError('int x;\n#error  stop   "here" /* c */ now\nint y;')).toEqual({
      code: 'directive.error',
      args: { message: 'stop "here" now' },
      range: { file: 'main.c', start: { line: 2, column: 1 }, end: { line: 2, column: 34 } },
    });
    expect(ppError('#error')).toMatchObject({
      args: { message: '' },
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
    });
    expect(ppError("#error don't")?.args).toEqual({ message: "don't" });
  });

  it('expands object-like #define macros, empty bodies, ## pasting, and hide-sets', () => {
    expect(spell('#define N 10\n#define EMPTY\nint x = N EMPTY;')).toEqual([
      'identifier:int',
      'identifier:x',
      'punctuator:=',
      'number:10',
      'punctuator:;',
    ]);
    // Self-referential and mutually recursive macros stop via hide-sets.
    expect(spell('#define A A + 1\nA')).toEqual(['identifier:A', 'punctuator:+', 'number:1']);
    expect(spell('#define X Y\n#define Y X\nX')).toEqual(['identifier:X']);
    // Token pasting with ## and %:%:.
    expect(spell('#define CAT x ## y\n#define xy 42\nCAT')).toEqual(['number:42']);
    expect(spell('#define D 1 %:%: 2\nD')).toEqual(['number:12']);
    // Identical redefinition is allowed; different replacement list is an error.
    expect(spell('#define N 1 + 2\n#define N   1  +  2\nN')).toEqual([
      'number:1',
      'punctuator:+',
      'number:2',
    ]);
    expect(ppError('#define N 1\n#define N 2')).toMatchObject({
      code: 'syntax.macro_redefined',
      args: { name: 'N' },
    });
    expect(ppError('#define N 1+2\n#define N 1 + 2')?.code).toBe('syntax.macro_redefined');
  });

  it('expands macros from the 0.2 standard headers and macro #include', () => {
    expect(spell('#include <stdbool.h>\nbool b = true;')).toEqual([
      'header:<stdbool.h>',
      'identifier:_Bool',
      'identifier:b',
      'punctuator:=',
      'number:1',
      'punctuator:;',
    ]);
    expect(spell('#include <limits.h>\nCHAR_BIT SCHAR_MAX')).toEqual([
      'header:<limits.h>',
      'number:8',
      'number:127',
    ]);
    expect(spell('#include <stdint.h>\nINT8_MAX')).toEqual(['header:<stdint.h>', 'number:127']);
    expect(spell('#include <stddef.h>\n#include <float.h>\nFLT_RADIX DECIMAL_DIG')).toEqual([
      'header:<stddef.h>',
      'header:<float.h>',
      'number:2',
      'number:21',
    ]);
    expect(spell('#include <string.h>\nNULL')).toEqual([
      'header:<string.h>',
      'punctuator:(',
      'punctuator:(',
      'identifier:void',
      'punctuator:*',
      'punctuator:)',
      'number:0',
      'punctuator:)',
    ]);
    expect(spell('#define H <stdio.h>\n#include H\nEOF')).toEqual([
      'header:<stdio.h>',
      'punctuator:(',
      'punctuator:-',
      'number:1',
      'punctuator:)',
    ]);
  });

  it('reports #define syntax errors and later directives', () => {
    expect(ppError('#define')).toMatchObject({ code: 'syntax.expected_identifier' });
    expect(ppError('#define 123')).toMatchObject({ code: 'syntax.expected_identifier' });
    expect(ppError('#define N+1')?.code).toBe('syntax.define_whitespace');
    expect(ppError('#define A ## 1')?.code).toBe('syntax.invalid_paste');
    expect(ppError('#define A 1 ##')?.code).toBe('syntax.invalid_paste');
    expect(ppError('#define A 1 ## + ## 2\nA')?.code).toBe('syntax.invalid_paste');
    expect(ppError('#define BAD 1 ## +\nBAD')?.code).toBe('syntax.invalid_paste');
    expect(construct('#define F(x) x')).toBe('function_macro');
    expect(construct('#line 10')).toBe('line_directive');
    expect(construct('#pragma once')).toBe('pragma');
  });

  it('supports #undef for user and header macros and rejects malformed #undef', () => {
    expect(spell('#define N 1\nN\n#undef N\nN\n#define N 2\nN')).toEqual([
      'number:1',
      'identifier:N',
      'number:2',
    ]);
    // Undefining an undefined macro is a no-op.
    expect(spell('#undef NEVER_DEFINED\nint x;')).toEqual([
      'identifier:int',
      'identifier:x',
      'punctuator:;',
    ]);
    // Standard header macro can be undefined and redefined.
    expect(spell('#include <stdio.h>\n#undef EOF\n#define EOF 99\nEOF')).toEqual([
      'header:<stdio.h>',
      'number:99',
    ]);
    expect(ppError('#undef')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#undef 123')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#undef defined')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#undef N extra')?.code).toBe('syntax.extra_tokens');
    expect(ppError('#define defined 1')?.code).toBe('syntax.expected_identifier');
  });

  it('evaluates #if, #ifdef, #ifndef, #elif, #else, #endif, and defined', () => {
    expect(
      spell(
        [
          '#define A 1',
          '#ifdef A',
          'a_yes',
          '#else',
          'a_no',
          '#endif',
          '#ifndef B',
          'b_missing',
          '#endif',
          '#if 0',
          '#error must_not_run',
          '#pragma ignored',
          '#define F(x) x',
          'bad @ "unterminated',
          '#elif defined(B)',
          'b_yes',
          '#elif defined A && A == 1',
          'a_eq_1',
          '#elif 1 / 0',
          'dead_elif',
          '#else',
          'fallback',
          '#endif',
        ].join('\n'),
      ),
    ).toEqual(['identifier:a_yes', 'identifier:b_missing', 'identifier:a_eq_1']);

    // Nested conditionals inside inactive branches are tracked without evaluating them.
    expect(
      spell(
        [
          '#if 0',
          '#if 1 / 0',
          'inner1',
          '#elif foo bar',
          'inner2',
          '#else',
          'inner3',
          '#endif',
          '#else',
          'outer_else',
          '#endif',
        ].join('\n'),
      ),
    ).toEqual(['identifier:outer_else']);

    // Unknown identifiers evaluate to 0; hide-sets prevent self-recursion in #if.
    expect(spell('#if UNKNOWN == 0\nok1\n#endif\n#define R R + 1\n#if R\nok2\n#endif')).toEqual([
      'identifier:ok1',
      'identifier:ok2',
    ]);
    // Header-guard style and character constants.
    expect(spell("#if 'A' == 65\nchar_ok\n#endif")).toEqual(['identifier:char_ok']);
    // 64-bit signed/unsigned rules and ternary usual arithmetic conversions.
    expect(
      spell(
        [
          '#if -0x80000000 < 0',
          's',
          '#endif',
          '#if -0x80000000U > 0',
          'u',
          '#endif',
          '#if -0x8000000000000000 > 0',
          'big',
          '#endif',
          '#if (1 ? -1 : 1U) > 0',
          'tern',
          '#endif',
        ].join('\n'),
      ),
    ).toEqual(['identifier:s', 'identifier:u', 'identifier:big', 'identifier:tern']);
    // Short-circuiting skips division by zero and overflow in unevaluated operands.
    expect(
      spell(
        [
          '#if 0 && (1 / 0)',
          'no',
          '#else',
          'sc1',
          '#endif',
          '#if 1 || (9223372036854775807 + 1)',
          'sc2',
          '#endif',
          '#if 1 ? 1 : (1 / 0)',
          'sc3',
          '#endif',
        ].join('\n'),
      ),
    ).toEqual(['identifier:sc1', 'identifier:sc2', 'identifier:sc3']);
  });

  it('reports conditional directive and #if expression diagnostics and limits', () => {
    expect(ppError('#if 1\nint x;')).toEqual({
      code: 'syntax.unterminated_conditional',
      args: {},
      range: { file: 'main.c', start: { line: 1, column: 1 }, end: { line: 1, column: 4 } },
    });
    expect(ppError('#endif')).toEqual({
      code: 'syntax.unexpected_directive',
      args: { directive: 'endif' },
      range: { file: 'main.c', start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
    });
    expect(ppError('#else')?.code).toBe('syntax.unexpected_directive');
    expect(ppError('#elif 1')?.code).toBe('syntax.unexpected_directive');
    expect(ppError('#if 1\n#else\n#else\n#endif')?.code).toBe('syntax.unexpected_directive');
    expect(ppError('#if 1\n#else\n#elif 1\n#endif')?.code).toBe('syntax.unexpected_directive');
    expect(ppError('#if 1\n#else extra\n#endif')?.code).toBe('syntax.extra_tokens');
    expect(ppError('#if 1\n#endif extra')?.code).toBe('syntax.extra_tokens');
    expect(ppError('#ifdef')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#ifdef 123')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#ifdef A B')?.code).toBe('syntax.extra_tokens');
    expect(ppError('#if\n#endif')?.code).toBe('syntax.expected_expression');
    expect(ppError('#define EMPTY\n#if EMPTY\n#endif')?.code).toBe('syntax.expected_expression');
    expect(ppError('#if defined\n#endif')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#if defined(1)\n#endif')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#if defined(A\n#endif')?.code).toBe('syntax.expected_token');
    expect(ppError('#if 1, 2\n#endif')?.code).toBe('type.not_constant');
    expect(ppError('#if (1, 2)\n#endif')?.code).toBe('type.not_constant');
    expect(ppError('#if 1 / 0\n#endif')?.code).toBe('type.not_constant');
    expect(ppError('#if 1 % 0\n#endif')?.code).toBe('type.not_constant');
    expect(ppError('#if 9223372036854775807 + 1\n#endif')?.code).toBe('type.constant_overflow');
    expect(ppError('#if (-9223372036854775807 - 1) / -1\n#endif')?.code).toBe(
      'type.constant_overflow',
    );
    expect(ppError('#if -(-9223372036854775807 - 1)\n#endif')?.code).toBe('type.constant_overflow');
    expect(ppError('#if 1 << 64\n#endif')?.code).toBe('type.constant_overflow');
    expect(ppError('#if (-1) << 1\n#endif')?.code).toBe('type.constant_overflow');
    expect(ppError('#if 1.5\n#endif')?.code).toBe('type.expected_integer');
    expect(ppError('#if "hi"\n#endif')?.code).toBe('type.expected_integer');
    expect(ppError('#if 1 2\n#endif')?.code).toBe('syntax.extra_tokens');
    expect(ppError('#if (1\n#endif')?.code).toBe('syntax.expected_token');
    expect(ppError('#if 1 ? 2\n#endif')?.code).toBe('syntax.expected_token');
    // Nesting limit applies to both conditional directives and #if expressions.
    expect(ppError('#if 1\n#if 1\n#if 1\n#endif\n#endif\n#endif', 1000, 2)).toMatchObject({
      code: 'limit.nesting',
      args: { limit: 2 },
    });
    expect(ppError('#if (((1)))\n#endif', 1000, 2)).toMatchObject({
      code: 'limit.nesting',
      args: { limit: 2 },
    });
    // Step budget stops runaway #if evaluation.
    expect(ppError('#if 1 + 1 + 1 + 1 + 1 + 1 + 1\n#endif', 10)?.code).toBe('limit.steps');
  });

  it('answers _Pragma as a pragma, over the whole operator', () => {
    expect(ppError('_Pragma("once") int x;')).toMatchObject({
      args: { construct: 'pragma' },
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 16 } },
    });
    expect(ppError('_Pragma x')?.range?.end.column).toBe(8);
    // Only the tokens that match are read: the unterminated comment is never reached.
    expect(ppError('_Pragma x /*')?.code).toBe('unsupported.construct');
  });

  it('reports directives C11 does not have', () => {
    expect(ppError('#warning hi')).toEqual({
      code: 'syntax.invalid_directive',
      args: { directive: 'warning' },
      range: { file: 'main.c', start: { line: 1, column: 2 }, end: { line: 1, column: 9 } },
    });
    expect(ppError('# 12 "main.c"')?.args).toEqual({ directive: '12' });
    expect(ppError('#include_next <stdio.h>')?.code).toBe('syntax.invalid_directive');
  });

  it('allows only spaces and tabs inside a directive', () => {
    expect(ppError('#\finclude <stdio.h>')).toMatchObject({
      code: 'syntax.directive_whitespace',
      range: { start: { line: 1, column: 3 } },
    });
    expect(ppError('#include\v<stdio.h>')?.code).toBe('syntax.directive_whitespace');
    expect(ppError('#error a\fb')?.code).toBe('syntax.directive_whitespace');
    expect(spell('\f#include <stdio.h>\n\fx')).toEqual(['header:<stdio.h>', 'identifier:x']);
    expect(spell('#include <stdio.h>\f')).toEqual(['header:<stdio.h>']);
    expect(ppError('#warning a\fb')?.code).toBe('syntax.invalid_directive');
  });

  it('runs a directive only at the start of a line', () => {
    expect(spell('x #include <stdio.h>')).toEqual([
      'identifier:x',
      'punctuator:#',
      'identifier:include',
      'punctuator:<',
      'identifier:stdio',
      'punctuator:.',
      'identifier:h',
      'punctuator:>',
    ]);
  });
});
