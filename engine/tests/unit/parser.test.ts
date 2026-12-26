import { describe, expect, it } from 'vitest';
import type { TranslationUnit } from '../../src/ast';
import { type Diagnostic, DiagnosticError } from '../../src/diagnostic';
import { Lexer } from '../../src/lexer';
import { Parser } from '../../src/parser';
import { Preprocessor } from '../../src/preprocessor';
import { SourceFile } from '../../src/source';
import { Steps } from '../../src/steps';
import { TokenStream } from '../../src/tokens';

function parser(text: string, nesting = 256, budget = 1_000_000): { parser: Parser; steps: Steps } {
  const steps = new Steps(budget);
  const lexer = new Lexer(new SourceFile('main.c', text), steps);
  const tokens = new TokenStream(new Preprocessor(lexer, steps), steps);
  return { parser: new Parser(tokens, steps, nesting), steps };
}

/** Parses to the end, pausing every `slice` steps; returns the tree and the pauses. */
function parse(
  text: string,
  slice = 1_000_000,
  nesting = 256,
): { unit: TranslationUnit; pauses: number } {
  const { parser: p, steps } = parser(text, nesting);
  const run = p.parse();
  let pauses = 0;
  for (;;) {
    p.pauseAt = steps.used + slice;
    const result = run.next();
    if (result.done) return { unit: result.value, pauses };
    pauses++;
  }
}

function parseError(text: string, nesting = 256): Diagnostic | undefined {
  try {
    parse(text, 1_000_000, nesting);
  } catch (error) {
    if (error instanceof DiagnosticError) return error.diagnostic;
    throw error;
  }
  return undefined;
}

/** The tree without ranges, to compare shapes. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value instanceof Uint8Array) return Array.from(value);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !['range', 'nameRange', 'tagRange', 'memberRange', 'label'].includes(key))
      .map(([key, item]) => [key, shape(item)]),
  );
}

/** The shape of the only statement of `int main(void) { ... }`. */
function statement(body: string): unknown {
  const [main] = parse(`int main(void) { ${body} }`).unit.items;
  return shape(main?.kind === 'function' ? main.body.items[0] : undefined);
}

function expression(text: string): unknown {
  return (statement(`${text};`) as { expression: unknown }).expression;
}

const construct = (text: string): string | number | undefined => {
  const diagnostic = parseError(text);
  return diagnostic?.code === 'unsupported.construct'
    ? diagnostic.args.construct
    : diagnostic?.code;
};
const inMain = (body: string) => construct(`int main(void) { ${body} }`);

const name = (n: string) => ({ kind: 'name', name: n });
const typeName = (base: string, extra: Record<string, unknown> = {}, parts: unknown[] = []) => ({
  kind: 'type_name',
  specifier: { kind: 'scalar', base, ...extra },
  parts,
});
const typedefRef = (n: string, extra: Record<string, unknown> = {}, parts: unknown[] = []) => ({
  kind: 'type_name',
  specifier: { kind: 'typedef_ref', name: n, ...extra },
  parts,
});
const constant = (value: number | bigint, base = 'int') => ({
  kind: 'constant',
  value: typeof value === 'number' && base !== 'float' && base !== 'double' ? BigInt(value) : value,
  type: { kind: 'scalar', base },
});

describe('Parser', () => {
  it('parses function definitions, prototypes and includes', () => {
    const { unit } = parse(
      '#include <stdio.h>\nint add(int a, int);\nvoid f() {}\nint main(void) { return 0; }',
    );
    expect(shape(unit.items)).toEqual([
      { kind: 'include', header: 'stdio.h' },
      {
        kind: 'declaration',
        type: typeName('int'),
        declarators: [
          {
            name: 'add',
            parts: [
              {
                kind: 'function',
                params: {
                  params: [{ type: typeName('int'), name: 'a' }, { type: typeName('int') }],
                  variadic: false,
                },
              },
            ],
          },
        ],
      },
      {
        kind: 'function',
        type: typeName('void'),
        declarator: {
          name: 'f',
          parts: [{ kind: 'function', params: { params: [], variadic: false } }],
        },
        body: { kind: 'block', items: [] },
      },
      {
        kind: 'function',
        type: typeName('int'),
        declarator: {
          name: 'main',
          parts: [{ kind: 'function', params: { params: [], variadic: false } }],
        },
        body: { kind: 'block', items: [{ kind: 'return', value: constant(0n, 'int') }] },
      },
    ]);
  });

  it('gives nodes their ranges', () => {
    const { unit } = parse('int main(void) {\n  return 1 + 2;\n}');
    const main = unit.items[0];
    expect(main?.range).toEqual({
      file: 'main.c',
      start: { line: 1, column: 1 },
      end: { line: 3, column: 2 },
    });
    const ret = main?.kind === 'function' ? main.body.items[0] : undefined;
    expect(ret?.kind === 'return' && ret.value?.range).toEqual({
      file: 'main.c',
      start: { line: 2, column: 10 },
      end: { line: 2, column: 15 },
    });
  });

  it('parses declarations with initializers', () => {
    expect(statement('int a = 1, b, c = {2,};')).toEqual({
      kind: 'declaration',
      type: typeName('int'),
      declarators: [
        { name: 'a', parts: [], init: constant(1n, 'int') },
        { name: 'b', parts: [] },
        { name: 'c', parts: [], init: { kind: 'list', items: [{ value: constant(2n, 'int') }] } },
      ],
    });
    expect(statement('int (x);')).toMatchObject({ declarators: [{ name: 'x', parts: [] }] });
    expect(statement('int f(void), (g)(int);')).toMatchObject({
      declarators: [
        { name: 'f' },
        {
          name: 'g',
          parts: [{ kind: 'function', params: { params: [{ type: typeName('int') }] } }],
        },
      ],
    });
    expect(shape(parse('int f(int, ...);').unit.items[0])).toMatchObject({
      declarators: [{ parts: [{ kind: 'function', params: { variadic: true } }] }],
    });
  });

  it('parses phase 0.2 types, globals, static, const, casts, sizeof, _Alignof, _Static_assert, and bitwise ops', () => {
    expect(shape(parse('static const unsigned long long x = 1ULL;').unit.items[0])).toEqual({
      kind: 'declaration',
      storage: 'static',
      type: typeName('unsigned long long', { const: true }),
      declarators: [{ name: 'x', parts: [], init: constant(1n, 'unsigned long long') }],
    });
    expect(
      shape(
        parse('signed char c; short int s; long signed l; float f; double d; _Bool b;').unit.items,
      ),
    ).toMatchObject([
      { type: typeName('signed char') },
      { type: typeName('short') },
      { type: typeName('long') },
      { type: typeName('float') },
      { type: typeName('double') },
      { type: typeName('_Bool') },
    ]);
    expect(
      shape(
        parse('#include <stdint.h>\n#include <stddef.h>\nint32_t a; size_t b;').unit.items.slice(2),
      ),
    ).toEqual([
      {
        kind: 'declaration',
        type: typedefRef('int32_t'),
        declarators: [{ name: 'a', parts: [] }],
      },
      {
        kind: 'declaration',
        type: typedefRef('size_t'),
        declarators: [{ name: 'b', parts: [] }],
      },
    ]);
    expect(shape(parse('_Static_assert(1, "ok");').unit.items[0])).toEqual({
      kind: 'static_assert',
      test: constant(1n, 'int'),
      message: [0x6f, 0x6b],
    });
    expect(expression('(double)(int) -x')).toEqual({
      kind: 'cast',
      type: typeName('double'),
      operand: {
        kind: 'cast',
        type: typeName('int'),
        operand: { kind: 'unary', operator: '-', operand: name('x') },
      },
    });
    expect(expression('sizeof(int) + sizeof x + _Alignof(double)')).toEqual({
      kind: 'binary',
      operator: '+',
      left: {
        kind: 'binary',
        operator: '+',
        left: { kind: 'sizeof', operand: typeName('int') },
        right: { kind: 'sizeof', operand: name('x') },
      },
      right: { kind: 'alignof', type: typeName('double') },
    });
    expect(expression('~a & b ^ c | d << 1 >> 2')).toMatchObject({
      kind: 'binary',
      operator: '|',
      left: {
        kind: 'binary',
        operator: '^',
        left: {
          kind: 'binary',
          operator: '&',
          left: { kind: 'unary', operator: '~', operand: name('a') },
          right: name('b'),
        },
        right: name('c'),
      },
      right: {
        kind: 'binary',
        operator: '>>',
        left: { kind: 'binary', operator: '<<', left: name('d'), right: constant(1n, 'int') },
        right: constant(2n, 'int'),
      },
    });
    expect(expression('a &= 1')).toMatchObject({ kind: 'assign', operator: '&=' });
    // Shadowing a header typedef inside a block makes `(size_t)` a parenthesized expression.
    expect(statement('\n#include <stddef.h>\nint size_t = 1; (size_t);')).toBeDefined();
    const shadowed = parse(
      '#include <stddef.h>\nint main(void) { int size_t = 1; return (size_t) + 2; }',
    );
    expect(shape(shadowed.unit.items[1])).toMatchObject({
      body: {
        items: [
          { kind: 'declaration', type: typeName('int'), declarators: [{ name: 'size_t' }] },
          { kind: 'return', value: { kind: 'binary', operator: '+', left: name('size_t') } },
        ],
      },
    });
  });

  it('follows operator precedence and associativity', () => {
    expect(expression('a = b += 1 + 2 * 3 - 4')).toEqual({
      kind: 'assign',
      operator: '=',
      target: name('a'),
      value: {
        kind: 'assign',
        operator: '+=',
        target: name('b'),
        value: {
          kind: 'binary',
          operator: '-',
          left: {
            kind: 'binary',
            operator: '+',
            left: constant(1),
            right: { kind: 'binary', operator: '*', left: constant(2), right: constant(3) },
          },
          right: constant(4),
        },
      },
    });
    expect(expression('a || b && c == d < e')).toEqual({
      kind: 'binary',
      operator: '||',
      left: name('a'),
      right: {
        kind: 'binary',
        operator: '&&',
        left: name('b'),
        right: {
          kind: 'binary',
          operator: '==',
          left: name('c'),
          right: { kind: 'binary', operator: '<', left: name('d'), right: name('e') },
        },
      },
    });
    expect(expression('a ? b : c ? d : e')).toEqual({
      kind: 'conditional',
      test: name('a'),
      consequent: name('b'),
      alternative: {
        kind: 'conditional',
        test: name('c'),
        consequent: name('d'),
        alternative: name('e'),
      },
    });
    expect(expression('(a, b), c')).toMatchObject({
      operator: ',',
      left: { operator: ',', left: name('a'), right: name('b') },
      right: name('c'),
    });
  });

  it('parses unary, postfix and call expressions', () => {
    expect(expression('-!+x')).toEqual({
      kind: 'unary',
      operator: '-',
      operand: {
        kind: 'unary',
        operator: '!',
        operand: { kind: 'unary', operator: '+', operand: name('x') },
      },
    });
    expect(expression('++i + j--')).toEqual({
      kind: 'binary',
      operator: '+',
      left: { kind: 'increment', operator: '++', prefix: true, operand: name('i') },
      right: { kind: 'increment', operator: '--', prefix: false, operand: name('j') },
    });
    expect(expression('f(1, g(), "s" "t", \'a\')')).toEqual({
      kind: 'call',
      callee: name('f'),
      args: [
        constant(1),
        { kind: 'call', callee: name('g'), args: [] },
        { kind: 'string', bytes: [0x73, 0x74] },
        constant(97),
      ],
    });
  });

  it('parses every statement of 0.1', () => {
    expect(statement('if (a) ; else { b; }')).toEqual({
      kind: 'if',
      test: name('a'),
      consequent: { kind: 'empty' },
      alternative: { kind: 'block', items: [{ kind: 'expression', expression: name('b') }] },
    });
    expect(statement('while (a) break;')).toEqual({
      kind: 'while',
      test: name('a'),
      body: { kind: 'break' },
    });
    expect(statement('do continue; while (a);')).toEqual({
      kind: 'do',
      body: { kind: 'continue' },
      test: name('a'),
    });
    expect(statement('for (int i = 0; i < 3; i++) ;')).toMatchObject({
      kind: 'for',
      init: { kind: 'declaration', declarators: [{ name: 'i' }] },
      test: { operator: '<' },
      step: { kind: 'increment' },
      body: { kind: 'empty' },
    });
    expect(statement('for (;;) ;')).toEqual({ kind: 'for', body: { kind: 'empty' } });
    expect(statement('switch (a) { case 1: default: return; }')).toEqual({
      kind: 'switch',
      test: name('a'),
      body: {
        kind: 'block',
        items: [
          { kind: 'case', value: constant(1), body: { kind: 'default', body: { kind: 'return' } } },
        ],
      },
    });
    expect(statement('\n#include <stdlib.h>\n')).toEqual({ kind: 'include', header: 'stdlib.h' });
  });

  it('reports syntax errors', () => {
    expect(parseError('int main(void) { return 0 }')).toEqual({
      code: 'syntax.expected_token',
      args: { token: ';' },
      range: { file: 'main.c', start: { line: 1, column: 27 }, end: { line: 1, column: 28 } },
    });
    expect(parseError('int main(void) {')).toMatchObject({
      code: 'syntax.expected_token',
      args: { token: '}' },
      range: { start: { line: 1, column: 17 }, end: { line: 1, column: 17 } },
    });
    expect(inMain('return ;;)')).toBe('syntax.expected_expression');
    expect(inMain('x = ;')).toBe('syntax.expected_expression');
    expect(inMain('int x = {};')).toBe('syntax.expected_expression');
    expect(inMain('int 5;')).toBe('syntax.expected_identifier');
    expect(construct('main(void) {}')).toBe('syntax.expected_type');
    expect(construct('int f(int a, b);')).toBe('syntax.expected_type');
    expect(construct('int f(...);')).toBe('syntax.expected_type');
    expect(construct('}')).toBe('syntax.expected_declaration');
    expect(construct('int x(void);;')).toBe('syntax.expected_declaration');
    expect(inMain('if (1) int x;')).toBe('syntax.expected_statement');
    expect(inMain('switch (1) { case 1: int x; }')).toBe('syntax.expected_statement');
    expect(construct('int int x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('void int f(void);')).toBe('syntax.invalid_type_specifiers');
    expect(construct('short double x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('unsigned float x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('long long long x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('static static int x;')).toBe('syntax.invalid_storage_class');
    expect(construct('int f(static int x);')).toBe('syntax.invalid_storage_class');
    expect(inMain('for (static int i = 0; i < 1; i++) ;')).toBe('syntax.invalid_storage_class');
    expect(inMain('int x = (static int)1;')).toBe('syntax.invalid_storage_class');
    expect(construct('const x;')).toBe('syntax.expected_type');
    expect(construct('_Static_assert(1, 2);')).toBe('syntax.expected_string');
    expect(inMain('if (1) _Static_assert(1, "x");')).toBe('syntax.expected_statement');
    expect(inMain('++(int)x;')).toBe('syntax.expected_expression');
    expect(parseError('int;')).toMatchObject({
      code: 'syntax.empty_declaration',
      range: { start: { column: 1 }, end: { column: 5 } },
    });
    expect(inMain('do ; for')).toBe('syntax.expected_token');
  });

  it('parses phase 0.3 arrays, pointers, pointer expressions, and subscripts', () => {
    expect(statement('int a[2][3];')).toMatchObject({
      declarators: [
        {
          name: 'a',
          parts: [
            { kind: 'array', size: constant(2) },
            { kind: 'array', size: constant(3) },
          ],
        },
      ],
    });
    expect(statement('const int * const *p;')).toMatchObject({
      type: typeName('int', { const: true }),
      declarators: [
        {
          name: 'p',
          parts: [
            { kind: 'pointer', const: false },
            { kind: 'pointer', const: true },
          ],
        },
      ],
    });
    expect(statement('int (*p)[3];')).toMatchObject({
      type: typeName('int'),
      declarators: [
        {
          name: 'p',
          parts: [
            { kind: 'pointer', const: false },
            { kind: 'array', size: constant(3) },
          ],
        },
      ],
    });
    expect(statement('int *a[3];')).toMatchObject({
      type: typeName('int'),
      declarators: [
        {
          name: 'a',
          parts: [
            { kind: 'array', size: constant(3) },
            { kind: 'pointer', const: false },
          ],
        },
      ],
    });
    expect(parse('int *f(void) { return 0; }').unit.items[0]).toMatchObject({
      kind: 'function',
      declarator: {
        name: 'f',
        parts: [{ kind: 'function' }, { kind: 'pointer', const: false }],
      },
    });
    expect(expression('(const char *)0')).toMatchObject({
      kind: 'cast',
      type: typeName('char', { const: true }, [{ kind: 'pointer', const: false }]),
    });
    expect(expression('*&a[i]')).toEqual({
      kind: 'deref',
      operand: {
        kind: 'address',
        operand: { kind: 'subscript', left: name('a'), right: name('i') },
      },
    });
  });

  it('parses phase 0.5 structs, unions, enums, typedefs, members, designated initializers, and offsetof', () => {
    expect(
      shape(
        parse('typedef struct Point { int x, y; } Point; Point p = { .y = 2, .x = 1 };').unit.items,
      ),
    ).toEqual([
      {
        kind: 'declaration',
        storage: 'typedef',
        type: {
          kind: 'type_name',
          specifier: {
            kind: 'record',
            recordKind: 'struct',
            tag: 'Point',
            items: [
              {
                kind: 'member_decl',
                type: typeName('int'),
                declarators: [
                  { name: 'x', parts: [] },
                  { name: 'y', parts: [] },
                ],
              },
            ],
          },
          parts: [],
        },
        declarators: [{ name: 'Point', parts: [] }],
      },
      {
        kind: 'declaration',
        type: typedefRef('Point'),
        declarators: [
          {
            name: 'p',
            parts: [],
            init: {
              kind: 'list',
              items: [
                { designators: [{ kind: 'field', name: 'y' }], value: constant(2) },
                { designators: [{ kind: 'field', name: 'x' }], value: constant(1) },
              ],
            },
          },
        ],
      },
    ]);
    expect(shape(parse('enum Color { RED, GREEN = 2, };').unit.items[0])).toEqual({
      kind: 'declaration',
      type: {
        kind: 'type_name',
        specifier: {
          kind: 'enum',
          tag: 'Color',
          enumerators: [{ name: 'RED' }, { name: 'GREEN', value: constant(2) }],
        },
        parts: [],
      },
      declarators: [],
    });
    expect(shape(parse('union U { int i; double d; };').unit.items[0])).toMatchObject({
      type: { specifier: { kind: 'record', recordKind: 'union', tag: 'U' } },
      declarators: [],
    });
    expect(expression('p->next->x')).toEqual({
      kind: 'member',
      arrow: true,
      member: 'x',
      object: { kind: 'member', arrow: true, member: 'next', object: name('p') },
    });
    expect(statement('int a[3] = { [1].x = 5 };')).toMatchObject({
      declarators: [
        {
          init: {
            kind: 'list',
            items: [
              {
                designators: [
                  { kind: 'index', index: constant(1) },
                  { kind: 'field', name: 'x' },
                ],
                value: constant(5),
              },
            ],
          },
        },
      ],
    });
    expect(
      shape(
        parse('#include <stddef.h>\nint main(void) { return (int)offsetof(struct S, a[1].b); }')
          .unit.items[1],
      ),
    ).toMatchObject({
      body: {
        items: [
          {
            kind: 'return',
            value: {
              kind: 'cast',
              operand: {
                kind: 'offsetof',
                designator: [
                  { kind: 'field', name: 'a' },
                  { kind: 'index', index: constant(1) },
                  { kind: 'field', name: 'b' },
                ],
              },
            },
          },
        ],
      },
    });
    expect(construct('struct S {};')).toBe('syntax.empty_struct');
    expect(construct('enum E {};')).toBe('syntax.empty_enum');
    expect(construct('struct { int x; };')).toBe('syntax.empty_declaration');
    expect(construct('typedef int;')).toBe('syntax.empty_declaration');
    expect(construct('typedef int f(void) {}')).toBe('syntax.invalid_storage_class');
    expect(construct('static struct S { int x; };')).toBe('syntax.invalid_storage_class');
    expect(construct('unsigned struct S { int x; } x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('struct S unsigned x;')).toBe('syntax.invalid_type_specifiers');
    expect(construct('struct S { int x : 3; };')).toBe('bit_field');
    expect(construct('struct S { int : 0; };')).toBe('bit_field');
    expect(construct('struct S { struct { int x; }; int y; };')).toBe('anonymous_member');
    expect(inMain('typedef struct P { int x; } P; return (P){ .x = 1 }.x;')).toBe(
      'compound_literal',
    );
  });

  it('parses extern declarations and rejects invalid placements', () => {
    expect(parseError('extern int x;')).toBeUndefined();
    expect(parseError('extern int x = 1;')).toBeUndefined();
    expect(parseError('extern int f(void);')).toBeUndefined();
    expect(parseError('extern int f(void) { return 0; }')).toBeUndefined();
    expect(parseError('int main(void) { extern int x; return x; }')).toBeUndefined();
    expect(construct('extern static int x;')).toBe('syntax.invalid_storage_class');
    expect(construct('static extern int x;')).toBe('syntax.invalid_storage_class');
    expect(construct('extern extern int x;')).toBe('syntax.invalid_storage_class');
    expect(construct('extern struct S { int x; };')).toBe('syntax.invalid_storage_class');
    expect(construct('void f(extern int x);')).toBe('syntax.invalid_storage_class');
    expect(inMain('for (extern int i = 0; i < 1; i++) ;')).toBe('syntax.invalid_storage_class');
    expect(construct('struct S { extern int x; };')).toBe('syntax.invalid_storage_class');
    expect(inMain('return (extern int)1;')).toBe('syntax.invalid_storage_class');
  });

  it('answers constructs of later phases with their keys', () => {
    expect(inMain('int * restrict p;')).toBe('restrict');
    expect(inMain('int * volatile p;')).toBe('volatile');
    expect(construct('void f(int a[*]);')).toBe('vla');
  });

  it('parses function pointer declarators, parameters, typedefs, members, arrays, and casts', () => {
    expect(parseError('int main(void) { int (*f)(int); return f == 0; }')).toBeUndefined();
    expect(parseError('int g(int f(int));')).toBeUndefined();
    expect(parseError('int g(int (int));')).toBeUndefined();
    expect(parseError('typedef int (*Op)(int, int);')).toBeUndefined();
    expect(parseError('typedef int Fn(int);')).toBeUndefined();
    expect(parseError('struct S { int (*cb)(int); };')).toBeUndefined();
    expect(parseError('int (*ops[4])(int, int);')).toBeUndefined();
    expect(parseError('int (*choose(int k))(int, int) { return 0; }')).toBeUndefined();
    expect(parseError('void (*(*f)(void))(int);')).toBeUndefined();
    expect(
      parseError('int main(void) { return (int (*)(int))0 == 0 && sizeof(int (*)(int)) == 8; }'),
    ).toBeUndefined();
  });

  it('answers constructs not supported at all with their keys', () => {
    expect(parseError('int main(void) { goto end; }')).toMatchObject({
      args: { construct: 'goto' },
      range: { start: { column: 18 }, end: { column: 27 } },
    });
    expect(inMain('end: ;')).toBe('goto');
    expect(construct('int f(int a, ...) { return a; }')).toBe('variadic_function');
    expect(construct('int f(a) int a; { return a; }')).toBe('old_style_definition');
    expect(inMain('int g(void) { return 1; }')).toBe('extension');
    expect(inMain('return ({ 1; });')).toBe('extension');
    expect(inMain('switch (1) { case 1 ... 3: ; }')).toBe('extension');
    expect(parseError('int f(void) __attribute__((noreturn));')).toMatchObject({
      args: { construct: 'extension' },
      range: { start: { column: 13 }, end: { column: 38 } },
    });
    expect(inMain('__typeof__(1) x;')).toBe('extension');
    expect(inMain('return (int){1};')).toBe('compound_literal');
    expect(inMain('long double d;')).toBe('long_double');
    expect(inMain('double long d;')).toBe('long_double');
    expect(inMain('++(int){1};')).toBe('compound_literal');
    expect(parseError('int main(void) { int **p, q; }')).toBeUndefined();
    expect(parseError('int main(void) {\n  int g(void) { return 1; }\n}')).toMatchObject({
      args: { construct: 'extension' },
      range: { start: { line: 2, column: 3 }, end: { line: 2, column: 28 } },
    });
    expect(parseError('int f(int a, ...) { return a; }')).toMatchObject({
      range: { start: { column: 1 }, end: { column: 32 } },
    });
    for (const keyword of [
      'volatile',
      'register',
      'auto',
      'inline',
      '_Noreturn',
      '_Thread_local',
    ]) {
      expect(construct(`${keyword} int f(void);`)).toBe(keyword);
    }
    expect(inMain('_Atomic(int) x;')).toBe('_Atomic');
    expect(inMain('_Alignas(4) int x;')).toBe('_Alignas');
    expect(inMain('return _Generic(1, int: 2);')).toBe('_Generic');
  });

  it('limits nesting, and counts operator chains as nesting', () => {
    const deep = (levels: number) =>
      `int main(void) { return ${'('.repeat(levels)}1${')'.repeat(levels)}; }`;
    expect(parseError(deep(5), 10)).toBeUndefined();
    // The block, the return statement, then each parenthesis: the ninth is level 11.
    expect(parseError(deep(9), 10)).toEqual({
      code: 'limit.nesting',
      args: { limit: 10 },
      range: { file: 'main.c', start: { line: 1, column: 33 }, end: { line: 1, column: 34 } },
    });
    expect(parseError(`int main(void) { return 1${' + 1'.repeat(20)}; }`, 10)?.code).toBe(
      'limit.nesting',
    );
    expect(parseError(`int main(void) ${'{'.repeat(20)}${'}'.repeat(20)}`, 10)?.code).toBe(
      'limit.nesting',
    );
    expect(parseError(`int ${'('.repeat(20)}f${')'.repeat(20)}(void);`, 10)?.code).toBe(
      'limit.nesting',
    );
    // Deep enough to overflow the JavaScript stack of an unlimited recursive parser.
    expect(parseError(deep(100_000).slice(0, 250_000))?.code).toBe('limit.nesting');
  });

  it('charges one step per node and pauses between slices with the same result', () => {
    const text = 'int main(void) { int a = 1; while (a < 10) a = a + 1; return a; }';
    const whole = parse(text);
    const sliced = parse(text, 3);
    expect(whole.pauses).toBe(0);
    expect(sliced.pauses).toBeGreaterThan(5);
    expect(sliced.unit).toEqual(whole.unit);

    const { parser: p, steps } = parser('int f(void);');
    p.pauseAt = Number.POSITIVE_INFINITY;
    p.parse().next();
    // Tokens: int f ( void ) ; — nodes: parameter list, declarator, declaration.
    expect(steps.used).toBe(6 + 3);
  });
});
