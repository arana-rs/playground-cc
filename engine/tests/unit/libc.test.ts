import { describe, expect, it } from 'vitest';
import { DebugSession } from '../../src/debug/session';
import type { Diagnostic } from '../../src/diagnostic';
import { LIMITS, type Limits } from '../../src/limits';
import { MemoryViewSession } from '../../src/memory-view/session';
import { Run } from '../../src/run';

/** Runs a program in slices of `slice` steps: its output, and its status or diagnostic. */
function run(
  body: string,
  limits: Partial<Limits> = {},
  slice = 3,
): { output: string; status?: number; diagnostic?: Diagnostic } {
  const text = `#include <stdio.h>\nint main(void) {\n${body}\n}\n`;
  const r = new Run({ files: [{ name: 'main.c', text }], limits: { ...LIMITS, ...limits } });
  const bytes: number[] = [];
  for (;;) {
    const state = r.advance(slice);
    bytes.push(...r.takeOutput());
    if (state.state === 'ended') {
      const output = new TextDecoder().decode(Uint8Array.from(bytes));
      const { end } = state;
      return end.reason === 'exit'
        ? { output, status: end.status }
        : { output, diagnostic: end.diagnostic };
    }
  }
}

const at = (line: number, start: number, end: number) => ({
  file: 'main.c',
  start: { line, column: start },
  end: { line, column: end },
});

describe('printf, putchar and puts', () => {
  it('write their output and return what glibc returns', () => {
    expect(run('return printf("n=%d s=%s|%d\\n", -42, "ok", 2147483647);')).toEqual({
      output: 'n=-42 s=ok|2147483647\n',
      status: 22,
    });
    expect(run('return puts("ab");')).toEqual({ output: 'ab\n', status: 3 });
    expect(run('return putchar(65) + putchar(-1) - 255 + putchar(256 + 66);')).toEqual({
      output: 'A\uFFFDB',
      status: (65 + 66) % 256,
    });
  });

  it('write UTF-8 bytes as they are, and stop at a null byte', () => {
    expect(run('printf("¡%s!\\n", "ñandú");').output).toBe('¡ñandú!\n');
    expect(run('return printf("a\\0%d") + puts("b\\0c");')).toEqual({ output: 'ab\n', status: 3 });
    expect(run('return printf("%s|", "x\\0y");')).toEqual({ output: 'x|', status: 2 });
  });

  it('evaluate and ignore extra arguments', () => {
    expect(run('int i = 0; printf("%d", 1, i = 5); return i;')).toEqual({ output: '1', status: 5 });
  });

  it('charge one step per byte read or written, across slices', () => {
    // The smallest step budget the program ends in.
    const steps = (body: string) => {
      const text = `#include <stdio.h>\nint main(void) { ${body} }\n`;
      const ended = (limit: number) => {
        const r = new Run({
          files: [{ name: 'main.c', text }],
          limits: { ...LIMITS, steps: limit },
        });
        let state = r.advance(1);
        while (state.state === 'running') state = r.advance(1);
        return state.state === 'ended' && state.end.reason === 'exit';
      };
      let low = 0;
      let high = 10_000;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (ended(mid)) high = mid;
        else low = mid + 1;
      }
      return low;
    };
    // Programs of the same shape: the differences are the library's steps alone.
    const empty = steps('printf("", 12, ""); return 0;');
    // `ab`, `%d`, `12`, `%s` and `xyz`.
    expect(steps('printf("ab%d%s", 12, "xyz"); return 0;') - empty).toBe(2 + 2 + 2 + 2 + 3);
    // Each byte of the string, then the newline; `puts` also checks `char *` against `const char *` (+1).
    expect(steps('puts("ab"); return 0;') - steps('puts(""); return 0;')).toBe(2);
    expect(steps('puts(""); return 0;') - steps('putchar(1); return 0;')).toBe(1);
  });

  it('stop at the output limit with exactly the limit written', () => {
    expect(run('while (1) puts("0123456");', { output: 20 })).toMatchObject({
      output: '0123456\n0123456\n0123',
      diagnostic: {
        code: 'limit.output',
        args: { limit: 20 },
        range: at(3, 11, 26),
        stack: { frames: [{ function: 'main', range: at(3, 11, 26) }], total: 1 },
      },
    });
    expect(run('putchar(1);', { output: 0 }).diagnostic?.code).toBe('limit.output');
    expect(run('printf("%d", 123);', { output: 2 })).toMatchObject({
      output: '12',
      diagnostic: { code: 'limit.output' },
    });
  });
});

describe('printf format checks', () => {
  const check = (body: string) => {
    const { output, diagnostic } = run(body);
    return { output, code: diagnostic?.code, args: diagnostic?.args, range: diagnostic?.range };
  };

  it('stops at a malformed conversion, after the text before it', () => {
    expect(check('printf("ab%y", 1);')).toEqual({
      output: 'ab',
      code: 'ub.format_invalid',
      args: { conversion: '%y' },
      range: at(3, 8, 14),
    });
    for (const [format, conversion] of [
      ['%', '%'],
      ['%5', '%5'],
      ['%#d', '%#d'],
      ['%0s', '%0s'],
      ['%.3c', '%.3c'],
      ['%hs', '%hs'],
      ['%Ld', '%Ld'],
      ['%5n', '%5n'],
      ['%-%', '%-%'],
      ['%5.3.d', '%5.3.'],
      ['%é', '%é'],
      ['%\\xff', '%\ufffd'],
      ['%\\0d', '%'],
    ]) {
      expect(check(`printf("${format}", 1);`), format).toMatchObject({
        code: 'ub.format_invalid',
        args: { conversion },
      });
    }
  });

  it('stops at a valid conversion outside the subset', () => {
    for (const conversion of ['%n', '%Lf', '%La', '%Le', '%Lg', '%LF', '%lc', '%ls', '%10ls']) {
      expect(check(`printf("${conversion}", 1);`), conversion).toMatchObject({
        code: 'unsupported.conversion',
        args: { conversion },
      });
    }
  });

  it('stops at a missing argument at the call', () => {
    expect(check('printf("%d-%d", 1);')).toEqual({
      output: '1-',
      code: 'ub.format_missing_argument',
      args: { conversion: '%d' },
      range: at(3, 1, 19),
    });
  });

  it('stops at an argument of the wrong type at the argument', () => {
    expect(check('printf("%d", "hi");')).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%d', type: 'char *' },
      range: at(3, 14, 18),
    });
    expect(check('printf("%s", 5);')).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%s', type: 'int' },
      range: at(3, 14, 15),
    });
  });
});

describe('library calls, edge cases', () => {
  it('return bytes, not characters, and print the int range', () => {
    expect(run('return printf("¡%s!\\n", "ñandú") * 10 + puts("ñ");').status).toBe(113);
    expect(run('printf("%d %d", -2147483647 - 1, 0);').output).toBe('-2147483648 0');
  });

  it('stop at the output limit inside a string or before the newline', () => {
    expect(run('puts("ab");', { output: 2 })).toMatchObject({
      output: 'ab',
      diagnostic: { code: 'limit.output' },
    });
    expect(run('printf("%s", "abcd");', { output: 2 })).toMatchObject({
      output: 'ab',
      diagnostic: { code: 'limit.output' },
    });
  });

  it('keep what they wrote when the steps run out in the middle of a call', () => {
    const text = '#include <stdio.h>\nint main(void) { puts("abcdefghij"); }\n';
    const ended = (steps: number) => {
      const r = new Run({ files: [{ name: 'main.c', text }], limits: { ...LIMITS, steps } });
      let state = r.advance(1);
      let output = '';
      for (;;) {
        output += new TextDecoder().decode(r.takeOutput());
        if (state.state === 'ended') return { output, end: state.end };
        state = r.advance(1);
      }
    };
    const full = 'abcdefghij\n';
    const outputs = new Set<string>();
    for (let steps = 1; ; steps++) {
      const { output, end } = ended(steps);
      if (end.reason === 'exit') break;
      expect(end.diagnostic.code).toBe('limit.steps');
      expect(full.startsWith(output)).toBe(true);
      // Stopped inside the call: at the call, with the bytes before that step written.
      if (output !== '' && output !== full) expect(end.diagnostic.range).toEqual(at(2, 18, 36));
      outputs.add(output);
    }
    expect([...outputs].sort()).toEqual(
      Array.from({ length: full.length + 1 }, (_, n) => full.slice(0, n)).sort(),
    );
  });

  it('check a conversion before its argument', () => {
    expect(run('printf("%n");').diagnostic?.code).toBe('unsupported.conversion');
    expect(run('printf("%p");').diagnostic?.code).toBe('ub.format_missing_argument');
    expect(run('printf("%y");').diagnostic?.code).toBe('ub.format_invalid');
  });

  it('tell valid conversions outside the subset from malformed ones', () => {
    for (const conversion of ['%lc', '%ls', '%Lf', '%ln', '%n']) {
      expect(run(`printf("${conversion}", 1);`).diagnostic?.code, conversion).toBe(
        'unsupported.conversion',
      );
    }
    for (const conversion of ['%#u', '%0p', '%.2p', '%lp', '%Ln', '%-n', '%*5d', '%llld']) {
      expect(run(`printf("${conversion}", 1);`).diagnostic?.code, conversion).toBe(
        'ub.format_invalid',
      );
    }
  });

  it('supports every 0.2 printf conversion, flag, width, precision, length, and D2 format check', () => {
    expect(run('printf("50%% %i %u %o %x %X %c", -5, 5u, 8u, 255u, 255u, 65);').output).toBe(
      '50% -5 5 10 ff FF A',
    );
    expect(run('printf("%#x %#X %#o %#o %.0d %.0o %#.0o", 0xab, 0, 5, 0, 0, 0, 0);').output).toBe(
      '0xab 0 05 0   0',
    );
    expect(run('printf("[%-5d][%+05d][% 5d][%05.2d]", 7, 7, 7, 7);').output).toBe(
      '[7    ][+0007][    7][   07]',
    );
    expect(run('printf("[%*.*s][%*d]", 5, 2, "abcd", -4, 9);').output).toBe('[   ab][9   ]');
    expect(run('printf("[%.*s]", -3, "abc");').output).toBe('[abc]');
    expect(run('printf("%hhd %hhu %hd %hu", 300, -1, 70000, -1);').output).toBe(
      '44 255 4464 65535',
    );
    expect(run('printf("%ld %lu %lld %llu", -1L, 1UL, -2LL, 2ULL);').output).toBe('-1 1 -2 2');
    expect(run('printf("%.2f %.1e %.2g %a", 1.25, 12.5, 99.9, 3.0);').output).toBe(
      '1.25 1.2e+01 1e+02 0x1.8p+1',
    );
    expect(run('printf("%F %E %G %A", -1.0 / 0.0, -(0.0 / 0.0), -0.0, 1.75);').output).toBe(
      '-INF NAN -0 0X1.CP+0',
    );
    expect(run('printf("%e", 0.0 / 0.0);').output).toBe('-nan');
    // Huge width stops cleanly at limit.output without building the whole text.
    expect(run('printf("%999999999d", 1);', { output: 10 })).toMatchObject({
      output: '          ',
      diagnostic: { code: 'limit.output' },
    });
    // D2: same integer rank (signed/unsigned) is accepted; different rank/category is format_mismatch.
    expect(run('printf("%x %u", 42, -1);').diagnostic).toBeUndefined();
    expect(run('printf("%ld", 1);').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%ld', type: 'int' },
    });
    expect(run('printf("%lld", 1L);').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%lld', type: 'long' },
    });
    expect(run('printf("%f", 1);').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%f', type: 'int' },
    });
    expect(run('printf("%*d", 1L, 2);').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%*d', type: 'long' },
    });
  });

  it('cut a long conversion to the text length', () => {
    const conversion = `%${'-'.repeat(300)}y`;
    const args = run(`printf("${conversion}");`).diagnostic?.args;
    expect(args).toEqual({ conversion: `%${'-'.repeat(198)}…` });
  });

  it('report the whole stack from inside a function', () => {
    const text =
      '#include <stdio.h>\nint show(int n) { return printf("%s", n); }\nint main(void) { return show(1); }\n';
    const r = new Run({ files: [{ name: 'main.c', text }], limits: LIMITS });
    let state = r.advance(1000);
    while (state.state === 'running') state = r.advance(1000);
    if (state.state !== 'ended') throw new Error('expected run to end');
    expect(state.end).toMatchObject({
      reason: 'diagnostic',
      diagnostic: {
        code: 'ub.format_mismatch',
        range: at(2, 39, 40),
        stack: {
          frames: [
            { function: 'show', range: at(2, 39, 40) },
            { function: 'main', range: at(3, 25, 32) },
          ],
          total: 2,
        },
      },
    });
  });

  it('supports %p and %s pointer/null/padding rules in 0.3', () => {
    expect(run('void *p = (void *)0; printf("[%p][%8p][%-8p]", p, p, p);').output).toBe(
      '[(nil)][   (nil)][(nil)   ]',
    );
    expect(
      run('int x = 0; int *p = &x; printf("%s", (const char *)"hi"); void *vp = p; return vp != 0;')
        .output,
    ).toBe('hi');
    expect(run('int x = 1; printf("%p", (void *)&x);').output).toMatch(/^0x[0-9a-f]+$/);
    expect(run('int x = 1; printf("%p", &x);').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%p', type: 'int *' },
    });
    expect(run('printf("%s", (void *)"hi");').diagnostic).toMatchObject({
      code: 'ub.format_mismatch',
      args: { conversion: '%s', type: 'void *' },
    });
    expect(run('int *p; { int y = 1; p = &y; } printf("%p", (void *)p);').output).toMatch(
      /^0x[0-9a-f]+$/,
    );
    expect(run('printf("[%5s][%4.0s]", "hi", "xyz");').output).toBe('[   hi][    ]');
    expect(run('char bad[2] = {97, 98}; printf("%s", bad);').diagnostic?.code).toBe(
      'ub.out_of_bounds',
    );
  });

  it('supports all 14 <string.h> functions, provenance, and overlapping_copy detection', () => {
    const runStr = (body: string, limits: Partial<Limits> = {}) => {
      const text = `#include <stdio.h>\n#include <string.h>\nint main(void) {\n${body}\n}\n`;
      const r = new Run({ files: [{ name: 'main.c', text }], limits: { ...LIMITS, ...limits } });
      const bytes: number[] = [];
      for (;;) {
        const state = r.advance(7);
        bytes.push(...r.takeOutput());
        if (state.state === 'ended') {
          const output = new TextDecoder().decode(Uint8Array.from(bytes));
          const { end } = state;
          return end.reason === 'exit'
            ? { output, status: end.status }
            : { output, diagnostic: end.diagnostic };
        }
      }
    };
    expect(
      runStr(
        'char a[16] = "ab"; char b[16]; strcpy(b, a); strcat(b, "cd"); printf("%zu %s", strlen(b), b);',
      ),
    ).toEqual({ output: '4 abcd', status: 0 });
    expect(
      runStr(
        'char a[8]; memset(a, 65, 8); strncpy(a, "hi", 5); int z = (a[3] == 0 && a[4] == 0 && a[5] == 65); strncat(a, "world", 3); printf("%s", a); return z && a[5] == 0;',
      ),
    ).toEqual({ output: 'hiwor', status: 1 });
    expect(
      runStr(
        'char s[] = "banana"; char *f = strchr(s, 97); char *r = strrchr(s, 97); char *sub = strstr(s, "nan"); return (f - s) * 100 + (r - s) * 10 + (sub - s);',
      ).status,
    ).toBe(152);
    expect(
      runStr(
        'return (strcmp("a", "b") < 0) + (strncmp("abc", "abd", 2) == 0) * 2 + (memcmp("ab", "aa", 2) > 0) * 4;',
      ).status,
    ).toBe(7);
    expect(
      runStr(
        'char m[10] = "abcdef"; memmove(m + 2, m, 4); memset(m + 6, 33, 2); m[8] = 0; printf("%s", m);',
      ).output,
    ).toBe('ababcd!!');
    expect(
      runStr('int x = 42; int *p = &x, *q; memcpy(&q, &p, sizeof(p)); return *q;').status,
    ).toBe(42);
    expect(runStr('char b[8] = "abcdef"; memcpy(b + 1, b, 3);').diagnostic).toMatchObject({
      code: 'ub.overlapping_copy',
      args: { function: 'memcpy' },
    });
    expect(runStr('char b[8] = "abcdef"; strcpy(b + 1, b);').diagnostic).toMatchObject({
      code: 'ub.overlapping_copy',
      args: { function: 'strcpy' },
    });
    expect(runStr('char b[8] = "abc"; strncat(b, b, 4);').diagnostic).toMatchObject({
      code: 'ub.overlapping_copy',
      args: { function: 'strncat' },
    });
    expect(runStr('char b[8] = "abc"; strncat(b, b, 2); printf("%s", b);').output).toBe('abcab');
    expect(runStr('char b[4] = "abc"; memcpy(b, b, 0); return b[0] == 97;').status).toBe(1);
    expect(runStr('return strstr("abc", "")[1];').status).toBe(98);
  });

  it('supports malloc, calloc, realloc, free, and enum printf/scanf formatting', () => {
    const runHeap = (body: string, limits: Partial<Limits> = {}, input = '') => {
      const text = `#include <stdio.h>\n#include <stdlib.h>\n${body}`;
      const r = new Run({
        files: [{ name: 'main.c', text }],
        limits: { ...LIMITS, ...limits },
        input,
      });
      const bytes: number[] = [];
      for (;;) {
        const state = r.advance(10);
        bytes.push(...r.takeOutput());
        if (state.state === 'ended') {
          const output = new TextDecoder().decode(Uint8Array.from(bytes));
          const { end } = state;
          return end.reason === 'exit'
            ? { output, status: end.status, leaks: end.leaks }
            : { output, diagnostic: end.diagnostic };
        }
      }
    };

    // malloc(0) returns distinct non-NULL pointers; realloc moves & preserves min(old, new) bytes.
    const ok = runHeap(`
      int main(void) {
        void *z1 = malloc(0);
        void *z2 = malloc(0);
        if (z1 == NULL || z2 == NULL || z1 == z2) return 1;
        free(z1);
        free(z2);
        free(NULL);

        int *a = calloc(4, sizeof(int));
        if (a == NULL) return 2;
        if (a[0] != 0 || a[3] != 0) return 3;
        a[0] = 10; a[1] = 20; a[2] = 30;
        int *b = realloc(a, 2 * sizeof(int));
        if (b == NULL || b == a) return 4;
        printf("%d %d;", b[0], b[1]);
        int *c = realloc(b, 5 * sizeof(int));
        if (c == NULL || c == b) return 5;
        c[4] = 99;
        printf("%d %d %d;", c[0], c[1], c[4]);
        void *d = realloc(NULL, 4);
        if (d == NULL) return 6;
        if (realloc(d, 0) != NULL) return 7;
        free(c);
        return 0;
      }
    `);
    expect(ok).toEqual({ output: '10 20;10 20 99;', status: 0, leaks: undefined });

    // calloc size multiplication overflow returns NULL cleanly.
    expect(
      runHeap('int main(void) { void *p = calloc((size_t)1 << 62, 16); return p == NULL; }').status,
    ).toBe(1);

    // Full heap returns NULL for malloc/realloc; failed realloc leaves old block intact.
    const full = runHeap(
      `
      int main(void) {
        int *p = malloc(16);
        if (p == NULL) return 1;
        *p = 42;
        if (malloc(32) != NULL) return 2;
        if (realloc(p, 48) != NULL) return 3;
        int x = *p;
        free(p);
        return x;
      }
      `,
      { heap: 48, heapOverhead: 16 },
    );
    expect(full.status).toBe(42);
    expect(full.leaks).toBeUndefined();

    // realloc frees the old pointer so subsequent dereference hits ub.use_after_free.
    expect(
      runHeap(
        'int main(void) { int *p = malloc(4); *p = 1; int *q = realloc(p, 8); (void)q; return *p; }',
      ).diagnostic?.code,
    ).toBe('ub.use_after_free');

    // Double free / invalid free via realloc or free.
    expect(
      runHeap(
        'int main(void) { int *p = malloc(4); void *q = realloc(p, 0); free(q); free(p); return 0; }',
      ).diagnostic?.code,
    ).toBe('ub.double_free');
    expect(
      runHeap('int main(void) { int x = 1; return realloc(&x, 8) != NULL; }').diagnostic?.code,
    ).toBe('ub.invalid_free');
    expect(
      runHeap('int main(void) { int *p = malloc(8); free(p + 1); return 0; }').diagnostic?.code,
    ).toBe('ub.invalid_free');

    // printf and scanf support enum types according to signed/unsigned underlying integer type.
    const enumIo = runHeap(
      `
      enum Color { RED = 1, BLUE = 5 };
      enum Signed { NEG = -1, POS = 2 };
      int main(void) {
        enum Color c = RED;
        enum Signed s = NEG;
        scanf("%u %d", &c, &s);
        printf("%u %d", c, s);
        return 0;
      }
      `,
      {},
      '5 -3\n',
    );
    expect(enumIo).toEqual({ output: '5 -3', status: 0, leaks: undefined });
  });
});

describe('<ctype.h>, <assert.h>, and <time.h> (0.9.3)', () => {
  function runFull(
    source: string,
    limits: Partial<Limits> = {},
  ): { output: string; status?: number; diagnostic?: Diagnostic } {
    const r = new Run({
      files: [{ name: 'main.c', text: source }],
      limits: { ...LIMITS, ...limits },
    });
    const bytes: number[] = [];
    for (;;) {
      const state = r.advance(10_000);
      bytes.push(...r.takeOutput());
      if (state.state === 'ended') {
        const output = new TextDecoder().decode(Uint8Array.from(bytes));
        return state.end.reason === 'exit'
          ? { output, status: state.end.status }
          : { output, diagnostic: state.end.diagnostic };
      }
    }
  }

  it('validates <ctype.h> domains and rejects unsupported isblank', () => {
    const allFns = [
      'isalpha',
      'isdigit',
      'isalnum',
      'isspace',
      'isupper',
      'islower',
      'ispunct',
      'isxdigit',
      'iscntrl',
      'isprint',
      'isgraph',
      'toupper',
      'tolower',
    ];
    for (const fn of allFns) {
      const neg = runFull(`#include <ctype.h>\nint main(void) { return ${fn}(-2); }\n`);
      expect(neg.diagnostic?.code, fn).toBe('ub.invalid_ctype');
      expect(neg.diagnostic?.args, fn).toEqual({ function: fn, value: -2 });

      const hi = runFull(`#include <ctype.h>\nint main(void) { return ${fn}(256); }\n`);
      expect(hi.diagnostic?.code, fn).toBe('ub.invalid_ctype');
      expect(hi.diagnostic?.args, fn).toEqual({ function: fn, value: 256 });
    }

    expect(
      runFull(
        '#include <ctype.h>\n#include <limits.h>\nint main(void) { return isdigit(INT_MIN); }',
      ).diagnostic,
    ).toMatchObject({
      code: 'ub.invalid_ctype',
      args: { function: 'isdigit', value: -2147483648 },
    });
    expect(
      runFull(
        '#include <ctype.h>\n#include <limits.h>\nint main(void) { return toupper(INT_MAX); }',
      ).diagnostic,
    ).toMatchObject({
      code: 'ub.invalid_ctype',
      args: { function: 'toupper', value: 2147483647 },
    });
    expect(
      runFull('#include <ctype.h>\nint main(void) { char c = (char)0x80; return isalpha(c); }')
        .diagnostic,
    ).toMatchObject({
      code: 'ub.invalid_ctype',
      args: { function: 'isalpha', value: -128 },
    });
    expect(
      runFull(
        '#include <ctype.h>\nint main(void) { return isalpha(-1) + isalpha(0) + isalpha(255); }',
      ).status,
    ).toBe(0);
    expect(
      runFull('#include <ctype.h>\nint main(void) { return isblank(32); }').diagnostic?.code,
    ).toBe('unsupported.function');
  });

  it('handles <assert.h> failure, stringization, truncation, NDEBUG toggling, and header rules', () => {
    const failed = runFull(
      '#include <assert.h>\n#define VAL 1\nint main(void) {\n  assert(VAL == 0);\n  return 0;\n}\n',
    );
    expect(failed.diagnostic).toMatchObject({
      code: 'assert.failed',
      args: { expression: 'VAL == 0' },
    });

    const quoted = runFull(
      '#include <assert.h>\n#include <string.h>\nint main(void) {\n  assert(strcmp("a", "b") == 0);\n  return 0;\n}\n',
    );
    expect(quoted.diagnostic).toMatchObject({
      code: 'assert.failed',
      args: { expression: 'strcmp("a", "b") == 0' },
    });

    const longExpr = `1 == 0 && ${Array.from({ length: 60 }, (_, i) => `x${i}`).join(' && ')}`;
    const decls = Array.from({ length: 60 }, (_, i) => `int x${i} = 1;`).join(' ');
    const truncated = runFull(
      `#include <assert.h>\nint main(void) { ${decls} assert(${longExpr}); return 0; }\n`,
    );
    expect(truncated.diagnostic?.code).toBe('assert.failed');
    const exprArg = String(truncated.diagnostic?.args.expression ?? '');
    expect(Array.from(exprArg)).toHaveLength(LIMITS.text);
    expect(exprArg.endsWith('…')).toBe(true);

    // Non-scalar and void-value errors.
    expect(
      runFull(
        '#include <assert.h>\nstruct S { int x; };\nint main(void) { struct S s = {1}; assert(s); return 0; }\n',
      ).diagnostic?.code,
    ).toBe('type.incompatible_types');
    expect(
      runFull('#include <assert.h>\nint main(void) { int x = assert(1); return x; }\n').diagnostic
        ?.code,
    ).toBe('type.void_value');

    // Without <assert.h>, `assert` is undeclared (not unsupported.function) and user can define it.
    expect(runFull('int main(void) { assert(1); return 0; }\n').diagnostic?.code).toBe(
      'name.undeclared',
    );
    expect(
      runFull('int assert(int x) { return x; }\nint main(void) { return assert(7); }\n').status,
    ).toBe(7);

    // `#undef assert` removes the macro.
    expect(
      runFull('#include <assert.h>\n#undef assert\nint main(void) { assert(1); return 0; }\n')
        .diagnostic?.code,
    ).toBe('name.undeclared');

    // Toggling NDEBUG at file scope and inside a function body.
    expect(
      runFull(`
#include <assert.h>
int main(void) {
#define NDEBUG
#include <assert.h>
  assert(0);
#undef NDEBUG
#include <assert.h>
  assert(0);
  return 0;
}
`).diagnostic,
    ).toMatchObject({
      code: 'assert.failed',
      args: { expression: '0' },
    });
  });

  it('implements deterministic <time.h> functions with memory checks and step-pure clock()', () => {
    // Types, CLOCKS_PER_SEC, time(NULL), time(&t), and difftime.
    const basic = runFull(`
#include <stdio.h>
#include <time.h>
#include <limits.h>
_Static_assert(sizeof(time_t) == sizeof(long), "time_t");
_Static_assert(sizeof(clock_t) == sizeof(long), "clock_t");
_Static_assert(sizeof(size_t) == sizeof(unsigned long), "size_t");
_Static_assert(CLOCKS_PER_SEC == 1000000L, "CLOCKS_PER_SEC");
int main(void) {
  time_t uninit;
  time_t val = 123;
  time_t r1 = time(NULL);
  time_t r2 = time(&uninit);
  time_t r3 = time(&val);
  printf("%ld %ld %ld %ld %ld %a %a", r1, r2, r3, uninit, val, difftime(LONG_MAX, LONG_MIN), difftime(LONG_MIN, LONG_MAX));
  return 0;
}
`);
    expect(basic.status).toBe(0);
    expect(basic.output).toBe('0 0 0 0 0 0x1p+64 -0x1p+64');

    // Memory errors on time(&...).
    expect(
      runFull(
        '#include <stdlib.h>\n#include <time.h>\nint main(void) { time_t *p = malloc(sizeof(time_t)); free(p); return (int)time(p); }',
      ).diagnostic?.code,
    ).toBe('ub.use_after_free');
    expect(
      runFull(
        '#include <time.h>\nstatic time_t *dangling(void) { time_t x = 1; return &x; }\nint main(void) { return (int)time(dangling()); }',
      ).diagnostic?.code,
    ).toBe('ub.dangling_pointer');
    expect(
      runFull(
        '#include <time.h>\nint main(void) { const time_t c = 1; return (int)time((time_t *)&c); }',
      ).diagnostic?.code,
    ).toBe('ub.const_write');
    expect(
      runFull(
        '#include <stdlib.h>\n#include <time.h>\nint main(void) { return (int)time(malloc(4)); }',
      ).diagnostic?.code,
    ).toBe('ub.out_of_bounds');
    expect(
      runFull(
        '#include <time.h>\nint main(void) { time_t t = 0; time_t *p = &t; ((unsigned char *)&p)[0] = 0; return (int)time(p); }',
      ).diagnostic?.code,
    ).toBe('ub.invalid_pointer');

    // Unsupported <time.h> functions stay unsupported.
    expect(
      runFull('#include <time.h>\nint main(void) { return (int)mktime(NULL); }').diagnostic?.code,
    ).toBe('unsupported.function');

    // clock() is monotonic, ignores pre-run compilation steps, and matches across Run, DebugSession, and MemoryViewSession.
    const clockSrc = [
      '#include <stdio.h>',
      '#include <time.h>',
      'int main(void) {',
      '  clock_t c1 = clock();',
      '  int sum = 0;',
      '  for (int i = 0; i < 5; i++) sum += i;',
      '  clock_t c2 = clock();',
      '  printf("%ld %ld %d", c1, c2, sum);',
      '  return c2 > c1 ? 0 : 1;',
      '}',
    ].join('\n');
    const plain = runFull(clockSrc);
    expect(plain.status).toBe(0);

    const paddedMacros = Array.from({ length: 120 }, (_, i) => `#define PAD_${i} ${i}`).join('\n');
    const withPreamble = runFull(`${paddedMacros}\n${clockSrc}`);
    expect(withPreamble).toEqual(plain);

    const dbg = new DebugSession({ files: [{ name: 'main.c', text: clockSrc }], limits: LIMITS });
    let dbgState = dbg.advance(10_000);
    while (dbgState.state === 'loading') dbgState = dbg.advance(10_000);
    expect(dbg.command('break 6').kind).toBe('paused');
    dbg.command('run');
    dbgState = dbg.advance(10_000);
    while (dbgState.state === 'running') dbgState = dbg.advance(10_000);
    for (let k = 0; k < 5; k++) {
      dbg.command('print sum');
      dbg.command('info locals');
      dbg.command('backtrace');
      dbg.command('ptype c1');
    }
    dbg.command('continue');
    const dbgChunks: Uint8Array[] = [];
    for (;;) {
      dbgChunks.push(dbg.takeOutput());
      dbgState = dbg.advance(10_000);
      if (dbgState.state === 'paused') break;
    }
    dbgChunks.push(dbg.takeOutput());
    const dbgOut = new TextDecoder().decode(Uint8Array.from(dbgChunks.flatMap((c) => [...c])));
    expect(dbgOut).toBe(plain.output);

    const mv = new MemoryViewSession({
      files: [{ name: 'main.c', text: clockSrc }],
      limits: LIMITS,
    });
    let mvState = mv.advance(10_000);
    while (mvState.state === 'loading' || mvState.state === 'running') mvState = mv.advance(10_000);
    let lastPause = mvState;
    const mvChunks: Uint8Array[] = [];
    while (lastPause.state === 'paused' && lastPause.pauseState.kind === 'running') {
      mv.stepForward();
      mvState = mv.advance(10_000);
      while (mvState.state === 'loading' || mvState.state === 'running')
        mvState = mv.advance(10_000);
      mvChunks.push(mv.takeOutput());
      lastPause = mvState;
    }
    const mvOut = new TextDecoder().decode(Uint8Array.from(mvChunks.flatMap((c) => [...c])));
    expect(mvOut).toBe(plain.output);

    // Recursive main does not reset clock().
    const recClock = runFull(`
#include <stdio.h>
#include <time.h>
int main(void) {
  static int depth = 0;
  static clock_t first = 0;
  clock_t now = clock();
  if (depth == 0) {
    first = now;
    depth = 1;
    return main();
  }
  return now > first ? 0 : 1;
}
`);
    expect(recClock.status).toBe(0);
  });
});
