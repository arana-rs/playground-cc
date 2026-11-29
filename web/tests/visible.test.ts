import { describe, expect, it } from 'vitest';
import { append, CHUNK_SIZE } from '../src/useRun';
import { markOf, marksOf, pieces } from '../src/visible';

const ch = (code: number) => String.fromCodePoint(code);

describe('visible marks', () => {
  it('keep text, tabs and newlines, and cut out every special character', () => {
    expect(pieces(`a\tb\nc${ch(0x0d)}d${ch(0x202e)}`)).toEqual([
      'a\tb\nc',
      { codes: [0x0d] },
      'd',
      { codes: [0x202e] },
    ]);
    expect(pieces('')).toEqual([]);
    // A run is one piece.
    expect(pieces(`${ch(0x1b)}${ch(0x1b)}${ch(0xe0001)}x`)).toEqual([
      { codes: [0x1b, 0x1b, 0xe0001] },
      'x',
    ]);
    expect(pieces(ch(1).repeat(100_000))).toHaveLength(1);
  });

  it('cover the C0 and C1 controls, DEL, the separators and the format characters', () => {
    const special = [0x00, 0x08, 0x0b, 0x0c, 0x0d, 0x1f, 0x7f, 0x80, 0x85, 0x9f, 0xad, 0x200b];
    special.push(0x200d, 0x2028, 0x2029, 0x202a, 0x2066, 0x2069, 0xfeff, 0xe0001);
    for (const code of special) {
      expect(pieces(ch(code)), code.toString(16)).toEqual([{ codes: [code] }]);
    }
    for (const code of [0x09, 0x0a, 0x20, 0xa0, 0xe9, 0x2400, 0xfffd, 0x1f600]) {
      expect(pieces(ch(code)), code.toString(16)).toEqual([ch(code)]);
    }
  });

  it('draw C0 controls and DEL as their C escapes, and the rest as code points', () => {
    expect(markOf(0x00)).toBe('\\0');
    expect(markOf(0x0d)).toBe('\\r');
    expect(markOf(0x08)).toBe('\\b');
    expect(markOf(0x01)).toBe('\\x01');
    expect(markOf(0x1b)).toBe('\\x1b');
    expect(markOf(0x7f)).toBe('\\x7f');
    // ASCII only, which every monospace font draws without falling back to another font.
    for (let code = 0; code < 0x20; code++) expect(markOf(code)).toMatch(/^[\x20-\x7e]+$/);
    expect(markOf(0x85)).toBe('U+0085');
    expect(markOf(0x202e)).toBe('U+202E');
    expect(markOf(0xe0001)).toBe('U+E0001');
  });

  it('draw a run of marks side by side, with spaces around code points', () => {
    expect(marksOf([0x0d, 0x00, 0x1b])).toBe('\\r\\0\\x1b');
    expect(marksOf([0x200b, 0x200b])).toBe('U+200B U+200B');
    expect(marksOf([0x1b, 0x202e, 0x1b])).toBe('\\x1b U+202E \\x1b');
  });
});

describe('output chunks', () => {
  it('grow the last chunk until it reaches the chunk size, then start another', () => {
    expect(append([], 'ab')).toEqual(['ab']);
    expect(append(['ab'], 'cd')).toEqual(['abcd']);
    const same = ['ab'];
    expect(append(same, '')).toBe(same);
    const full = 'x'.repeat(CHUNK_SIZE);
    expect(append([full], 'y')).toEqual([full, 'y']);
    const chunks = ['a'];
    expect(append(chunks, 'b')).not.toBe(chunks);
    expect(chunks).toEqual(['a']);
  });
});
