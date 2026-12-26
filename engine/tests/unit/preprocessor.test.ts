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

  it('includes local headers with include stack, guards, fallback, and per-file checks', () => {
    const runFiles = (
      entryText: string,
      extras: Readonly<Record<string, string>>,
      options?: { budget?: number; includeDepth?: number },
    ): PPToken[] => {
      const steps = new Steps(options?.budget ?? 10_000);
      const entry = new SourceFile('main.c', entryText);
      const files = [
        entry,
        ...Object.entries(extras).map(([name, text]) => new SourceFile(name, text)),
      ];
      const pp = new Preprocessor(new Lexer(entry, steps), steps, {
        files,
        ...(options?.includeDepth !== undefined && { includeDepth: options.includeDepth }),
      });
      const tokens: PPToken[] = [];
      for (let token = pp.next(); token.kind !== 'eof'; token = pp.next()) tokens.push(token);
      return tokens;
    };
    const errorFiles = (
      entryText: string,
      extras: Readonly<Record<string, string>>,
      options?: { budget?: number; includeDepth?: number },
    ): Diagnostic | undefined => {
      try {
        runFiles(entryText, extras, options);
      } catch (error) {
        if (error instanceof DiagnosticError) return error.diagnostic;
        throw error;
      }
      return undefined;
    };
    const spellFiles = (entryText: string, extras: Readonly<Record<string, string>>): string[] =>
      runFiles(entryText, extras).map((t) => `${t.kind}:${t.text}`);

    // Diamond include with `#ifndef` header guards and EOF without trailing newline.
    expect(
      spellFiles('#include "a.h"\n#include "b.h"\nVALUE', {
        'base.h': '#ifndef BASE_H\n#define BASE_H\n#define VALUE 42\n#endif',
        'a.h': '#include "base.h"',
        'b.h': '#include "base.h"',
      }),
    ).toEqual(['number:42']);

    // Macro-expanded quoted `#include`.
    expect(
      spellFiles('#define HDR "defs.h"\n#include HDR\nX', {
        'defs.h': '#define X 9',
      }),
    ).toEqual(['number:9']);

    // `__FILE__` and `__LINE__` switch inside included headers and restore afterward.
    expect(
      spellFiles('__FILE__ __LINE__\n#include "loc.h"\n__FILE__ __LINE__', {
        'loc.h': '\n__FILE__ __LINE__',
      }),
    ).toEqual([
      'string:"main.c"',
      'number:1',
      'string:"loc.h"',
      'number:2',
      'string:"main.c"',
      'number:3',
    ]);

    // Fallback to C11 standard headers when absent; local file wins when present.
    expect(spellFiles('#include "stdio.h"\nEOF', {})).toEqual([
      'header:"stdio.h"',
      'punctuator:(',
      'punctuator:-',
      'number:1',
      'punctuator:)',
    ]);
    expect(spellFiles('#include "stdio.h"\nLOCAL', { 'stdio.h': '#define LOCAL 7' })).toEqual([
      'number:7',
    ]);
    expect(errorFiles('#include "math.h"\n', {})).toEqual({
      code: 'unsupported.header',
      args: { header: '"math.h"' },
      range: { file: 'main.c', start: { line: 1, column: 10 }, end: { line: 1, column: 18 } },
    });

    // Missing header, case mismatch, and path containing `/` report `syntax.missing_header`.
    expect(errorFiles('#include "missing.h"\n', {})).toEqual({
      code: 'syntax.missing_header',
      args: { header: '"missing.h"' },
      range: { file: 'main.c', start: { line: 1, column: 10 }, end: { line: 1, column: 21 } },
    });
    expect(errorFiles('#include "Defs.h"\n', { 'defs.h': 'int a;' })?.code).toBe(
      'syntax.missing_header',
    );
    expect(errorFiles('#include "sub/defs.h"\n', { 'defs.h': 'int a;' })?.code).toBe(
      'syntax.missing_header',
    );

    // Per-file conditionals: header cannot leave `#if` open or close caller's `#if`.
    expect(errorFiles('#include "open.h"\n#endif\n', { 'open.h': '#if 1\nint x;' })).toMatchObject({
      code: 'syntax.unterminated_conditional',
      range: { file: 'open.h', start: { line: 1, column: 1 }, end: { line: 1, column: 4 } },
    });
    expect(
      errorFiles('#if 1\n#include "close.h"\n#endif\n', { 'close.h': '#endif\n' }),
    ).toMatchObject({
      code: 'syntax.unexpected_directive',
      args: { directive: 'endif' },
      range: { file: 'close.h', start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
    });

    // Skipped `#include` inside `#if 0` is ignored.
    expect(spellFiles('#if 0\n#include "missing.h"\n#endif\nok', {})).toEqual(['identifier:ok']);

    // Cyclic includes stop at `limit.include_depth` (both custom and default 200).
    expect(
      errorFiles('#include "loop.h"\n', { 'loop.h': '#include "loop.h"\n' }, { includeDepth: 3 }),
    ).toMatchObject({
      code: 'limit.include_depth',
      args: { limit: 3 },
      range: { file: 'loop.h' },
    });
    expect(errorFiles('#include "loop.h"\n', { 'loop.h': '#include "loop.h"\n' })).toMatchObject({
      code: 'limit.include_depth',
      args: { limit: 200 },
      range: { file: 'loop.h' },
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
    expect(construct('#line 10')).toBe('line_directive');
    expect(construct('#pragma once')).toBe('pragma');
  });

  it('expands function-like macros, #, ##, placemarkers, variadics, and hide-sets', () => {
    // 0-arg, multi-arg, empty arg, multi-line invocation, and name without `(`.
    expect(spell('#define Z() 7\n#define F(a, b) (a)+(b)\nZ() Z( ) F(1,\n2) F(,3) F')).toEqual([
      'number:7',
      'number:7',
      'punctuator:(',
      'number:1',
      'punctuator:)',
      'punctuator:+',
      'punctuator:(',
      'number:2',
      'punctuator:)',
      'punctuator:(',
      'punctuator:)',
      'punctuator:+',
      'punctuator:(',
      'number:3',
      'punctuator:)',
      'identifier:F',
    ]);
    // Stringizing (#) normalizes spaces, escapes strings/chars, and accepts empty args / __VA_ARGS__.
    expect(spell('#define S(x) #x\nS(a   "b"  \'c\') S()')).toEqual([
      'string:"a \\"b\\" \'c\'"',
      'string:""',
    ]);
    expect(spell('#define SV(...) #__VA_ARGS__\nSV(1,  2) SV()')).toEqual([
      'string:"1, 2"',
      'string:""',
    ]);
    // Token pasting (##) with placemarkers and multi-token args.
    expect(spell('#define G(a, b) a ## b\nG(x, y) G(, y) G(x, ) G(, )')).toEqual([
      'identifier:xy',
      'identifier:y',
      'identifier:x',
    ]);
    expect(spell('#define P(a, b) a ## b\nP(1 + a, b + 2)')).toEqual([
      'number:1',
      'punctuator:+',
      'identifier:ab',
      'punctuator:+',
      'number:2',
    ]);
    // Variadic macros with fixed params and empty variadic arg.
    expect(spell('#define V(a, ...) [a|__VA_ARGS__]\nV(1, 2, 3) V(9,)')).toEqual([
      'punctuator:[',
      'number:1',
      'punctuator:|',
      'number:2',
      'punctuator:,',
      'number:3',
      'punctuator:]',
      'punctuator:[',
      'number:9',
      'punctuator:|',
      'punctuator:]',
    ]);
    // Hide-sets stop self-recursion and mutual recursion; isolated prescan enables deferred calls.
    expect(spell('#define A(x) A(x)\nA(1)')).toEqual([
      'identifier:A',
      'punctuator:(',
      'number:1',
      'punctuator:)',
    ]);
    expect(
      spell(
        '#define EMPTY\n#define DEFER(x) x EMPTY\n#define EXP(...) __VA_ARGS__\n#define ONE() 1\nEXP(DEFER(ONE)())',
      ),
    ).toEqual(['number:1']);
    // Identical redefinition is allowed; mismatches are rejected.
    expect(spell('#define F(a, b) a+b\n#define F(a, b)  a+b\nF(1,2)')).toEqual([
      'number:1',
      'punctuator:+',
      'number:2',
    ]);
    expect(ppError('#define F(a) a\n#define F(b) b')?.code).toBe('syntax.macro_redefined');
    expect(ppError('#define F 1\n#define F(a) a')?.code).toBe('syntax.macro_redefined');
    expect(ppError('#define F(a) a\n#define F(a, ...) a')?.code).toBe('syntax.macro_redefined');
  });

  it('expands <stdint.h> INT*_C macros and deterministic predefined macros', () => {
    expect(
      spell(
        '#include <stdint.h>\nINT8_C(1) INT64_C(2) UINT32_C(3) UINT64_C(4) INTMAX_C(5) UINTMAX_C(6)',
      ),
    ).toEqual([
      'header:<stdint.h>',
      'number:1',
      'number:2L',
      'number:3U',
      'number:4UL',
      'number:5L',
      'number:6UL',
    ]);
    expect(
      spell(
        '#define L() __LINE__\n__FILE__ __LINE__ __STDC__ __STDC_VERSION__ __STDC_HOSTED__ __DATE__ __TIME__\nL()',
      ),
    ).toEqual([
      'string:"main.c"',
      'number:2',
      'number:1',
      'number:201112L',
      'number:1',
      'identifier:__DATE__',
      'identifier:__TIME__',
      'number:3',
    ]);
    expect(spell('#ifdef __FILE__\nyes\n#endif\n#if defined(__LINE__)\nyes2\n#endif')).toEqual([
      'identifier:yes',
      'identifier:yes2',
    ]);
    expect(ppError('#define __LINE__ 1')?.code).toBe('syntax.macro_redefined');
    expect(ppError('#define __STDC__ 2')?.code).toBe('syntax.macro_redefined');
    expect(ppError('#undef __FILE__')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#undef __STDC__')?.code).toBe('syntax.expected_identifier');
  });

  it('reports function-like macro diagnostics, step limits, and nesting limits', () => {
    expect(ppError('#define F(a, a) a')).toEqual({
      code: 'syntax.duplicate_macro_param',
      args: { name: 'a' },
      range: { file: 'main.c', start: { line: 1, column: 14 }, end: { line: 1, column: 15 } },
    });
    expect(ppError('#define F(a) #b')).toEqual({
      code: 'syntax.invalid_stringify',
      args: {},
      range: { file: 'main.c', start: { line: 1, column: 14 }, end: { line: 1, column: 16 } },
    });
    expect(ppError('#define F(a) #')?.code).toBe('syntax.invalid_stringify');
    expect(ppError('#define F(a, b) a+b\nF(1)')).toEqual({
      code: 'syntax.macro_arg_count',
      args: { name: 'F' },
      range: { file: 'main.c', start: { line: 2, column: 1 }, end: { line: 2, column: 5 } },
    });
    expect(ppError('#define Z() 1\nZ(1)')?.code).toBe('syntax.macro_arg_count');
    expect(ppError('#define V(a, ...) a\nV(1)')?.code).toBe('syntax.macro_arg_count');
    expect(ppError('#define F(a) a\nF(1')?.code).toBe('syntax.unterminated_macro_args');
    expect(ppError('#define F(a')?.code).toBe('syntax.expected_token');
    expect(ppError('#define F(a, ) a')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#define F(..., a) a')?.code).toBe('syntax.expected_token');
    expect(ppError('#define F(__VA_ARGS__) 1')?.code).toBe('syntax.expected_identifier');
    expect(ppError('#define F(a) __VA_ARGS__')?.code).toBe('syntax.expected_identifier');
    // Invalid paste from function-like macro arguments.
    expect(ppError('#define G(a, b) a ## b\nG(1, +)')?.code).toBe('syntax.invalid_paste');
    // Exponential macro expansion hits limit.steps.
    expect(
      ppError(['#define A(x) x x x x', '#define B(x) A(A(A(x)))', 'B(B(1))'].join('\n'), 100)?.code,
    ).toBe('limit.steps');
    // Deeply nested argument prescan hits limit.nesting.
    expect(ppError('#define ID(x) x\nID(ID(ID(ID(1))))', 1000, 2)).toMatchObject({
      code: 'limit.nesting',
      args: { limit: 2 },
    });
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

  it('rejects __VA_ARGS__ in object-like macro replacement lists', () => {
    expect(ppError('#define OBJ __VA_ARGS__\nOBJ')?.code).toBe('syntax.expected_identifier');
  });

  it('charges step budget before allocating pasted and stringized macro text', () => {
    const pasteBomb = [
      '#define P(a, b) a ## b',
      '#define P2(a, b) P(a, b)',
      '#define B0 abcdefgh',
      '#define B1 P2(B0, B0)',
      '#define B2 P2(B1, B1)',
      '#define B3 P2(B2, B2)',
      '#define B4 P2(B3, B3)',
      '#define B5 P2(B4, B4)',
      '#define B6 P2(B5, B5)',
      'B6',
    ].join('\n');
    expect(ppError(pasteBomb, 200)?.code).toBe('limit.steps');

    const stringBomb = ['#define S(x) #x', `S("${'a'.repeat(300)}")`].join('\n');
    expect(ppError(stringBomb, 200)?.code).toBe('limit.steps');
  });

  it('re-evaluates <assert.h> on every include without an include guard and prefers local files', () => {
    const tokens = spell(
      '#include <assert.h>\nassert(a)\n#define NDEBUG\n#include <assert.h>\nassert(a)\n#undef NDEBUG\n#include <assert.h>\nassert(a)',
    );
    const join = tokens.map((t) => t.slice(t.indexOf(':') + 1)).join(' ');
    expect(join).toBe(
      '( ( a ) ? ( void ) 0 : __playground_assert_fail ( "a" ) ) ( ( void ) 0 ) ( ( a ) ? ( void ) 0 : __playground_assert_fail ( "a" ) )',
    );

    const steps = new Steps(10_000);
    const entry = new SourceFile('main.c', '#include "assert.h"\nLOCAL_ASSERT');
    const local = new SourceFile('assert.h', '#define LOCAL_ASSERT 99');
    const pp = new Preprocessor(new Lexer(entry, steps), steps, { files: [entry, local] });
    const out: PPToken[] = [];
    for (let tok = pp.next(); tok.kind !== 'eof'; tok = pp.next()) out.push(tok);
    expect(out.map((t) => `${t.kind}:${t.text}`)).toEqual(['number:99']);
  });
});
