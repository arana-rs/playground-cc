import { describe, expect, it } from 'vitest';
import type { Expression } from '../../src/ast';
import { Checker } from '../../src/checker';
import { type Diagnostic, DiagnosticError } from '../../src/diagnostic';
import { Interpreter } from '../../src/interpreter';
import { Lexer } from '../../src/lexer';
import { LIMITS, type Limits } from '../../src/limits';
import { Parser } from '../../src/parser';
import { Preprocessor } from '../../src/preprocessor';
import { conflicts } from '../../src/sequencing';
import { SourceFile } from '../../src/source';
import { Steps } from '../../src/steps';
import { TokenStream } from '../../src/tokens';
import { INT_TYPE } from '../../src/types';

/** Runs a program to its end in slices of `slice` steps; `steps` counts the run's alone. */
function run(
  text: string,
  limits: Partial<Limits> = {},
  slice = 1000,
): { status?: number; diagnostic?: Diagnostic; steps: number; output: string } {
  const steps = new Steps(Number.MAX_SAFE_INTEGER);
  const lexer = new Lexer(new SourceFile('main.c', text), steps);
  const parser = new Parser(new TokenStream(new Preprocessor(lexer, steps), steps), steps, 256);
  parser.pauseAt = Number.POSITIVE_INFINITY;
  const unit = parser.parse().next();
  if (!unit.done) throw new Error('the parser paused');
  const checker = new Checker(unit.value, steps, LIMITS);
  checker.pauseAt = Number.POSITIVE_INFINITY;
  const program = checker.check().next();
  if (!program.done) throw new Error('the checker paused');
  const runSteps = new Steps(limits.steps ?? LIMITS.steps);
  const interpreter = new Interpreter(program.value, runSteps, { ...LIMITS, ...limits });
  const chunks: number[] = [];
  try {
    for (;;) {
      const status = interpreter.advance(runSteps.used + slice);
      for (const byte of interpreter.takeOutput()) chunks.push(byte);
      if (status !== undefined) {
        return {
          status,
          steps: runSteps.used,
          output: new TextDecoder().decode(Uint8Array.from(chunks)),
        };
      }
    }
  } catch (error) {
    if (!(error instanceof DiagnosticError)) throw error;
    for (const byte of interpreter.takeOutput()) chunks.push(byte);
    return {
      diagnostic: error.diagnostic,
      steps: runSteps.used,
      output: new TextDecoder().decode(Uint8Array.from(chunks)),
    };
  }
}

const status = (text: string) => run(text).status;
const main = (body: string) => `int main(void) { ${body} }`;

describe('Interpreter', () => {
  it('computes int arithmetic as C does', () => {
    expect(status(main('return 7 / -2 == -3 && 7 % -2 == 1 && -7 % 2 == -1;'))).toBe(1);
    expect(status(main('return 2 + 3 * 4 - 10 / 3;'))).toBe(11);
    expect(status(main('return -(-5) + +2;'))).toBe(7);
    expect(status(main('return (1 < 2) + (2 <= 2) * 2 + (3 > 4) * 4 + (4 >= 4) * 8;'))).toBe(11);
    expect(status(main('return (1 == 1) + (1 != 1) * 2 + !5 * 4 + !0 * 8;'))).toBe(9);
    expect(status(main('return (0 || 7) + (3 && 9) * 2 + (0 && 1) * 4;'))).toBe(3);
    expect(status(main('return (1, 2, 3);'))).toBe(3);
    expect(status(main('return 0 ? 1 : 2 ? 3 : 4;'))).toBe(3);
    expect(status(main('return 65536 * 32767 / 65536;'))).toBe(32767 % 256);
    expect(status(main('return -2147483647 - 1 < 0;'))).toBe(1);
  });

  it('assigns, with compound assignment and increments', () => {
    expect(status(main('int a = 5; a += 3; a -= 1; a *= 4; a /= 3; a %= 5; return a;'))).toBe(4);
    expect(status(main('int a = 1, b; b = a++; return a * 10 + b;'))).toBe(21);
    expect(status(main('int a = 1, b; b = ++a; return a * 10 + b;'))).toBe(22);
    expect(status(main('int a = 1, b; b = a--; return a * 10 + b;'))).toBe(1);
    expect(status(main('int a, b; a = b = 4; return a + b;'))).toBe(8);
    // The value of `a = 3` is 3.
    expect(status(main('int a; return (a = 3) + 1;'))).toBe(4);
  });

  it('short-circuits && and || and evaluates one branch of ?:', () => {
    expect(status(main('int a = 0; 0 && a++; 1 || a++; 1 && a++; 0 || a++; return a;'))).toBe(2);
    expect(status(main('int a = 0, b = 0; 1 ? a++ : b++; 0 ? a++ : b++; return a * 10 + b;'))).toBe(
      11,
    );
  });

  it('runs if, while, do, for, break and continue', () => {
    expect(status(main('if (0) return 1; else if (1) return 2; return 3;'))).toBe(2);
    expect(status(main('int i = 0, s = 0; while (i < 5) s += i++; return s;'))).toBe(10);
    expect(status(main('int i = 10; do i++; while (0); return i;'))).toBe(11);
    expect(
      status(
        main(
          'int s = 0; for (int i = 0; i < 10; i++) { if (i == 5) continue; if (i == 8) break; s += i; } return s;',
        ),
      ),
    ).toBe(23);
    expect(status(main('int i = 0; for (;;) if (++i == 9) break; return i;'))).toBe(9);
    expect(
      status(main('int i = 0, n = 0; do { if (i++ % 2) continue; n++; } while (i < 6); return n;')),
    ).toBe(3);
    // `continue` in a `for` runs its third clause.
    expect(status(main('int n = 0; for (int i = 0; i < 4; i++, n++) continue; return n;'))).toBe(4);
  });

  it('runs switch with fallthrough, default anywhere and break', () => {
    const text = main(
      'int r = 0; for (int x = 0; x < 5; x++) switch (x) { case 0: r += 1; case 1: r += 10; break; default: r += 100; case 3: r += 1000; } return r % 256;',
    );
    // 11 + 10 + 1100 + 1000 + 1100 = 3221, modulo 256.
    expect(status(text)).toBe(149);
    expect(status(main('switch (5) { case 1: return 1; } return 2;'))).toBe(2);
    // `continue` inside a `switch` belongs to the loop around it.
    expect(
      status(
        main(
          'int n = 0; for (int i = 0; i < 3; i++) { switch (i) { case 1: continue; } n++; } return n;',
        ),
      ),
    ).toBe(2);
    // A `case` inside a loop inside the `switch`.
    expect(
      status(main('int n = 0; switch (2) { case 1: while (n < 5) { case 2: n += 2; } } return n;')),
    ).toBe(6);
  });

  it('calls functions, recursion included, with arguments left to right', () => {
    expect(
      status(
        `int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }\n${main('return fib(20) % 256;')}`,
      ),
    ).toBe(6765 % 256);
    expect(status(`int sub(int a, int b) { return a - b; }\n${main('return sub(9, 4);')}`)).toBe(5);
    expect(
      status(`int twice(int x);\n${main('return twice(21);')}\nint twice(int x) { return 2 * x; }`),
    ).toBe(42);
    // Each call has its own locals.
    expect(
      status(`int f(int n) { int k = n; if (n) f(n - 1); return k; }\n${main('return f(5);')}`),
    ).toBe(5);
    expect(status(`void f(void) { return; }\n${main('f(); return 4;')}`)).toBe(4);
    // A function that ends without `return`, its value unused.
    expect(status(`int f(void) { }\n${main('f(); return 6;')}`)).toBe(6);
  });

  it('ends with the status main returns or exit gets, modulo 256', () => {
    expect(status(main('return 300;'))).toBe(44);
    expect(status(main('return -1;'))).toBe(255);
    expect(status(main(''))).toBe(0);
    expect(status(`#include <stdlib.h>\n${main('exit(3); return 1;')}`)).toBe(3);
    expect(
      status(
        `#include <stdlib.h>\nvoid f(int x) { if (x == 3) exit(-2); f(x + 1); }\n${main('f(0); return 1;')}`,
      ),
    ).toBe(254);
    // Declared without its header, `exit` is the library's.
    expect(status(`void exit(int);\n${main('exit(7);')}`)).toBe(7);
  });

  it('charges one step per literal, read, operator, control transfer, call, return and local', () => {
    // The call of main, `1`, `2`, `+` and the return.
    expect(run(main('return 1 + 2;')).steps).toBe(5);
    // Plus the local `a`, `2`, `=` and reading `a`.
    expect(run(main('int a; a = 2; return a;')).steps).toBe(6);
    // Each iteration: `i`, `3`, `<`, its branch, and the body's `++`.
    expect(run(main('int i = 0; while (i < 3) i++; return 0;')).steps).toBe(1 + 2 + 3 * 5 + 4 + 2);
    // `for (;;)` charges its jump back.
    expect(run(main('for (;;) {}'), { steps: 50 }).diagnostic).toMatchObject({
      code: 'limit.steps',
      args: { limit: 50 },
      range: { start: { line: 1, column: 18 }, end: { line: 1, column: 29 } },
    });
  });

  it('pauses between steps and ends the same whatever the slice size', () => {
    const text = `int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }\n${main('int s = 0; for (int i = 0; i < 50; i++) s += fib(i % 12); return s % 256;')}`;
    const whole = run(text, {}, Number.POSITIVE_INFINITY);
    for (const slice of [1, 2, 7, 100]) expect(run(text, {}, slice)).toEqual(whole);
    const limited = run(text, { steps: 777 }, Number.POSITIVE_INFINITY);
    expect(limited.diagnostic?.code).toBe('limit.steps');
    for (const slice of [1, 3, 50]) expect(run(text, { steps: 777 }, slice)).toEqual(limited);
  });

  it('stops a call whose frame does not fit in the stack', () => {
    const { diagnostic } = run(`void f(void) { f(); }\n${main('f(); return 0;')}`);
    const call = { file: 'main.c', start: { line: 1, column: 16 }, end: { line: 1, column: 19 } };
    expect(diagnostic).toMatchObject({
      code: 'limit.stack',
      args: { limit: LIMITS.stack },
      range: call,
    });
    // main's 16 bytes, then 16 for each call of f.
    expect(diagnostic?.stack?.total).toBe((LIMITS.stack - 16) / 16 + 1);
    expect(diagnostic?.stack?.frames).toHaveLength(LIMITS.frames);
    expect(diagnostic?.stack?.frames[0]).toEqual({ function: 'f', range: call });
    // Each frame is 16 bytes plus 4 per parameter and local: main's 16, then f's 24 each, plus
    // 4 bytes for the pending operand when f(0) reads `n`.
    const text = `int f(int n) { int k = n; return n ? f(n - 1) : k; }\n${main('return f(3);')}`;
    expect(run(text, { stack: 16 + 4 * 24 + 4 }).status).toBe(0);
    expect(run(text, { stack: 16 + 4 * 24 + 3 }).diagnostic?.code).toBe('limit.stack');
    // main's own frame is charged at its call, before main is on the stack.
    expect(run(main('int a = 1; return a;'), { stack: 19 }).diagnostic).toEqual({
      code: 'limit.stack',
      args: { limit: 19 },
      range: { file: 'main.c', start: { line: 1, column: 5 }, end: { line: 1, column: 9 } },
      stack: { frames: [], total: 0 },
    });
  });

  it('counts pending operands against the stack and charges steps for constants, strings and reads', () => {
    // Pending `int` arguments (4 bytes each) and format string pointer (8 bytes) count against the stack.
    const args = Array(50).fill('0').join(', ');
    const text = `#include <stdio.h>\nint f(int n) {\n  if (n > 0) printf("", ${args}, f(n - 1));\n  return 0;\n}\nint main(void) { return f(100); }\n`;
    const limited = run(text, { stack: 1024 });
    expect(limited.diagnostic?.code).toBe('limit.stack');
    // Stops well before 100 recursive calls, and charges at least one step per pushed constant.
    expect(limited.diagnostic?.stack?.total).toBeLessThan(10);
    expect(limited.steps).toBeGreaterThan(200);
    // String literal operand is 8 bytes on the stack: main (16) + "" (8) = 24.
    const str = '#include <stdio.h>\nint main(void) { printf(""); return 0; }\n';
    expect(run(str, { stack: 24 }).status).toBe(0);
    expect(run(str, { stack: 23 }).diagnostic?.code).toBe('limit.stack');
    // Variable reads in a large argument list charge one step each.
    const reads = Array(100).fill('x').join(', ');
    const loop = `#include <stdio.h>\nint main(void) { int x = 0; while (1) printf("", ${reads}); }\n`;
    expect(run(loop, { steps: 150 }).diagnostic?.code).toBe('limit.steps');
  });

  it('ends the scope of a local when its block ends', () => {
    // On the second iteration `x` is a new block, never written.
    expect(
      run(main('for (int i = 0; i < 2; i++) { int x; if (i) return x; x = 1; } return 0;'))
        .diagnostic?.code,
    ).toBe('ub.uninitialized_read');
    expect(
      run(main('int n = 0; while (n < 2) { int x; if (n++) return x; x = 1; continue; } return 0;'))
        .diagnostic?.code,
    ).toBe('ub.uninitialized_read');
  });

  it('evaluates arguments left to right', () => {
    const text = `#include <stdlib.h>\nint stop(int n) { exit(n); return 0; }\nint sub(int a, int b) { return a - b; }\n${main('return sub(stop(1), stop(2));')}`;
    expect(status(text)).toBe(1);
  });

  it('takes a scalar initializer in braces', () => {
    expect(status(main('int a = { 5 }; return a;'))).toBe(5);
  });

  it('charges each iteration of an empty do loop', () => {
    expect(run(main('do ; while (1);'), { steps: 50 }).diagnostic?.code).toBe('limit.steps');
  });
});

/** The diagnostic a program ends with. */
const ub = (text: string, limits: Partial<Limits> = {}) => run(text, limits).diagnostic;
const at = (line: number, start: number, end: number) => ({
  file: 'main.c',
  start: { line, column: start },
  end: { line, column: end },
});

describe('Undefined behavior', () => {
  it('stops at a division or remainder by zero', () => {
    expect(ub(main('int z = 0; return 1 / z;'))).toEqual({
      code: 'ub.division_by_zero',
      args: {},
      range: at(1, 36, 41),
      stack: { frames: [{ function: 'main', range: at(1, 36, 41) }], total: 1 },
    });
    expect(ub(main('int z = 0; return 1 % z;'))?.code).toBe('ub.division_by_zero');
    expect(ub(main('int z = 0, a = 5; a /= z; return a;'))?.code).toBe('ub.division_by_zero');
  });

  it('stops at signed overflow, INT_MIN / -1 included', () => {
    const overflow = (body: string) => ub(main(body));
    expect(overflow('int a = 2147483647; return a + 1;')).toMatchObject({
      code: 'ub.signed_overflow',
      args: { type: 'int' },
      range: at(1, 45, 50),
    });
    expect(overflow('int a = -2147483647; return a - 2;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = 65536; return a * a;')?.code).toBe('ub.signed_overflow');
    // The range of an operator covers its operands' parentheses.
    expect(overflow('int a = 65536; return a * (a);')?.range).toEqual(at(1, 40, 47));
    expect(overflow('int a = -2147483647 - 1; return -a;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = -2147483647 - 1; return a / -1;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = -2147483647 - 1; return a % -1;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = 2147483647; a++; return 0;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = -2147483647 - 1; --a; return 0;')?.code).toBe('ub.signed_overflow');
    expect(overflow('int a = 2147483647; a += 1; return 0;')?.code).toBe('ub.signed_overflow');
    // Up to the limits, no overflow.
    expect(run(main('int a = 2147483646; a++; return a - 2147483647;')).status).toBe(0);
    expect(run(main('int a = -2147483647 - 1; return a / 1 < 0;')).status).toBe(1);
  });

  it('stops at a read of a variable never written, with its name', () => {
    expect(ub(main('int x; return x;'))).toMatchObject({
      code: 'ub.uninitialized_read',
      args: { name: 'x' },
      range: at(1, 32, 33),
    });
    expect(ub(main('int x; x++; return 0;'))).toMatchObject({ args: { name: 'x' } });
    expect(ub(main('int x; x += 1; return 0;'))?.code).toBe('ub.uninitialized_read');
    // Its own initializer reads it before it is written.
    expect(ub(main('int x = x + 1; return x;'))).toMatchObject({
      code: 'ub.uninitialized_read',
      range: at(1, 26, 27),
    });
    // Writing it is not reading it.
    expect(run(main('int x; x = 3; return x;')).status).toBe(3);
    // A `switch` that jumps past a declaration leaves the variable unwritten.
    expect(ub(main('switch (1) { int y; case 1: return y; } return 0;'))?.code).toBe(
      'ub.uninitialized_read',
    );
  });

  it('stops at unsequenced accesses to one variable, with its name', () => {
    expect(ub(main('int i = 0; i = i++; return i;'))).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'i' },
      range: at(1, 29, 36),
    });
    const unsequenced = (body: string) => ub(main(`int i = 1, j = 0; ${body} return 0;`))?.code;
    for (const body of [
      'j = i++ + i;',
      'j = i + i++;',
      'j = i++ * i++;',
      'i = ++i + 1;',
      'i += i++;',
      'i += (i++, 1);',
      'j = (i = 1) + i;',
      'j = (i = 1) + (i = 2);',
      'i = (i = 2);',
      'j = (i++, 0) + i;',
      'j = (1 ? i++ : 0) + i;',
      'j = -(i++) + i;',
    ]) {
      expect(unsequenced(body), body).toBe('ub.unsequenced');
    }
    const fine = (body: string) => run(main(`int i = 1, j = 0; ${body} return i + j;`));
    for (const body of [
      'i = i + 1;',
      'i += i;',
      'i++, i++;',
      'j = i++ && i;',
      'j = i++ || i;',
      'j = i++ ? i : 0;',
      'i = (i++, 5);',
      'j = (0 ? i++ : 0) + i;',
      'j = (0 && i++) + i;',
      'j = i++ + j;',
      'i = i++ ? 3 : 4;',
    ]) {
      expect(fine(body).diagnostic, body).toBeUndefined();
    }
    // A call's arguments are unsequenced; its value comes after them.
    const sub = 'int sub(int a, int b) { return a - b; }\n';
    expect(ub(`${sub}${main('int i = 0; return sub(i++, i);')}`)?.code).toBe('ub.unsequenced');
    expect(ub(`${sub}${main('int i = 0; return sub(i++, i++);')}`)?.code).toBe('ub.unsequenced');
    expect(run(`${sub}${main('int i = 2; i = sub(i++, 1); return i;')}`).status).toBe(1);
    // Another call's evaluation of the same full expression starts afresh.
    expect(
      run(`int f(int n) { int i = n; i = i + 1; return i; }\n${main('return f(1) + f(2);')}`)
        .status,
    ).toBe(5);
    // A loop's test is checked on each evaluation, separately.
    expect(run(main('int i = 0; while (i++ < 3 && i) ; return i;')).status).toBe(4);
  });

  it('orders the left operand of && and || first only when the right one is evaluated', () => {
    // Short-circuited, no sequence point follows `i++`: it is unsequenced with the `=`.
    expect(ub(main('int i = 0; i = (i++ && 1); return i;'))?.code).toBe('ub.unsequenced');
    expect(ub(main('int i = 1; i = (i++ || 0); return i;'))?.code).toBe('ub.unsequenced');
    // Evaluated, the right operand comes after a sequence point.
    expect(run(main('int i = 1; i = (i++ && 1); return i;')).status).toBe(1);
    expect(run(main('int i = 0; i = (i++ || 0); return i;')).status).toBe(0);
  });

  it('checks each evaluation of a full expression, in its own frame', () => {
    // Each iteration evaluates the full expression again, from no access.
    expect(
      run(
        main(
          'int i = 0, j = 0; for (int k = 0; k < 2; k++) j += (k == 0 ? i++ : 0) + (k == 1 ? i : 0); return j;',
        ),
      ).status,
    ).toBe(1);
    // A recursive call's accesses are to its own variables.
    expect(
      run(
        'int f(int n) {\n  int i = n;\n  return (n ? (i++, f(n - 1)) : 0) + (n ? 0 : i);\n}\nint main(void) { return f(1); }\n',
      ).status,
    ).toBe(0);
  });

  it('stops where the value of a call that ended without return is used', () => {
    const text = `int f(void) {\n}\nint main(void) {\n  return f() + 1;\n}\n`;
    expect(ub(text)).toEqual({
      code: 'ub.missing_return',
      args: { function: 'f' },
      range: at(4, 10, 13),
      stack: { frames: [{ function: 'main', range: at(4, 10, 13) }], total: 1 },
    });
    // Unused, the value is not an error; nor is the end of main.
    expect(run(`int f(void) { }\n${main('f(); (f(), 1); return 0;')}`).status).toBe(0);
  });

  it('lists the stack innermost first, up to the frames listed limit', () => {
    const text =
      'int f(int n) {\n  return n ? f(n - 1) : 1 / n;\n}\nint main(void) {\n  return f(3);\n}\n';
    const call = at(2, 14, 22);
    expect(ub(text)?.stack).toEqual({
      frames: [
        { function: 'f', range: at(2, 25, 30) },
        { function: 'f', range: call },
        { function: 'f', range: call },
        { function: 'f', range: call },
        { function: 'main', range: at(5, 10, 14) },
      ],
      total: 5,
    });
    expect(ub(text, { frames: 2 })?.stack).toEqual({
      frames: [
        { function: 'f', range: at(2, 25, 30) },
        { function: 'f', range: call },
      ],
      total: 5,
    });
    // `limit.steps` during the run has the stack too.
    expect(ub(main('while (1) ;'), { steps: 20 })?.stack?.frames[0]?.function).toBe('main');
  });

  it('handles huge call argument lists in sequencing analysis and resets marks across expressions', () => {
    const range = at(1, 1, 2);
    const callee: Expression = { kind: 'name', name: 'printf', range };
    const slotOf = (node: Expression) => (node.kind === 'name' ? Number(node.name) : 0);

    const constantArgs: Expression[] = Array.from({ length: 130_000 }, () => ({
      kind: 'constant',
      value: 0n,
      type: INT_TYPE,
      range,
    }));
    const largeConstantCall: Expression = { kind: 'call', callee, args: constantArgs, range };
    expect(conflicts(largeConstantCall, slotOf).size).toBe(0);

    const assignArgs: Expression[] = Array.from({ length: 14_000 }, (_, i) => ({
      kind: 'assign',
      operator: '=',
      target: { kind: 'name', name: String(i), range },
      value: { kind: 'constant', value: 1n, type: INT_TYPE, range },
      range,
    }));
    assignArgs.push({
      kind: 'assign',
      operator: '=',
      target: { kind: 'name', name: '0', range },
      value: { kind: 'constant', value: 2n, type: INT_TYPE, range },
      range,
    });
    const largeAssignCall: Expression = { kind: 'call', callee, args: assignArgs, range };
    expect([...(conflicts(largeAssignCall, slotOf).get(largeAssignCall) ?? [])]).toEqual([0]);

    expect(
      run(main('int i = 1, j = 1; i = (i++ && 1); j = (j++ && 1); return i + j;')).status,
    ).toBe(2);
    expect(
      ub(main('int i = 1, j = 0; i = (i++ && 1); j = (j++ && 1); return i + j;')),
    ).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'j' },
    });
  });

  it('executes 0.2 integer types, bitwise ops, shifts, casts, floats, globals, and static locals', () => {
    // Unsigned wrap, char signedness, _Bool normalization and ++.
    expect(status(main('unsigned char u = 255; u++; return u;'))).toBe(0);
    expect(status(main('char c = -1; return c < 0;'))).toBe(1);
    expect(status(main('signed char sc = 127; sc++; return sc == -128;'))).toBe(1);
    expect(status(main('_Bool b = 0.0 / 0.0; _Bool z = -0.0; b++; return b == 1 && z == 0;'))).toBe(
      1,
    );

    // Shifts and bitwise ops including arithmetic right shift.
    expect(status(main('int x = -8; return (x >> 1) == -4 && (1U << 31) > 0;'))).toBe(1);
    expect(status(main('unsigned char c = 1; c <<= 8; return c == 0;'))).toBe(1);
    expect(status(main('unsigned int a = 0x55u; a = ~a; return (a & 0xffu) == 0xaau;'))).toBe(1);

    // 64-bit arithmetic and float/double precision.
    expect(status(main('long a = 1L << 40; return (a >> 40) == 1;'))).toBe(1);
    expect(
      status(main('float f = 1.0f / 0.0f; double d = 1.5; return f > 1e30f && (int)d == 1;')),
    ).toBe(1);
    expect(status(main('float f = 1.0f; f++; return f == 2.0f;'))).toBe(1);

    // Globals and static locals persist across calls.
    expect(
      status(
        'int g; int count(void) { static int c = 10; c += 2; return c; }\nint main(void) { count(); return g + count(); }',
      ),
    ).toBe(14);

    // Explicit casts charge 1 step, sizeof does not evaluate its operand, stack counts exact sizes.
    expect(run(main('int i = 0; long n = sizeof(i++); return i == 0 && n == 4;')).status).toBe(1);
    // main (16) + char c (1) + int literal 1 / promoted return c (4) = 21.
    expect(run(main('char c = 1; return c;'), { stack: 21 }).status).toBe(1);
    expect(run(main('char c = 1; return c;'), { stack: 20 }).diagnostic?.code).toBe('limit.stack');
    // main (16) + char c (1) + (long)c (8) = 25.
    expect(run(main('char c = 1; return (long)c;'), { stack: 25 }).status).toBe(1);
    expect(run(main('char c = 1; return (long)c;'), { stack: 24 }).diagnostic?.code).toBe(
      'limit.stack',
    );

    // New 0.2 UB: invalid_shift, float_conversion, signed_overflow on long, unsequenced on global.
    expect(ub(main('int x = 1; return x << -1;'))).toMatchObject({
      code: 'ub.invalid_shift',
      args: { type: 'int' },
    });
    expect(ub(main('int x = 1; return x << 32;'))?.code).toBe('ub.invalid_shift');
    expect(ub(main('int x = -1; return x << 1;'))?.code).toBe('ub.invalid_shift');
    expect(ub(main('int x = 1; return x << 31;'))?.code).toBe('ub.invalid_shift');
    expect(ub(main('long x = 1; return x << 63;'))).toMatchObject({
      code: 'ub.invalid_shift',
      args: { type: 'long' },
    });
    expect(ub(main('int x = 1; unsigned long long s = 1ULL << 32; return x << s;'))?.code).toBe(
      'ub.invalid_shift',
    );
    expect(ub(main('double d = 0.0 / 0.0; return (int)d;'))).toMatchObject({
      code: 'ub.float_conversion',
      args: { type: 'int' },
    });
    expect(ub(main('double d = -1.0; unsigned int u = d; return 0;'))).toMatchObject({
      code: 'ub.float_conversion',
      args: { type: 'unsigned int' },
    });
    expect(ub(main('long x = 9223372036854775807L; return x + 1 == 0;'))).toMatchObject({
      code: 'ub.signed_overflow',
      args: { type: 'long' },
    });
    expect(ub('int g = 0; int main(void) { return g++ + g; }')).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'g' },
    });
  });

  it('executes 0.3 arrays, pointers, provenance, indirect sequencing, and memory UBs', () => {
    // Multi-dimensional arrays, brace elision, decay, sizeof, and string literal init.
    expect(
      status(
        main(
          'int m[2][3] = {1, 2, 3, 4}; char s[] = "hi"; return m[1][0] + m[1][1] + sizeof(m) + s[2];',
        ),
      ),
    ).toBe(4 + 0 + 24 + 0);

    // Pointers, arithmetic, relational comparisons, self-referential initializer.
    expect(
      status(
        main(
          'int a[4] = {10, 20, 30, 40}; int *p = a + 1; void *self = &self; p += 2; return (*p == 40) + ((p - a) == 3) + (self == &self) + (a < p);',
        ),
      ),
    ).toBe(4);

    // unsigned char preserves unwritten bytes and pointer provenance across copies.
    expect(
      status(
        main(
          'int x = 7; int *p = &x, *q; unsigned char *sp = (unsigned char *)&p, *dp = (unsigned char *)&q; for (int i = 0; i < 8; i++) dp[i] = sp[i]; return *q;',
        ),
      ),
    ).toBe(7);
    expect(status(main('unsigned char a; unsigned char b = a; return 0;'))).toBe(0);
    expect(ub(main('unsigned char a; unsigned char b = a; return b;'))?.code).toBe(
      'ub.uninitialized_read',
    );

    // Corrupted pointer bytes produce ub.invalid_pointer on use.
    expect(
      ub(
        main(
          'int x = 1; int *p = &x; unsigned char *b = (unsigned char *)&p; b[0] = 0; return *p;',
        ),
      )?.code,
    ).toBe('ub.invalid_pointer');

    // Out-of-bounds, null dereference, const write, string literal write, loop dangling pointer.
    expect(ub(main('int a[2] = {1, 2}; return a[2];'))).toMatchObject({
      code: 'ub.out_of_bounds',
      args: { size: 8, offset: 8, name: 'a' },
    });
    expect(ub(main('int *p = 0; return *p;'))?.code).toBe('ub.null_dereference');
    expect(ub(main('const int c = 1; int *p = (int *)&c; *p = 2; return c;'))).toMatchObject({
      code: 'ub.const_write',
      args: { name: 'c' },
    });
    expect(ub(main('char *s = (char *)"abc"; s[0] = 65; return 0;'))?.code).toBe(
      'ub.string_literal_write',
    );
    expect(
      ub(
        main(
          'int *saved; for (int i = 0; i < 1; i++) { int local = 5; saved = &local; } return *saved;',
        ),
      ),
    ).toMatchObject({
      code: 'ub.dangling_pointer',
      args: { name: 'local' },
    });
    // Comparing dangling pointer with == / != is not a use; comparing with < is.
    expect(status(main('int *p; { int x = 1; p = &x; } return p != 0;'))).toBe(1);
    expect(ub(main('int *p; int y = 2; { int x = 1; p = &x; } return p < &y;'))?.code).toBe(
      'ub.dangling_pointer',
    );

    // Indirect ub.unsequenced (subscript & deref).
    expect(ub(main('int a[2] = {1, 2}; a[0] = a[0]++; return 0;'))).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'a' },
    });
    expect(ub(main('int x = 1; int *p = &x; *p = x++; return 0;'))).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'x' },
    });
    expect(ub(main('int a[3] = {0}; int i = 0; a[i] = i++; return 0;'))).toMatchObject({
      code: 'ub.unsequenced',
      args: { name: 'i' },
    });

    // int main(int argc, char *argv[]) has argc == 1, mutable argv[0] == "main", argv[1] == NULL.
    expect(
      status(
        'int main(int argc, char *argv[]) { argv[0][0] = 77; return argc == 1 && argv[0][0] == 77 && argv[0][1] == 97 && argv[1] == 0; }',
      ),
    ).toBe(1);
  });

  it('executes 0.5 structs, unions, enums, designated initializers, and runtime sequencing', () => {
    // Struct/union pass, return, and assign by value, copying uninitialized padding/members cleanly.
    expect(
      status(`
        #include <stddef.h>
        struct Pair { char tag; int val; char buf[3]; };
        struct Pair make_pair(int v) {
          struct Pair p = { .val = v, .buf = "ok", .tag = 'P' };
          return p;
        }
        int take_pair(struct Pair p) {
          struct Pair q = p;
          return q.tag == 'P' && q.val == 7 && q.buf[1] == 'k' && make_pair(9).buf[0] == 'o';
        }
        int main(void) {
          struct Pair raw;
          raw.tag = 5;
          struct Pair copy = raw;
          union U { int i; struct { short a; short b; } s; } u = { .i = 0x11223344, .s = { .a = 12 } };
          return take_pair(make_pair(7)) && copy.tag == 5 && u.s.a == 12 && u.s.b == 0
            && offsetof(struct Pair, val) == 4 && offsetof(struct Pair, buf[2]) == 10;
        }
      `),
    ).toBe(1);

    // Trapping only on reading uninitialized scalar copied through struct assignment.
    expect(
      ub(
        'struct S { int a; int b; }; int main(void) { struct S x; x.a = 1; struct S y = x; return y.b; }',
      )?.code,
    ).toBe('ub.uninitialized_read');

    // Temporary array decay on non-lvalue struct access dies at end of full expression.
    expect(
      ub(
        'struct S { int a[2]; }; struct S f(void) { struct S s = {{4, 5}}; return s; } int main(void) { int *p = f().a; return *p; }',
      )?.code,
    ).toBe('ub.dangling_pointer');

    // Disjoint struct member accesses are allowed; overlapping or whole-struct unsequenced accesses fail.
    expect(
      status(
        'struct S { int x; int y; }; int main(void) { struct S s = {1, 2}; s.x = s.y++; return s.x * 10 + s.y; }',
      ),
    ).toBe(23);
    expect(
      ub(
        'struct S { int x; int y; }; int main(void) { struct S s = {1, 2}; s.x = s.x++; return 0; }',
      )?.code,
    ).toBe('ub.unsequenced');
    expect(
      ub('union U { int a; int b; }; int main(void) { union U u = {1}; u.a = u.b++; return 0; }')
        ?.code,
    ).toBe('ub.unsequenced');
    expect(
      ub(
        'struct S { int x; }; int main(void) { struct S s = {1}, t = {2}; s = (s = t); return s.x; }',
      )?.code,
    ).toBe('ub.unsequenced');

    // const member of non-const struct is not enforced at runtime via cast; const struct object IS.
    expect(
      status(
        'struct S { const int x; int y; }; int main(void) { struct S s = {1, 2}; *(int *)&s.x = 9; return s.x; }',
      ),
    ).toBe(9);
    expect(
      ub(
        'struct S { int x; }; int main(void) { const struct S s = {1}; *(int *)&s.x = 9; return s.x; }',
      ),
    ).toMatchObject({ code: 'ub.const_write', args: { name: 's' } });

    // Local aggregate initializer yields step by step accurately across small slice sizes.
    const slow = run(
      'struct Big { int arr[8]; }; int main(void) { struct Big b = { .arr[5] = 42 }; return b.arr[5]; }',
      { steps: 100 },
      3,
    );
    expect(slow.status).toBe(42);
    const out = run(
      'struct Big { int arr[64]; }; int main(void) { struct Big b = { .arr[5] = 42 }; return b.arr[5]; }',
      { steps: 10 },
      3,
    );
    expect(out.diagnostic?.code).toBe('limit.steps');
  });

  it('executes 0.10 function pointers with deterministic addresses, provenance, library targets, and UB checks', () => {
    // Deterministic code addresses starting at 0x200000, 16 bytes apart.
    expect(
      run(
        `#include <stdio.h>
        #include <stdint.h>
        int first(void) { return 1; }
        int second(void) { return 2; }
        int main(void) {
          printf("0x%lx 0x%lx\\n", (unsigned long)(uintptr_t)first, (unsigned long)(uintptr_t)second);
          return 0;
        }`,
      ).output,
    ).toBe('0x200000 0x200010\n');

    // Byte-by-byte provenance preserved via memcpy and unsigned char loop.
    expect(
      status(`
        #include <string.h>
        int add1(int x) { return x + 1; }
        int main(void) {
          int (*src)(int) = add1;
          int (*dst)(int);
          memcpy(&dst, &src, sizeof(dst));
          int (*dst2)(int);
          unsigned char *s = (unsigned char *)&dst;
          unsigned char *d = (unsigned char *)&dst2;
          for (int i = 0; i < 8; i++) d[i] = s[i];
          return dst2(41);
        }
      `),
    ).toBe(42);

    // Corrupted function pointer stops with ub.invalid_pointer.
    expect(
      ub(`
        int add1(int x) { return x + 1; }
        int main(void) {
          int (*fp)(int) = add1;
          unsigned char *b = (unsigned char *)&fp;
          b[0] = 0;
          return fp(1);
        }
      `)?.code,
    ).toBe('ub.invalid_pointer');

    // Smuggling a function pointer into an object pointer via memcpy fails on use and free.
    expect(
      ub(`
        #include <string.h>
        int add1(int x) { return x + 1; }
        int main(void) {
          int (*fp)(int) = add1;
          int *p;
          memcpy(&p, &fp, sizeof(p));
          return *p;
        }
      `)?.code,
    ).toBe('ub.invalid_pointer');
    expect(
      ub(`
        #include <stdlib.h>
        #include <string.h>
        int add1(int x) { return x + 1; }
        int main(void) {
          int (*fp)(int) = add1;
          void *p;
          memcpy(&p, &fp, sizeof(p));
          free(p);
          return 0;
        }
      `)?.code,
    ).toBe('ub.invalid_free');

    // Smuggling an object pointer into a function pointer via memcpy fails with ub.invalid_pointer.
    expect(
      ub(`
        #include <string.h>
        int main(void) {
          int x = 1;
          int *p = &x;
          int (*fp)(int);
          memcpy(&fp, &p, sizeof(fp));
          return fp(1);
        }
      `)?.code,
    ).toBe('ub.invalid_pointer');

    // Calling NULL stops with ub.null_dereference.
    expect(ub('int main(void) { int (*fp)(void) = 0; return fp(); }')?.code).toBe(
      'ub.null_dereference',
    );

    // Calling through an incompatible function-pointer cast stops with ub.incompatible_call.
    expect(
      ub(`
        int add(int a, int b) { return a + b; }
        int main(void) {
          int (*wrong)(int) = (int (*)(int))add;
          return wrong(5);
        }
      `),
    ).toMatchObject({
      code: 'ub.incompatible_call',
      args: { expected: 'int (int)', actual: 'int (int, int)' },
    });

    // Casting to another function-pointer type and back succeeds.
    expect(
      status(`
        int mul2(int x) { return x * 2; }
        int main(void) {
          void (*raw)(void) = (void (*)(void))mul2;
          int (*ok)(int) = (int (*)(int))raw;
          return ok(21);
        }
      `),
    ).toBe(42);

    // Unsequenced callee and argument triggers ub.unsequenced.
    expect(
      ub(`
        int id(int x) { return x; }
        int main(void) {
          int (*ops[2])(int) = { id, id };
          int i = 0;
          return ops[i++](i);
        }
      `),
    ).toMatchObject({ code: 'ub.unsequenced', args: { name: 'i' } });

    // Non-variadic subset library functions called through function pointers.
    const lib = run(`
      #include <stdlib.h>
      #include <string.h>
      #include <stdio.h>
      int main(void) {
        size_t (*len_fn)(const char *) = strlen;
        int (*cmp_fn)(const char *, const char *) = &strcmp;
        int (*put_fn)(int) = putchar;
        void *(*alloc_fn)(size_t) = malloc;
        void (*free_fn)(void *) = free;
        void (*exit_fn)(int) = exit;
        char *buf = alloc_fn(4);
        buf[0] = 'o';
        buf[1] = 'k';
        buf[2] = '\\0';
        put_fn(buf[0]);
        put_fn(buf[1]);
        int ok = len_fn(buf) == 2 && cmp_fn(buf, "ok") == 0;
        free_fn(buf);
        exit_fn(ok ? 7 : 1);
        return 0;
      }
    `);
    expect(lib.output).toBe('ok');
    expect(lib.status).toBe(7);
  });
});
