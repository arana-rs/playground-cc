import { describe, expect, it } from 'vitest';
import { type Diagnostic, LIMITS, Run, type RunEnd } from '../../src';
import { InputStream } from '../../src/input';

function run(
  body: string,
  input?: string,
): { output: string; status?: number; diagnostic?: Diagnostic } {
  const text = `#include <stdio.h>\nint main(void) {\n${body}\n}\n`;
  return runRaw(text, input);
}

function runRaw(
  text: string,
  input = '',
): { output: string; status?: number; diagnostic?: Diagnostic } {
  const r = new Run({ files: [{ name: 'main.c', text }], limits: LIMITS, input });
  const chunks: Uint8Array[] = [];
  let state = r.advance(50_000);
  chunks.push(r.takeOutput());
  while (state.state === 'running') {
    state = r.advance(50_000);
    chunks.push(r.takeOutput());
  }
  const output = new TextDecoder().decode(concat(chunks));
  if (state.state !== 'ended') throw new Error(`unexpected state: ${state.state}`);
  if (state.end.reason === 'exit') return { output, status: state.end.status };
  return { output, diagnostic: state.end.diagnostic };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const size = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(size);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function runToPause(
  r: Run,
): { state: 'waiting_input' } | { state: 'ended'; end: RunEnd; output: string } {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < 10_000; i++) {
    const state = r.advance(1000);
    chunks.push(r.takeOutput());
    if (state.state === 'waiting_input') return { state: 'waiting_input' };
    if (state.state === 'ended') {
      return {
        state: 'ended',
        end: state.end,
        output: new TextDecoder().decode(concat(chunks)),
      };
    }
  }
  throw new Error('did not pause or end');
}

describe('InputStream', () => {
  it('distinguishes empty open stream (wait), buffered bytes, and EOF', () => {
    const s = new InputStream();
    expect(s.peek()).toBe('wait');
    expect(s.readByte()).toBe('wait');

    s.push('ñ\n');
    expect(s.peek()).toBe(0xc3);
    expect(s.readByte()).toBe(0xc3);
    expect(s.readByte()).toBe(0xb1);
    expect(s.readByte()).toBe(0x0a);
    expect(s.peek()).toBe('wait');

    s.close();
    expect(s.closed).toBe(true);
    expect(s.peek()).toBe('eof');
    expect(s.readByte()).toBe('eof');

    s.push('ignored');
    expect(s.peek()).toBe('eof');
  });
});

describe('FILE and stdin checks', () => {
  it('rejects incomplete FILE objects, parameters, return types, dereferences, and sizeof', () => {
    expect(run('FILE f; return 0;').diagnostic?.code).toBe('type.incomplete_type');
    expect(
      runRaw('#include <stdio.h>\nFILE f;\nint main(void) { return 0; }\n').diagnostic?.code,
    ).toBe('type.incomplete_type');
    expect(
      runRaw('#include <stdio.h>\nstatic FILE f;\nint main(void) { return 0; }\n').diagnostic?.code,
    ).toBe('type.incomplete_type');
    expect(
      runRaw('#include <stdio.h>\nFILE fn(void) { }\nint main(void) { return 0; }\n').diagnostic
        ?.code,
    ).toBe('type.incomplete_type');
    expect(
      runRaw('#include <stdio.h>\nvoid fn(FILE f) { (void)f; }\nint main(void) { return 0; }\n')
        .diagnostic?.code,
    ).toBe('type.incomplete_type');
    expect(run('return (int)sizeof(FILE);').diagnostic?.code).toBe('type.invalid_sizeof');
    expect(run('return (int)_Alignof(FILE);').diagnostic?.code).toBe('type.invalid_sizeof');
    expect(run('FILE x = *stdin; return 0;').diagnostic?.code).toBe('type.incomplete_type');
  });

  it('allows FILE * and treats stdin as an immutable, non-addressable pointer', () => {
    const ok = run('FILE *f = stdin; printf("%zu", sizeof(stdin)); return f == stdin ? 0 : 1;');
    expect(ok).toEqual({ output: '8', status: 0 });
    expect(run('stdin = NULL; return 0;').diagnostic?.code).toBe('type.not_assignable');
    expect(run('FILE **p = &stdin; (void)p; return 0;').diagnostic?.code).toBe(
      'type.not_addressable',
    );
    expect(
      runRaw('#include <stdio.h>\nint stdin = 1;\nint main(void) { return stdin; }\n').diagnostic
        ?.code,
    ).toBe('name.redefined');
  });
});

describe('getchar and fgets', () => {
  it('reads bytes including UTF-8 octets and returns EOF at end of stream', () => {
    const res = run(
      'int c; while ((c = getchar()) != EOF) printf("%02x ", c); return getchar();',
      'A¡',
    );
    expect(res).toEqual({ output: '41 c2 a1 ', status: 255 });
  });

  it('implements fgets C11 edge cases and stream/buffer checks', () => {
    const res = run(
      'char b[5] = "ZZZZ", b2[5], b3[5], b4[5], b5[5];\n' +
        'char *r0 = fgets(b, 0, stdin);\n' +
        'char *r1 = fgets(b, 1, stdin);\n' +
        'int b0 = b[0], b1 = b[1];\n' +
        'char *r2 = fgets(b2, 5, stdin);\n' +
        'char *r3 = fgets(b3, 5, stdin);\n' +
        'char *r4 = fgets(b4, 5, stdin);\n' +
        'char *r5 = fgets(b5, 5, stdin);\n' +
        'printf("%d %d %d %d|%s|%s|%s|%d", r0 == NULL, r1 == b, b0, b1, r2, r3, r4, r5 == NULL);\n' +
        'return 0;',
      'hi\nworld',
    );
    expect(res).toEqual({ output: '1 1 0 90|hi\n|worl|d|1', status: 0 });

    const eofAfter = run(
      'char b[8] = "init";\n' +
        'char *a = fgets(b, 8, stdin);\n' +
        'char *c = fgets(b, 8, stdin);\n' +
        'printf("%d %s %d", a == b, b, c == NULL);\n' +
        'return 0;',
      'end',
    );
    expect(eofAfter).toEqual({ output: '1 end 1', status: 0 });

    expect(run('char b[4]; fgets(b, 4, NULL); return 0;').diagnostic?.code).toBe(
      'ub.null_dereference',
    );
    expect(run('char b[4]; int x = 0; fgets(b, 4, (FILE *)&x); return 0;').diagnostic?.code).toBe(
      'ub.invalid_pointer',
    );
    expect(run('char b[4]; fgets(b, 4, stdin + 1); return 0;').diagnostic?.code).toBe(
      'type.incomplete_type',
    );
    expect(
      run('char b[4]; fgets(b, 4, (FILE *)((char *)stdin + 1)); return 0;').diagnostic?.code,
    ).toBe('ub.out_of_bounds');
    expect(run('char b[2]; fgets(b, 4, stdin); return 0;', 'abcd').diagnostic?.code).toBe(
      'ub.out_of_bounds',
    );
    expect(
      run('const char b[4] = "a"; fgets((char *)b, 4, stdin); return 0;', 'x').diagnostic?.code,
    ).toBe('ub.const_write');
  });
});

describe('scanf', () => {
  it('parses integers, floats, strings, characters, scansets, suppression, and %%', () => {
    const res = run(
      'int i; unsigned u; long l; float f; double d; char s[16]; char a[8] = "Z"; char ch;\n' +
        'int r = scanf("%d %u %li %*d %3s %[a-c] %f %lf %%%c", &i, &u, &l, s, a, &f, &d, &ch);\n' +
        'printf("%d|%d|%u|%ld|%s|%s|%.2f|%.3f|%c", r, i, u, l, s, a, f, d, ch);\n' +
        'return 0;',
      '  -42 -1 0x2a 999 hey abc 1.5 0x1.8 %Z',
    );
    expect(res).toEqual({ output: '8|-42|4294967295|42|hey|abc|1.50|1.500|Z', status: 0 });
  });

  it('handles glibc prefix, inf/nan, short %%c, whitespace EOF, and scanset quirks', () => {
    const res = run(
      'int a = 99; double d = 0; char c1 = 0, c2 = 0; char s1[8] = "Z"; char s2[8] = "Z"; char b[4] = "XY";\n' +
        'int r1 = scanf("%x%c", &a, &c1);\n' +
        'int r2 = scanf("%lf%c", &d, &c2);\n' +
        'int r3 = scanf("%[]a]", s1);\n' +
        'char sep = (char)getchar();\n' +
        'int r4 = scanf("%[z-a]", s2);\n' +
        'char sep2 = (char)getchar();\n' +
        'int r5 = scanf("%2c", b);\n' +
        'printf("%d:%d:%c|", r1, a, c1);\n' +
        'printf("%d:%.0f:%c|", r2, d, c2);\n' +
        'printf("%d:%s:%c|%d:%s:%c|%d:%c%c", r3, s1, sep, r4, s2, sep2, r5, b[0], b[1]);\n' +
        'return 0;',
      '0xg12e+x]]a!z-a!Q',
    );
    expect(res).toEqual({ output: '2:0:g|2:12:x|1:]]a:!|1:z-a:!|1:QY', status: 0 });

    expect(
      run(
        'double a = 0, b = 0; int r = scanf("%lf %lf", &a, &b); printf("%d %.0f %.0f", r, a, b); return 0;',
        'inf -INFINITY',
      ).output,
    ).toBe('2 inf -inf');
    expect(run('return scanf("   ");', '').status).toBe(0);
    expect(run('int x; return scanf("%d", &x);', '   ').status).toBe(255); // EOF (-1) & 0xff
  });

  it('checks conversion validity, unsupported conversions, and argument types before reading', () => {
    expect(run('int x; return scanf("%0d", &x);').diagnostic?.code).toBe('ub.format_invalid');
    expect(run('char s[4]; return scanf("%[abc", s);').diagnostic?.code).toBe('ub.format_invalid');
    expect(run('return scanf("%1%");').diagnostic?.code).toBe('ub.format_invalid');
    expect(run('int x; return scanf("%n", &x);').diagnostic?.code).toBe('unsupported.conversion');
    expect(run('void *p; return scanf("%p", &p);').diagnostic?.code).toBe('unsupported.conversion');
    expect(run('double d; return scanf("%Lf", &d);').diagnostic?.code).toBe(
      'unsupported.conversion',
    );
    expect(run('int w; return scanf("%lc", &w);').diagnostic?.code).toBe('unsupported.conversion');
    expect(run('return scanf("%d");').diagnostic?.code).toBe('ub.format_missing_argument');
    expect(run('int x = 0; return scanf("%d", x);').diagnostic?.code).toBe('ub.format_mismatch');
    expect(run('double d; return scanf("%f", &d);').diagnostic?.code).toBe('ub.format_mismatch');
    expect(run('float f; return scanf("%lf", &f);').diagnostic?.code).toBe('ub.format_mismatch');
    expect(run('const int x = 1; return scanf("%d", &x);').diagnostic?.code).toBe(
      'ub.format_mismatch',
    );
    expect(run('char s[4]; return scanf("%s", s);', 'hello').diagnostic?.code).toBe(
      'ub.out_of_bounds',
    );
    expect(run('return scanf("%3s", "hello");', 'ab').diagnostic?.code).toBe(
      'ub.string_literal_write',
    );
  });
});

describe('interactive waiting and resume', () => {
  it('pauses at waiting_input without consuming extra steps, then resumes cleanly', () => {
    const text =
      '#include <stdio.h>\n' +
      'int main(void) {\n' +
      '  int a = 0, b = 0;\n' +
      '  printf("first:");\n' +
      '  int r1 = scanf("%d", &a);\n' +
      '  printf("got=%d:%d;second:", r1, a);\n' +
      '  int r2 = scanf("%d", &b);\n' +
      '  printf("done=%d:%d", r2, b);\n' +
      '  return 0;\n' +
      '}\n';
    const r = new Run({ files: [{ name: 'main.c', text }], limits: LIMITS });
    expect(runToPause(r)).toEqual({ state: 'waiting_input' });

    r.sendInput('42\n');
    expect(runToPause(r)).toEqual({ state: 'waiting_input' });

    r.endInput();
    const end = runToPause(r);
    expect(end).toMatchObject({
      state: 'ended',
      end: { reason: 'exit', status: 0 },
    });
  });

  it('unblocks fgets and getchar cleanly on incremental lines and EOF', () => {
    const text =
      '#include <stdio.h>\n' +
      'int main(void) {\n' +
      '  char line[16];\n' +
      '  while (fgets(line, 16, stdin) != NULL) printf("[%s]", line);\n' +
      '  printf("bye=%d", getchar() == EOF);\n' +
      '  return 0;\n' +
      '}\n';
    const r = new Run({ files: [{ name: 'main.c', text }], limits: LIMITS });
    expect(runToPause(r)).toEqual({ state: 'waiting_input' });

    r.sendInput('one\n');
    expect(runToPause(r)).toEqual({ state: 'waiting_input' });

    r.sendInput('two\n');
    expect(runToPause(r)).toEqual({ state: 'waiting_input' });

    r.endInput();
    const chunks: Uint8Array[] = [];
    let st = r.advance(1000);
    chunks.push(r.takeOutput());
    while (st.state === 'running') {
      st = r.advance(1000);
      chunks.push(r.takeOutput());
    }
    expect(st).toEqual({ state: 'ended', end: { reason: 'exit', status: 0 } });
  });
});
