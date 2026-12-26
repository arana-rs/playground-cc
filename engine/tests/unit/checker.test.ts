import { describe, expect, it } from 'vitest';
import { Checker, type FunctionSymbol, type Program } from '../../src/checker';
import { type Diagnostic, DiagnosticError } from '../../src/diagnostic';
import { Lexer } from '../../src/lexer';
import { LIMITS, type Limits } from '../../src/limits';
import { Parser } from '../../src/parser';
import { Preprocessor } from '../../src/preprocessor';
import { SourceFile } from '../../src/source';
import { Steps } from '../../src/steps';
import { TokenStream } from '../../src/tokens';

/** Parses and checks to the end, pausing every `slice` steps. */
function check(
  text: string,
  limits: Partial<Limits> = {},
  slice = Number.POSITIVE_INFINITY,
): { program: Program; steps: Steps; pauses: number } {
  const steps = new Steps(1_000_000);
  const lexer = new Lexer(new SourceFile('main.c', text), steps);
  const parser = new Parser(new TokenStream(new Preprocessor(lexer, steps), steps), steps, 256);
  parser.pauseAt = Number.POSITIVE_INFINITY;
  const parse = parser.parse().next();
  if (!parse.done) throw new Error('the parser paused');
  const checker = new Checker(parse.value, steps, { ...LIMITS, ...limits });
  const run = checker.check();
  let pauses = 0;
  for (;;) {
    checker.pauseAt = steps.used + slice;
    const result = run.next();
    if (result.done) return { program: result.value, steps, pauses };
    pauses++;
  }
}

function checkError(text: string, limits: Partial<Limits> = {}): Diagnostic | undefined {
  try {
    check(text, limits);
  } catch (error) {
    if (error instanceof DiagnosticError) return error.diagnostic;
    throw error;
  }
  return undefined;
}

const main = (body: string) => `int main(void) { ${body} }`;
const code = (text: string) => checkError(text)?.code;
const inMain = (body: string) => code(main(body));
const construct = (text: string) => checkError(text)?.args.construct;

describe('Checker', () => {
  it('accepts a program of 0.1', () => {
    const text = `#include <stdio.h>
#include <stdlib.h>
int fib(int n);
int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
void report(int code) { if (code) exit(EXIT_FAILURE); return; }
int main() {
  int total = 0;
  for (int i = 0; i < 10; i++) {
    switch (i % 3) {
      case 0: total += fib(i); break;
      case 1 + 1: continue;
      default: { int total = 1; putchar('0' + total); }
    }
  }
  report(total < 0);
  printf("%d %s\\n", total, "done");
  puts("bye");
  return 0;
}`;
    const { program } = check(text);
    expect(program.main.name).toBe('main');
    // total, i, and the inner total: slots in declaration order.
    expect(program.main.locals.map((local) => [local.name, local.slot])).toEqual([
      ['total', 0],
      ['i', 1],
      ['total', 2],
    ]);
  });

  it('binds each name to its declaration, inner scopes first', () => {
    const { program } = check(main('int a = 1; { int a = 2; a = 3; } return a;'));
    const body = program.main.definition?.body.items ?? [];
    const outer = body[0];
    const block = body[1];
    const ret = body[2];
    if (outer?.kind !== 'declaration' || block?.kind !== 'block' || ret?.kind !== 'return') {
      throw new Error('unexpected tree');
    }
    const inner = block.items[0];
    const assign = block.items[1];
    if (inner?.kind !== 'declaration' || assign?.kind !== 'expression') throw new Error('tree');
    const target = assign.expression.kind === 'assign' ? assign.expression.target : undefined;
    expect(program.symbols.get(target as object)).toBe(
      program.symbols.get(inner.declarators[0] as object),
    );
    expect(program.symbols.get(ret.value as object)).toBe(
      program.symbols.get(outer.declarators[0] as object),
    );
  });

  it('gives library functions their header declarations and user functions their definitions', () => {
    const { program } = check(
      `#include <stdio.h>\nint twice(int x) { return 2 * x; }\n${main('return putchar(twice(1));')}`,
    );
    const symbols = [...program.symbols.values()].filter(
      (s) => s.kind === 'function',
    ) as FunctionSymbol[];
    expect(symbols.find((s) => s.name === 'putchar')?.library?.name).toBe('putchar');
    expect(symbols.find((s) => s.name === 'twice')?.definition).toBeDefined();
    // A subset function declared by the program, without its header, is the library's too.
    const declared = check(`int putchar(int c);\n${main('return putchar(65);')}`).program;
    const putchar = [...declared.symbols.values()].find(
      (s) => s.name === 'putchar',
    ) as FunctionSymbol;
    expect(putchar.library?.name).toBe('putchar');
    // A definition with a header function's name is the program's, before or after the header.
    for (const text of [
      `#include <stdio.h>\nint putchar(int c) { return c; }\n${main('return putchar(65);')}`,
      `int putchar(int c) { return c; }\n#include <stdio.h>\n${main('return putchar(65);')}`,
    ]) {
      const own = [...check(text).program.symbols.values()].find(
        (s) => s.name === 'putchar',
      ) as FunctionSymbol;
      expect(own.definition).toBeDefined();
      expect(own.library).toBeUndefined();
    }
    expect(
      code(`int putchar(int c) { return c; }\n#include <stdio.h>\n${main('return putchar("a");')}`),
    ).toBe('type.argument_type');
  });

  it('reports names', () => {
    expect(checkError(main('return x;'))).toEqual({
      code: 'name.undeclared',
      args: { name: 'x' },
      range: { file: 'main.c', start: { line: 1, column: 25 }, end: { line: 1, column: 26 } },
    });
    expect(inMain('{ int a; } return a;')).toBe('name.undeclared');
    expect(inMain('printf("x");')).toBe('name.undeclared');
    expect(inMain('int x = x + 1; return later();')).toBe('name.undeclared');
    expect(checkError(main('int a; int a;'))).toMatchObject({
      code: 'name.redefined',
      args: { name: 'a' },
    });
    expect(checkError('int f(int a, int a);\nint main(void) { return 0; }')).toMatchObject({
      code: 'name.redefined',
      args: { name: 'a' },
      range: { start: { line: 1, column: 14 }, end: { line: 1, column: 19 } },
    });
    expect(code('int f(int a, int a) { return a; }\nint main(void) { return 0; }')).toBe(
      'name.redefined',
    );
    expect(code('int f(int a) { int a; return 0; }\nint main(void) { return 0; }')).toBe(
      'name.redefined',
    );
    expect(
      code('int f(void) { return 1; }\nint f(void) { return 2; }\nint main(void) { return 0; }'),
    ).toBe('name.redefined');
    expect(inMain('int f; int f(void);')).toBe('name.redefined');
    expect(code('int f(int) { return 0; }\nint main(void) { return 0; }')).toBe(
      'name.unnamed_parameter',
    );
    expect(checkError(`int helper(void);\n${main('return helper();')}`)).toMatchObject({
      code: 'name.undefined_function',
      args: { name: 'helper' },
      range: { start: { line: 2, column: 25 } },
    });
    expect(code('int helper(void);\nint main(void) { return 0; }')).toBeUndefined();
    expect(checkError('int helper(void) { return 0; }')).toEqual({
      code: 'name.missing_main',
      args: {},
    });
    expect(code('int main(void);')).toBe('name.missing_main');
  });

  it('reports C11 library functions outside the subset, before undeclared names', () => {
    expect(checkError(main('return atoi("x");'))).toMatchObject({
      code: 'unsupported.function',
      args: { name: 'atoi' },
      range: { start: { column: 25 }, end: { column: 29 } },
    });
    expect(inMain('return abs(1);')).toBe('unsupported.function');
    expect(code(`int abs(int);\n${main('return abs(1);')}`)).toBe('unsupported.function');
    // A function the program defines is its own, whatever its name.
    expect(
      code(`int abs(int x) { return x < 0 ? -x : x; }\n${main('return abs(1);')}`),
    ).toBeUndefined();
    expect(code(`int putchar(int c) { return c; }\n${main('return putchar(1);')}`)).toBeUndefined();
    // Only a call: any other use of such a name is an undeclared name.
    expect(inMain('time = 1; return 0;')).toBe('name.undeclared');
    expect(inMain('return abs;')).toBe('name.undeclared');
  });

  it('reports values of the wrong type', () => {
    expect(checkError(main('void x;'))).toMatchObject({
      code: 'type.void_object',
      args: { name: 'x' },
    });
    const voidFn = 'void f(void) { }\n';
    expect(code(`${voidFn}${main('return f();')}`)).toBe('type.void_value');
    expect(code(`${voidFn}${main('int x = f() + 1;')}`)).toBe('type.void_value');
    expect(code(`${voidFn}${main('if (f()) ;')}`)).toBe('type.void_value');
    expect(code(`${voidFn}${main('return 1 ? f() : 2;')}`)).toBe('type.void_value');
    expect(code(`${voidFn}${main('1 ? f() : f(); f(), 1; return 0;')}`)).toBeUndefined();
    expect(inMain('1 = 2;')).toBe('type.not_assignable');
    expect(inMain('int a; a + 1 = 2;')).toBe('type.not_assignable');
    expect(inMain('5++;')).toBe('type.not_assignable');
    // The target is checked as an expression first.
    expect(inMain('"a" = 1;')).toBe('type.not_assignable');
    expect(inMain('atoi("a") = 1;')).toBe('unsupported.function');
    expect(code(`int g(void);\n${main('g = 1;')}`)).toBe('type.not_assignable');
    expect(inMain('int a; a();')).toBe('type.not_callable');
    expect(code(`int g(void);\n${main('return g()();')}`)).toBe('type.not_callable');
  });

  it('checks calls against their declarations', () => {
    const two = 'int add(int a, int b) { return a + b; }\n';
    expect(checkError(`${two}${main('return add(1);')}`)).toMatchObject({
      code: 'type.too_few_arguments',
      args: { function: 'add' },
    });
    expect(checkError(`${two}${main('return add(1, 2, 3);')}`)).toMatchObject({
      code: 'type.too_many_arguments',
      args: { function: 'add' },
      range: { start: { line: 2, column: 35 } },
    });
    // `()` means no parameters.
    expect(code(`int f() { return 0; }\n${main('return f(1);')}`)).toBe('type.too_many_arguments');
    expect(code(`#include <stdio.h>\n${main('printf();')}`)).toBe('type.too_few_arguments');
    expect(checkError(`#include <stdio.h>\n${main('puts(5);')}`)).toMatchObject({
      code: 'type.argument_type',
      args: { function: 'puts', position: 1 },
    });
    expect(code(`#include <stdio.h>\n${main('putchar("a");')}`)).toBe('type.argument_type');
    expect(code(`#include <stdlib.h>\n${main('exit("1");')}`)).toBe('type.argument_type');
    expect(code(`#include <stdio.h>\n${main('puts(0);')}`)).toBeUndefined();
    expect(
      code(`#include <stdio.h>\n${main('printf("%d %s", 1, "x"); return 0;')}`),
    ).toBeUndefined();
  });

  it('checks string literals as char arrays and pointers', () => {
    expect(checkError(main('int x = "a";'))).toMatchObject({
      code: 'type.incompatible_types',
      args: { from: 'char *', to: 'int' },
    });
    expect(code(`int f(int x);\n${main('return f("a");')}`)).toBe('type.argument_type');
    expect(code(`#include <stdio.h>\n${main('puts(1 ? "a" : "b");')}`)).toBeUndefined();
    expect(
      code(`#include <stdio.h>\n${main('printf("%s", 1 ? "a" : "b"); return 0;')}`),
    ).toBeUndefined();
    expect(code(`int f(int, ...);\n${main('return f(1, "a");')}`)).toBe('name.undefined_function');
  });

  it('checks function pointers, casts, variadic rejections, and cross-TU compatibility', () => {
    expect(checkError(`int g(void);\n${main('int x = g;')}`)).toMatchObject({
      code: 'type.incompatible_types',
      args: { from: 'int (*)(void)', to: 'int' },
    });
    expect(construct(`#include <stdio.h>\n${main('return printf == 0;')}`)).toBe(
      'variadic_function',
    );
    expect(construct(`#include <stdio.h>\n${main('return &printf == 0;')}`)).toBe(
      'variadic_function',
    );
    expect(construct(main('int (*fp)(const char *, ...);'))).toBe('variadic_function');
    expect(construct('typedef int (*VFn)(int, ...);')).toBe('variadic_function');

    // Object <-> function pointer casts and assignments are rejected; NULL is allowed.
    expect(checkError(`int g(void) { return 0; }\n${main('void *p = (void *)g;')}`)?.code).toBe(
      'type.incompatible_types',
    );
    expect(
      checkError(
        `int g(void) { return 0; }\n${main('void *p = 0; int (*fp)(void) = (int (*)(void))p;')}`,
      )?.code,
    ).toBe('type.incompatible_types');
    expect(
      checkError(`int g(void) { return 0; }\n${main('void *p = 0; return p == g;')}`)?.code,
    ).toBe('type.incompatible_types');
    expect(
      checkError(
        `#include <stddef.h>\nint g(void) { return 0; }\n${main('int (*fp)(void) = NULL; return fp == g;')}`,
      ),
    ).toBeUndefined();
    expect(
      checkError(`int g(void) { return 0; }\n${main('return (int (*)(int))g != 0;')}`),
    ).toBeUndefined();
    expect(
      checkError(
        `#include <stdint.h>\nint g(void) { return 0; }\n${main('uintptr_t u = (uintptr_t)g; return u == 0;')}`,
      ),
    ).toBeUndefined();

    // Pointer arithmetic, relational comparisons, subscripting, and assigning *fp are invalid.
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; fp + 1;')}`)?.code,
    ).toBe('type.invalid_operands');
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; fp++;')}`)?.code,
    ).toBe('type.invalid_operands');
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; return fp < g;')}`)?.code,
    ).toBe('type.invalid_operands');
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; return fp[0]();')}`)
        ?.code,
    ).toBe('type.invalid_operands');
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; *fp = g;')}`)?.code,
    ).toBe('type.not_assignable');
    expect(
      checkError(`int g(void) { return 0; }\n${main('int (*fp)(void) = g; return sizeof(*fp);')}`)
        ?.code,
    ).toBe('type.invalid_sizeof');
    expect(
      checkError(`typedef int Fn(void);\nstruct S { Fn f; };\n${main('return 0;')}`)?.code,
    ).toBe('type.function_member');
    expect(
      checkError(
        `typedef int Fn(int);\nFn f;\nint f(int x) { return x; }\n${main('return f(1);')}`,
      ),
    ).toBeUndefined();
    expect(checkError(`int g(int);\n${main('int (*fp)(int) = g; return fp(1);')}`)?.code).toBe(
      'name.undefined_function',
    );
    expect(
      checkError(`static int g(int);\n${main('int (*fp)(int) = g; return fp(1);')}`)?.code,
    ).toBe('name.undefined_function');
  });

  it('checks returns', () => {
    expect(checkError('void f(void) { return 1; }\nint main(void) { return 0; }')).toMatchObject({
      code: 'type.return_value_in_void',
      args: { function: 'f' },
    });
    expect(
      code('void f(void) { }\nvoid g(void) { return f(); }\nint main(void) { return 0; }'),
    ).toBe('type.return_value_in_void');
    expect(checkError('int f(void) { return; }\nint main(void) { return 0; }')).toMatchObject({
      code: 'type.missing_return_value',
      args: { function: 'f' },
    });
  });

  it('checks declarations and declarators', () => {
    expect(checkError('int f(void);\nvoid f(void);\nint main(void) { return 0; }')).toMatchObject({
      code: 'type.conflicting_types',
      args: { name: 'f' },
      range: { start: { line: 2, column: 6 } },
    });
    expect(code('int f();\nint f(int a);\nint main(void) { return 0; }')).toBe(
      'type.conflicting_types',
    );
    expect(code('int puts(int c);\n#include <stdio.h>\nint main(void) { return 0; }')).toBe(
      'type.conflicting_types',
    );
    expect(
      code('int f(int a);\nint f(int b) { return b; }\nint main(void) { return 0; }'),
    ).toBeUndefined();
    expect(code('int f(void x);\nint main(void) { return 0; }')).toBe(
      'type.invalid_void_parameter',
    );
    expect(code('int f(int a, void);\nint main(void) { return 0; }')).toBe(
      'type.invalid_void_parameter',
    );
    expect(checkError('int f(void)(void);\nint main(void) { return 0; }')).toMatchObject({
      code: 'type.function_returning_function',
      args: { name: 'f' },
    });
    expect(inMain('int f(void) = 1;')).toBe('type.invalid_initializer');
    expect(inMain('int x = {1, 2};')).toBe('type.invalid_initializer');
    expect(inMain('int x = {{1}};')).toBe('type.invalid_initializer');
    expect(inMain('int x = {1}; return x;')).toBeUndefined();
    expect(inMain('for (int f(void);;) ;')).toBe('syntax.for_declaration');
  });

  it('accepts the main forms of 0.3', () => {
    expect(code('int main() { return 0; }')).toBeUndefined();
    expect(code('int main(int argc, char *argv[]) { return argc + (argv != 0); }')).toBeUndefined();
    expect(code('int main(int argc, char **argv) { return argc + (argv != 0); }')).toBeUndefined();
    expect(checkError('void main(void) { }')).toMatchObject({
      code: 'type.invalid_main',
      range: { start: { column: 1 }, end: { column: 16 } },
    });
    expect(code('int main(int argc) { return argc; }')).toBe('type.invalid_main');
    expect(code('int main(int argc, const char **argv) { return argc; }')).toBe(
      'type.invalid_main',
    );
    expect(code('int main(int, ...);\nint main(void) { return 0; }')).toBe('type.invalid_main');
  });

  it('checks break, continue, case and default', () => {
    expect(inMain('break;')).toBe('syntax.break_outside_loop');
    expect(inMain('continue;')).toBe('syntax.continue_outside_loop');
    expect(inMain('switch (1) { continue; }')).toBe('syntax.continue_outside_loop');
    expect(inMain('while (1) { switch (1) { case 1: continue; } }')).toBeUndefined();
    expect(inMain('switch (1) { case 1: break; }')).toBeUndefined();
    expect(inMain('case 1: ;')).toBe('syntax.case_outside_switch');
    expect(inMain('default: ;')).toBe('syntax.case_outside_switch');
    // A case inside a loop inside a switch belongs to the switch.
    expect(inMain('switch (1) { while (0) { case 1: ; } }')).toBeUndefined();
    expect(inMain('switch (1) { default: ; default: ; }')).toBe('syntax.duplicate_default');
    expect(inMain('switch (1) { case 1: switch (2) { default: ; } default: ; }')).toBeUndefined();
  });

  it('evaluates case labels as integer constant expressions', () => {
    expect(checkError(main('switch (1) { case 1: case 2 - 1: ; }'))).toMatchObject({
      code: 'type.duplicate_case',
      args: { value: 1 },
    });
    expect(
      inMain("switch (1) { case 'a': case 97 + 1: case -1: case !0 + 5: case 1 ? 7 : 1 / 0: ; }"),
    ).toBeUndefined();
    expect(inMain('int x; switch (1) { case x: ; }')).toBe('type.not_constant');
    expect(inMain('switch (1) { case 1 / 0: ; }')).toBe('type.not_constant');
    expect(inMain('switch (1) { case (1, 2): ; }')).toBe('type.not_constant');
    expect(inMain('switch (1) { case 2147483647 + 1: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1) { case -2147483647 - 1: ; }')).toBeUndefined();
    expect(inMain('switch (1) { case (-2147483647 - 1) / -1: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1) { case 65536 * 65536: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1) { case 0 && 1 / 0: ; }')).toBeUndefined();
    expect(inMain('int x; switch (1) { case 0 && x: case 1 || x: ; }')).toBeUndefined();
    expect(inMain('switch (1) { case (-2147483647 - 1) % -1: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1) { case -(-2147483647 - 1): ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1) { case 1 % 0: ; }')).toBe('type.not_constant');
    expect(inMain('switch (1) { case 1 || 1 / 0: ; }')).toBeUndefined();
    // `0 / -1` is 0, not -0.
    expect(checkError(main('switch (0) { case 0: case 0 / -1: ; }'))?.args).toEqual({ value: 0 });
    // An operand, evaluated or not, is still checked as an expression.
    expect(inMain('switch (1) { case 0 && y: ; }')).toBe('name.undeclared');
    expect(inMain('switch (1) { case 1 || (1 = 2): ; }')).toBe('type.not_assignable');
    expect(inMain('switch (1) { case 1 ? 2 : "a": ; }')).toBe('type.incompatible_types');
    expect(inMain('switch (1) { case "a": ; }')).toBe('type.expected_integer');
    expect(code(`void v(void) {}\n${main('switch (1) { case 0 ? v() : 3: ; }')}`)).toBe(
      'type.void_value',
    );
    expect(inMain('switch (1) { case atoi("a"): ; }')).toBe('unsupported.function');
  });

  it('adds up string literals, globals, and static locals as static data', () => {
    const text = `#include <stdio.h>\n${main('puts("abc"); puts("de"); return 0;')}`;
    // "abc" and "de" with their NULs: 7 bytes.
    expect(checkError(text, { staticData: 7 })).toBeUndefined();
    expect(checkError(text, { staticData: 6 })).toEqual({
      code: 'limit.static_data',
      args: { limit: 6 },
    });
    const statics =
      'long g; int g2; int g2 = 1;\nint main(void) { static double s = 1.5; static char c; return 0; }';
    // 8 (long) + 4 (int, not double-counted) + 8 (double) + 1 (char) = 21 bytes.
    expect(checkError(statics, { staticData: 21 })).toBeUndefined();
    expect(checkError(statics, { staticData: 20 })?.code).toBe('limit.static_data');
  });

  it('checks globals, static, const, header typedefs, _Static_assert, sizeof, and 0.2 expressions', () => {
    // Globals and tentative definitions.
    expect(code('int g; int g = 4; int g; int main(void) { return g; }')).toBeUndefined();
    expect(code('static int g = 1; static int g; int main(void) { return g; }')).toBeUndefined();
    expect(code('int g = 1; int g = 2; int main(void) { return g; }')).toBe('name.redefined');
    expect(code('int g; long g; int main(void) { return 0; }')).toBe('type.conflicting_types');
    expect(code('int g; const int g; int main(void) { return 0; }')).toBe('type.conflicting_types');
    expect(code('static int g; int g; int main(void) { return 0; }')).toBe(
      'syntax.invalid_storage_class',
    );
    expect(code('int g; static int g; int main(void) { return 0; }')).toBe(
      'syntax.invalid_storage_class',
    );
    expect(
      code('static int f(void); int f(void) { return 1; } int main(void) { return f(); }'),
    ).toBeUndefined();
    expect(
      code('int f(void); static int f(void) { return 1; } int main(void) { return f(); }'),
    ).toBe('syntax.invalid_storage_class');
    expect(code('static int main(void) { return 0; }')).toBe('syntax.invalid_storage_class');
    expect(inMain('static int f(void);')).toBe('syntax.invalid_storage_class');
    expect(inMain('int x = 1; static int y = x;')).toBe('type.not_constant');
    expect(code('int g = (int)(1.0 / 0.0); int main(void) { return 0; }')).toBe(
      'type.constant_overflow',
    );
    expect(
      code('double g = 1.5 + 2.5; int n = (int)(1.5 + 1.5); int main(void) { return n; }'),
    ).toBeUndefined();

    // const checks.
    expect(checkError(main('const int x = 1; x = 2;'))).toMatchObject({
      code: 'type.const_assign',
      args: { name: 'x' },
    });
    expect(inMain('const int x = 1; x++;')).toBe('type.const_assign');
    expect(inMain('int y = 3; const int x = y + 1; return x;')).toBeUndefined();
    expect(
      code('int f(const int x); int f(int x) { return x; } int main(void) { return f(1); }'),
    ).toBeUndefined();
    expect(code('int f(const int x) { x = 2; return x; } int main(void) { return f(1); }')).toBe(
      'type.const_assign',
    );

    // Header typedefs and shadowing.
    expect(
      code(
        '#include <stddef.h>\n#include <stdint.h>\nsize_t f(int64_t x) { return (size_t)x; }\nint main(void) { return (int)f(1); }',
      ),
    ).toBeUndefined();
    expect(code('#include <stddef.h>\nint size_t = 1; int main(void) { return size_t; }')).toBe(
      'name.redefined',
    );
    expect(
      code('#include <stddef.h>\nint main(void) { int size_t = 5; return size_t; }'),
    ).toBeUndefined();

    // sizeof, _Alignof, _Static_assert, and type.expected_integer.
    expect(
      code(
        '_Static_assert(sizeof(long) == 8 && _Alignof(double) == 8, "lp64"); int main(void) { return 0; }',
      ),
    ).toBeUndefined();
    expect(
      checkError('_Static_assert(1 - 1, "bad size"); int main(void) { return 0; }'),
    ).toMatchObject({
      code: 'type.static_assert',
      args: { message: 'bad size' },
    });
    expect(inMain('_Static_assert(1.0, "float");')).toBe('type.expected_integer');
    expect(inMain('int x = 1; _Static_assert(x, "var");')).toBe('type.not_constant');
    expect(checkError(main('return (int)sizeof(void);'))).toMatchObject({
      code: 'type.invalid_sizeof',
      args: { operator: 'sizeof' },
    });
    expect(code(`void v(void) {}\n${main('return (int)sizeof(v());')}`)).toBe(
      'type.invalid_sizeof',
    );
    expect(code(`int f(void) { return 1; }\n${main('return (int)sizeof f;')}`)).toBe(
      'type.invalid_sizeof',
    );
    expect(checkError(main('return (int)_Alignof(void);'))).toMatchObject({
      code: 'type.invalid_sizeof',
      args: { operator: '_Alignof' },
    });
    expect(inMain('return (int)sizeof("a");')).toBeUndefined();
    expect(inMain('int x = 1; (void)x; return 0;')).toBeUndefined();

    // Integer-only operations and 64-bit / float constant expressions.
    for (const expr of [
      '1.5 % 2',
      '~1.5',
      '1.5 & 1',
      '1 | 2.0',
      '1 ^ 2.0',
      '1.0 << 1',
      '1 >> 1.0',
    ]) {
      expect(inMain(`double x = ${expr};`)).toBe('type.expected_integer');
    }
    expect(inMain('double x = 1.0; x &= 1;')).toBe('type.expected_integer');
    expect(inMain('int x = 1; x <<= 1.0;')).toBe('type.expected_integer');
    expect(inMain('switch (1.0) { default: ; }')).toBe('type.expected_integer');
    expect(inMain('switch (1) { case 1.0: ; }')).toBe('type.expected_integer');
    expect(inMain('switch (1U) { case -1: case 4294967295U: ; }')).toBe('type.duplicate_case');
    expect(inMain('switch (1) { case (int)1.5: ; }')).toBeUndefined();
    expect(inMain('switch (1) { case (int)-1.5: ; }')).toBe('type.not_constant');
    expect(inMain('switch (1) { case 1 << 31: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1L) { case 1L << 63: ; }')).toBe('type.constant_overflow');
    expect(inMain('switch (1U) { case 1U << 31: ; }')).toBeUndefined();
    expect(inMain('switch (1L) { case 9223372036854775807L + 1L: ; }')).toBe(
      'type.constant_overflow',
    );
  });

  it('checks phase 0.3 arrays, pointers, initializers, and pointer constraints', () => {
    expect(inMain('int x = 1; return *x;')).toBe('type.not_pointer');
    expect(inMain('int x = 1; return x[0];')).toBe('type.not_pointer');
    expect(inMain('int a[3]; return a[1.5];')).toBe('type.expected_integer');
    expect(inMain('return &(1 + 2);')).toBe('type.not_addressable');
    expect(inMain('int a[];')).toBe('type.incomplete_type');
    expect(inMain('void *p = 0; return *(int *)p;')).toBeUndefined();
    expect(inMain('void *p = 0; *p;')).toBe('type.incomplete_type');
    expect(inMain('void *p = 0; p + 1;')).toBe('type.incomplete_type');
    expect(inMain('int a[-1];')).toBe('type.invalid_array_size');
    expect(construct(main('int a[0];'))).toBe('extension');
    expect(construct(main('int n = 2; int a[n];'))).toBe('vla');
    expect(inMain('void a[3];')).toBe('type.invalid_array_element');
    expect(inMain('int a[2][];')).toBe('type.invalid_array_element');
    expect(code('int f(void)[3]; int main(void) { return 0; }')).toBe(
      'type.function_returning_array',
    );
    expect(inMain('int a[2]; int b[2]; a = b;')).toBe('type.not_assignable');
    expect(inMain('const int a[2] = {1, 2}; a[0] = 3;')).toBe('type.const_assign');
    expect(inMain('const int *p = 0; *p = 1;')).toBe('type.const_assign');
    expect(inMain('int a[2] = {1, 2, 3};')).toBe('type.invalid_initializer');
    expect(inMain('char s[3] = "abcd";')).toBe('type.invalid_initializer');
    expect(inMain('char s[3] = "abc"; return s[2];')).toBeUndefined();
    expect(inMain('int a[2][2] = {1, 2, 3}; return a[1][1];')).toBeUndefined();
    expect(inMain('int *p = 1;')).toBe('type.incompatible_types');
    expect(inMain('const int x = 1; int *p = &x;')).toBe('type.incompatible_types');
    expect(inMain('int x = 1; int *p = &x; char *q = p;')).toBe('type.incompatible_types');
    expect(inMain('int x = 1; int *p = &x; void *v = p; return p < v;')).toBe(
      'type.incompatible_types',
    );
    expect(inMain('int x = 1; int *p = &x; return p == (void *)0;')).toBeUndefined();
    expect(inMain('int x = 1; int *p = &x; return -p;')).toBe('type.invalid_operands');
    expect(inMain('int x = 1; int *p = &x; p + p;')).toBe('type.invalid_operands');
    expect(inMain('int x = 1; int *p = &x; p * 2;')).toBe('type.invalid_operands');
    expect(construct(main('int x = 1; int *p = (int *)x;'))).toBe('integer_to_pointer');
    expect(inMain('int *p = (int *)1.5;')).toBe('type.incompatible_types');
    expect(code('int a[]; int a[3] = {1, 2, 3}; int main(void) { return a[0]; }')).toBeUndefined();
    expect(
      code(
        'int a[3]; int a[] = {1, 2}; int main(void) { _Static_assert(sizeof a == 12, "sz"); return 0; }',
      ),
    ).toBeUndefined();
    expect(code('static int a[]; int main(void) { return 0; }')).toBe('type.incomplete_type');
    expect(
      code('int a[3] = {1, 2, 3}; int *p = a + 1; int main(void) { return *p; }'),
    ).toBeUndefined();
  });

  it('checks phase 0.5 structs, unions, layout, offsetof, and member access', () => {
    expect(
      code(`#include <stddef.h>
struct Inner { char c; int i; };
struct Outer { char tag; struct Inner in; int arr[2]; double d; };
_Static_assert(sizeof(struct Inner) == 8, "inner size");
_Static_assert(_Alignof(struct Inner) == 4, "inner align");
_Static_assert(offsetof(struct Inner, i) == 4, "inner.i");
_Static_assert(sizeof(struct Outer) == 32, "outer size");
_Static_assert(offsetof(struct Outer, in.i) == 8, "outer.in.i");
_Static_assert(offsetof(struct Outer, arr[1]) == 16, "outer.arr[1]");
_Static_assert(offsetof(struct Outer, d) == 24, "outer.d");
union U { char bytes[5]; int n; };
_Static_assert(sizeof(union U) == 8 && _Alignof(union U) == 4, "union layout");
int main(void) {
  struct Outer o = { .in.i = 7, .arr[1] = 9 };
  return (int)offsetof(struct Outer, in) + o.in.i;
}`),
    ).toBeUndefined();

    // Forward declaration and self-referential struct pointer.
    expect(
      code(`struct Node;
struct Node *head;
struct Node { int val; struct Node *next; };
int main(void) { struct Node n = {1, 0}; head = &n; return head->val; }`),
    ).toBeUndefined();

    // Tag namespace vs ordinary namespace & block shadowing.
    expect(
      code(`struct S { int S; };
int main(void) {
  int S = 1;
  { struct S { double S; } inner = { 2.5 }; S += (int)inner.S; }
  return S;
}`),
    ).toBeUndefined();

    // Constraints & diagnostics on structs/unions/members/offsetof.
    expect(code('struct S { int x; int x; }; int main(void) { return 0; }')).toBe('name.redefined');
    expect(code('struct S { int x; }; union S { int y; }; int main(void) { return 0; }')).toBe(
      'type.conflicting_types',
    );
    expect(code('struct S { int x; }; struct S { int x; }; int main(void) { return 0; }')).toBe(
      'name.redefined',
    );
    expect(code('struct S { int f(void); }; int main(void) { return 0; }')).toBe(
      'type.function_member',
    );
    expect(code('struct S { struct S bad; }; int main(void) { return 0; }')).toBe(
      'type.incomplete_type',
    );
    expect(construct('struct S { int n; int a[]; }; int main(void) { return 0; }')).toBe(
      'flexible_array_member',
    );
    expect(code('struct S { int a[]; }; int main(void) { return 0; }')).toBe(
      'type.incomplete_type',
    );
    expect(code('struct S { int a[]; int b; }; int main(void) { return 0; }')).toBe(
      'type.incomplete_type',
    );
    expect(inMain('struct S; struct S s;')).toBe('type.incomplete_type');
    expect(inMain('int x = 1; x.a;')).toBe('type.not_struct');
    expect(inMain('int *p = 0; p->a;')).toBe('type.not_struct');
    expect(inMain('struct S { int x; } s; s.y;')).toBe('type.unknown_member');
    expect(inMain('struct S { int x; } *p = 0; p->y;')).toBe('type.unknown_member');
    expect(code('#include <stddef.h>\nint main(void) { return (int)offsetof(int, x); }')).toBe(
      'type.not_struct',
    );
    expect(
      code(
        '#include <stddef.h>\nstruct S { int x; }; int main(void) { return (int)offsetof(struct S, y); }',
      ),
    ).toBe('type.unknown_member');
    expect(
      code(
        'struct S { int x; }; struct S f(void) { struct S s = {1}; return s; } int main(void) { f().x = 2; return 0; }',
      ),
    ).toBe('type.not_assignable');
    expect(
      code(
        'struct S { int x; }; struct S f(void) { struct S s = {1}; return s; } int main(void) { return *&f().x; }',
      ),
    ).toBe('type.not_addressable');
    expect(inMain('const struct S { int x; } s = {1}; s.x = 2;')).toBe('type.const_assign');
    expect(
      inMain('struct S { const int c; int m; } s = {1, 2}, t = {3, 4}; s.m = 5; s.c = 6;'),
    ).toBe('type.const_assign');
    expect(inMain('struct S { const int c; int m; } s = {1, 2}, t = {3, 4}; s = t;')).toBe(
      'type.const_assign',
    );
    expect(inMain('struct S { int x; } s = {1}; if (s) return 1;')).toBe('type.incompatible_types');
    expect(inMain('struct S { int x; } s = {1}; return !s;')).toBe('type.invalid_operands');
    expect(inMain('struct S { int x; } s = {1}; return s == s;')).toBe('type.invalid_operands');
    expect(inMain('struct S { int x; } s = {1}; s++;')).toBe('type.invalid_operands');
    expect(inMain('struct S { int x; } s = {1}; s += 1;')).toBe('type.invalid_operands');
    expect(
      inMain('struct S { int x; } s = {1}; struct T { int x; } t = {1}; struct S u = 1 ? s : t;'),
    ).toBe('type.incompatible_types');
  });

  it('checks phase 0.5 enums, typedefs, designated initializers, and heap stdlib', () => {
    expect(
      code(`enum Unsigned { A = 1, B = 5 };
enum Signed { NEG = -1, POS };
_Static_assert((enum Unsigned)-1 > 0, "unsigned enum");
_Static_assert((enum Signed)-1 < 0, "signed enum");
_Static_assert(NEG == -1 && POS == 0, "enum constants");
int main(void) { enum Unsigned e = A; switch (e) { case A: return POS; default: return 1; } }`),
    ).toBeUndefined();
    expect(code('enum E { A = 2147483647, B }; int main(void) { return 0; }')).toBe(
      'type.constant_overflow',
    );
    expect(code('enum E { A }; struct E { int x; }; int main(void) { return 0; }')).toBe(
      'type.conflicting_types',
    );
    expect(code('enum E; int main(void) { return 0; }')).toBe('type.incomplete_type');
    expect(inMain('enum E { A }; int *p = &A;')).toBe('type.not_addressable');

    // User typedefs and alias preservation in diagnostics.
    expect(
      code(`#include <stdlib.h>
typedef int Num;
typedef int Num;
typedef Num *NumPtr;
typedef struct Node { Num val; struct Node *next; } Node;
Num f(const NumPtr p) { return *p; }
int main(void) {
  Num x = 1;
  const NumPtr p = &x;
  Node *n = malloc(sizeof(Node));
  n->val = f(p);
  free(n);
  return 0;
}`),
    ).toBeUndefined();
    const aliasDiag = checkError(
      'typedef struct P { int x; } Point; int main(void) { Point p = {1}; return p; }',
    );
    expect(aliasDiag).toMatchObject({
      code: 'type.incompatible_types',
      args: { from: 'Point', to: 'int' },
    });
    expect(inMain('typedef int *IP; int x = 1; const IP p = &x; p = 0;')).toBe('type.const_assign');
    expect(inMain('typedef int *IP; int x = 1; const IP p = &x; *p = 2;')).toBeUndefined();
    expect(code('typedef int T; typedef long T; int main(void) { return 0; }')).toBe(
      'type.conflicting_types',
    );
    expect(code('typedef int T = 1; int main(void) { return 0; }')).toBe(
      'type.invalid_initializer',
    );

    // Designated initializers + static address initializers + union override ops.
    expect(
      code(`struct Inner { int a, b; };
struct Outer { struct Inner in; int arr[3]; };
static struct Outer g = { .arr[2] = 9, .in.b = 4 };
static int *gp = &g.arr[1];
static int *ga = g.arr;
int main(void) {
  int u[] = { [3] = 5, 6 };
  _Static_assert(sizeof u == 20, "unsized designated array");
  return *gp + *ga + u[4] + g.arr[2];
}`),
    ).toBeUndefined();

    const { program } = check(`
struct S { union { int a; double b; } u; };
int main(void) {
  struct S s = { .u.b = 3.5, .u.a = 7 };
  return s.u.a;
}`);
    const decl =
      program.main.definition?.body.items.find((i) => i.kind === 'declaration')?.kind ===
      'declaration'
        ? program.main.definition.body.items[0]
        : undefined;
    if (decl?.kind !== 'declaration' || decl.declarators[0] === undefined)
      throw new Error('missing decl');
    const plan = program.initializers.get(decl.declarators[0]);
    expect(plan?.kind).toBe('aggregate');
    if (plan?.kind === 'aggregate') {
      expect(plan.ops.some((op) => op.kind === 'zero')).toBe(true);
    }

    expect(inMain('int x = { .a = 1 };')).toBe('type.invalid_initializer');
    expect(inMain('int a[2] = { [2] = 1 };')).toBe('type.invalid_initializer');
    expect(inMain('int a[2] = { [-1] = 1 };')).toBe('type.invalid_array_size');
    expect(inMain('struct S { int x; } s = { [0] = 1 };')).toBe('type.invalid_initializer');
    expect(inMain('struct S { int x; } s = { .y = 1 };')).toBe('type.unknown_member');
    expect(
      code(
        'struct S { int x; }; struct S s = {1}; static struct S g = s; int main(void) { return g.x; }',
      ),
    ).toBe('type.not_constant');
  });

  it('charges one step per node and gives the same result in slices', () => {
    const text = `#include <stdio.h>\n${main('int a = 1; while (a < 5) a++; printf("%d", a); return 0;')}`;
    const whole = check(text);
    const sliced = check(text, {}, 2);
    expect(sliced.pauses).toBeGreaterThan(5);
    expect(sliced.steps.used).toBe(whole.steps.used);
    expect(sliced.program.main.locals).toEqual(whole.program.main.locals);
  });

  describe('multi-TU linking and extern', () => {
    function checkFiles(
      files: { name: string; text: string }[],
      limits: Partial<Limits> = {},
    ): Program {
      const steps = new Steps(1_000_000);
      const units = files.map((file) => {
        const lexer = new Lexer(new SourceFile(file.name, file.text), steps);
        const parser = new Parser(
          new TokenStream(new Preprocessor(lexer, steps), steps),
          steps,
          256,
        );
        parser.pauseAt = Number.POSITIVE_INFINITY;
        const parsed = parser.parse().next();
        if (!parsed.done) throw new Error('the parser paused');
        return parsed.value;
      });
      const checker = new Checker(units, steps, { ...LIMITS, ...limits });
      checker.pauseAt = Number.POSITIVE_INFINITY;
      const result = checker.check().next();
      if (!result.done) throw new Error('the checker paused');
      return result.value;
    }

    function checkFilesError(
      files: { name: string; text: string }[],
      limits: Partial<Limits> = {},
    ): Diagnostic | undefined {
      try {
        checkFiles(files, limits);
      } catch (caught) {
        if (caught instanceof DiagnosticError) return caught.diagnostic;
        throw caught;
      }
      return undefined;
    }

    it('handles file-scope and block-scope extern and linkage rules', () => {
      expect(
        checkFilesError([
          { name: 'a.c', text: 'static int x = 1; extern int x; int main(void) { return x; }' },
        ]),
      ).toBeUndefined();
      expect(
        checkFilesError([
          { name: 'a.c', text: 'extern int x; static int x; int main(void) { return 0; }' },
        ])?.code,
      ).toBe('syntax.invalid_storage_class');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x; static int x; int main(void) { return 0; }' },
        ])?.code,
      ).toBe('syntax.invalid_storage_class');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'static int x; int x; int main(void) { return 0; }' },
        ])?.code,
      ).toBe('syntax.invalid_storage_class');
      expect(
        checkFilesError([{ name: 'a.c', text: 'int main(void) { extern int x = 1; return x; }' }])
          ?.code,
      ).toBe('syntax.invalid_storage_class');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'static int x = 2; int main(void) { extern int x; return x; }' },
        ]),
      ).toBeUndefined();
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'static int x = 2; int main(void) { int x = 1; { extern int x; return x; } }',
          },
        ])?.code,
      ).toBe('syntax.invalid_storage_class');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int main(void) { extern int x; extern int x; return x; }' },
          { name: 'b.c', text: 'int x = 3;' },
        ]),
      ).toBeUndefined();
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int main(void) { int x = 1; extern int x; return x; }' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'void f(void) { extern int x; (void)x; } static int x = 1; int main(void) { return x; }',
          },
        ])?.code,
      ).toBe('syntax.invalid_storage_class');
    });

    it('prunes unused externs and ignores sizeof uses', () => {
      const program = checkFiles(
        [
          {
            name: 'main.c',
            text: `
              struct S;
              extern struct S unused_s;
              extern char huge[99999999];
              extern int sized_only[4];
              int main(void) {
                (void)sizeof(sized_only);
                return 0;
              }
            `,
          },
        ],
        { staticData: 16 },
      );
      expect(program.statics).toHaveLength(0);
    });

    it('reports undefined used extern variables at first use', () => {
      expect(
        checkFilesError([
          { name: 'main.c', text: 'extern int missing;\nint main(void) { return missing; }\n' },
        ]),
      ).toEqual({
        code: 'name.undefined_variable',
        args: { name: 'missing' },
        range: { file: 'main.c', start: { line: 2, column: 25 }, end: { line: 2, column: 32 } },
      });
    });

    it('enforces GCC 14 -fno-common duplicate external definition rules', () => {
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x = 1; int main(void) { return x; }' },
          { name: 'b.c', text: 'int x = 2;' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x; int main(void) { return x; }' },
          { name: 'b.c', text: 'int x;' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x = 1; int main(void) { return x; }' },
          { name: 'b.c', text: 'int x;' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x; int main(void) { return x; }' },
          { name: 'b.c', text: 'int x = 2;' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int f(void) { return 1; } int main(void) { return f(); }' },
          { name: 'b.c', text: 'int f(void) { return 2; }' },
        ])?.code,
      ).toBe('name.redefined');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int main(void) { return 0; }' },
          { name: 'b.c', text: 'int main(void) { return 1; }' },
        ])?.code,
      ).toBe('name.redefined');
    });

    it('completes incomplete extern arrays and checks cross-TU conflicts and const', () => {
      const program = checkFiles([
        { name: 'a.c', text: 'extern int arr[]; int main(void) { return arr[2]; }' },
        { name: 'b.c', text: 'int arr[4] = { 1, 2, 3, 4 };' },
      ]);
      expect(program.statics[0]?.type).toMatchObject({ kind: 'array', length: 4n });

      const initArrProgram = checkFiles([
        { name: 'a.c', text: 'extern int arr[]; int main(void) { return arr[1]; }' },
        { name: 'b.c', text: 'int arr[] = { 10, 20, 30 };' },
      ]);
      expect(initArrProgram.statics[0]?.type).toMatchObject({ kind: 'array', length: 3n });

      expect(
        checkFilesError([
          { name: 'a.c', text: 'extern int arr[3]; int main(void) { return arr[0]; }' },
          { name: 'b.c', text: 'int arr[] = { 1, 2, 3, 4 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      expect(
        checkFilesError([
          { name: 'a.c', text: 'extern int val; int main(void) { return val; }' },
          { name: 'b.c', text: 'const int val = 5;' },
        ])?.code,
      ).toBe('type.conflicting_types');
    });

    it('checks C11 6.2.7 cross-TU structural compatibility for struct, union, and enum', () => {
      // Compatible struct, self-referential struct, incomplete-vs-complete tagged struct, union, enum.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: `
              struct S;
              extern struct S gs;
              struct Node { int v; struct Node *next; };
              extern struct Node gn;
              union U { int a; double b; };
              extern union U gu;
              enum E { E_A = 0, E_B = 2 };
              extern enum E ge;
              int main(void) { return (&gs != 0) + gn.v + gu.a + (int)ge; }
            `,
          },
          {
            name: 'b.c',
            text: `
              struct S { int x; };
              struct S gs = { 1 };
              struct Node { int v; struct Node *next; };
              struct Node gn = { 2, 0 };
              union U { int a; double b; };
              union U gu = { .a = 3 };
              enum E { E_A = 0, E_B = 2 };
              enum E ge = E_B;
            `,
          },
        ]),
      ).toBeUndefined();

      // Tag mismatch.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'struct A { int x; }; extern struct A v; int main(void) { return v.x; }',
          },
          { name: 'b.c', text: 'struct B { int x; }; struct B v = { 1 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Untagged vs tagged.
      expect(
        checkFilesError([
          { name: 'a.c', text: 'extern struct { int x; } v; int main(void) { return v.x; }' },
          { name: 'b.c', text: 'struct A { int x; }; struct A v = { 1 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Member name mismatch.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'struct S { int x; }; extern struct S v; int main(void) { return v.x; }',
          },
          { name: 'b.c', text: 'struct S { int y; }; struct S v = { 1 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Member order mismatch.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'struct S { int a; long b; }; extern struct S v; int main(void) { return v.a; }',
          },
          { name: 'b.c', text: 'struct S { long b; int a; }; struct S v = { 1, 2 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Member count mismatch.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'struct S { int a; }; extern struct S v; int main(void) { return v.a; }',
          },
          { name: 'b.c', text: 'struct S { int a; int b; }; struct S v = { 1, 2 };' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Enum value / name / underlying mismatch.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'enum E { A = 0 }; extern enum E e; int main(void) { return (int)e; }',
          },
          { name: 'b.c', text: 'enum E { A = 1 }; enum E e = A;' },
        ])?.code,
      ).toBe('type.conflicting_types');
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'enum E { A = 0 }; extern enum E e; int main(void) { return (int)e; }',
          },
          { name: 'b.c', text: 'enum E { B = 0 }; enum E e = B;' },
        ])?.code,
      ).toBe('type.conflicting_types');
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'enum E { A = 0 }; extern enum E e; int main(void) { return (int)e; }',
          },
          { name: 'b.c', text: 'enum E { A = 0, N = -1 }; enum E e = A;' },
        ])?.code,
      ).toBe('type.conflicting_types');
    });

    it('keeps file-scope static functions isolated and enforces combined staticData limit', () => {
      // Static function declaration in TU1 cannot link to external definition in TU2.
      expect(
        checkFilesError([
          { name: 'a.c', text: 'static int helper(void); int main(void) { return helper(); }' },
          { name: 'b.c', text: 'int helper(void) { return 42; }' },
        ])?.code,
      ).toBe('name.undefined_function');

      // Same-named static functions in separate TUs are both kept in Program.allFunctions.
      const program = checkFiles([
        {
          name: 'a.c',
          text: 'static int helper(void) { return 1; } int main(void) { return helper(); }',
        },
        {
          name: 'b.c',
          text: 'static int helper(void) { return 2; } int use_b(void) { return helper(); }',
        },
      ]);
      expect(program.allFunctions.filter((fn) => fn.name === 'helper')).toHaveLength(2);

      // Combined static data across TUs hits limit.static_data.
      expect(
        checkFilesError(
          [
            { name: 'a.c', text: 'int a[3] = { 1, 2, 3 }; int main(void) { return a[0]; }' },
            { name: 'b.c', text: 'int b[3] = { 4, 5, 6 };' },
          ],
          { staticData: 20 },
        )?.code,
      ).toBe('limit.static_data');
    });

    it('re-checks late-completed cross-TU structs and enums on extern declarations', () => {
      // b.c completes S first; a.c declares `extern struct S *p;` before completing S differently.
      expect(
        checkFilesError([
          { name: 'b.c', text: 'struct S { int x; }; struct S *p = 0;' },
          {
            name: 'a.c',
            text: 'struct S; extern struct S *p; struct S { double x; }; int main(void) { return p != 0; }',
          },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Both TUs forward-declare S and complete it differently after `extern struct S *p;`.
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'struct S; extern struct S *p; struct S { int x; }; int main(void) { return p != 0; }',
          },
          {
            name: 'b.c',
            text: 'struct S; extern struct S *p; struct S { double x; }; struct S *p = 0;',
          },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Late-completed incompatible struct and union in external function parameters.
      expect(
        checkFilesError([
          { name: 'b.c', text: 'struct S { int x; }; void f(struct S *p) { (void)p; }' },
          {
            name: 'a.c',
            text: 'struct S; void f(struct S *p); struct S { double x; }; int main(void) { return 0; }',
          },
        ])?.code,
      ).toBe('type.conflicting_types');
      expect(
        checkFilesError([
          { name: 'b.c', text: 'union U { int x; }; void f(union U *p) { (void)p; }' },
          {
            name: 'a.c',
            text: 'union U; void f(union U *p); union U { double x; }; int main(void) { return 0; }',
          },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Compatible late-completed cross-TU struct succeeds.
      expect(
        checkFilesError([
          { name: 'b.c', text: 'struct S { int x; }; struct S *p = 0;' },
          {
            name: 'a.c',
            text: 'struct S; extern struct S *p; struct S { int x; }; int main(void) { return p != 0; }',
          },
        ]),
      ).toBeUndefined();
    });

    it('rejects external variable vs function collisions while sparing unused stdlib declarations', () => {
      // Same TU: block-scope declaration colliding with later file-scope declaration.
      expect(
        checkError('void foo(void) { int bar(void); } int bar = 5; int main(void) { return bar; }')
          ?.code,
      ).toBe('name.redefined');
      expect(
        checkError(
          'void foo(void) { extern int bar; } int bar(void) { return 5; } int main(void) { return bar(); }',
        )?.code,
      ).toBe('name.redefined');

      // Cross-TU: variable vs uncalled function declaration, and function vs unused extern variable.
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x = 5; int main(void) { return x; }' },
          { name: 'b.c', text: 'int x(void);' },
        ])?.code,
      ).toBe('type.conflicting_types');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int x(void) { return 5; } int main(void) { return x(); }' },
          { name: 'b.c', text: 'extern int x;' },
        ])?.code,
      ).toBe('type.conflicting_types');

      // Unused <stdlib.h> declaration does not collide with a global variable in another TU.
      expect(
        checkFilesError([
          { name: 'a.c', text: '#include <stdlib.h>\nint main(void) { return 0; }' },
          { name: 'b.c', text: 'int free = 1;' },
        ]),
      ).toBeUndefined();
    });

    it('checks cross-TU compatibility of function-pointer parameters', () => {
      expect(
        checkFilesError([
          {
            name: 'a.c',
            text: 'int run(int (*cb)(const int *)); int main(void) { return run(0); }',
          },
          { name: 'b.c', text: 'int run(int (*cb)(int *)) { return cb == 0; }' },
        ])?.code,
      ).toBe('type.conflicting_types');
      expect(
        checkFilesError([
          { name: 'a.c', text: 'int run(int cb(const int)); int main(void) { return run(0); }' },
          { name: 'b.c', text: 'int run(int (*cb)(int)) { return cb == 0; }' },
        ]),
      ).toBeUndefined();
    });
  });
});
