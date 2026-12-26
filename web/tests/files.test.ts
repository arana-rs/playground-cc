// @vitest-environment jsdom
import { LIMITS } from 'engine';
import { describe, expect, it } from 'vitest';
import {
  FILE_LIMIT,
  FILE_NAME_MAX_LENGTH,
  formatRefusedName,
  validateFileName,
  validateProgramFiles,
} from '../src/files';

describe('validateFileName', () => {
  it('accepts valid ASCII .c and .h names', () => {
    for (const name of ['main.c', 'a.c', 'h.h', '_util-1.2.h', 'foo.bar.c', 'MAIN.c']) {
      expect(validateFileName(name, [])).toEqual({ ok: true });
    }
    const maxName = `${'a'.repeat(FILE_NAME_MAX_LENGTH - 2)}.c`;
    expect(maxName).toHaveLength(FILE_NAME_MAX_LENGTH);
    expect(validateFileName(maxName, [])).toEqual({ ok: true });
  });

  it('rejects empty names, overly long names, and wrong extensions', () => {
    expect(validateFileName('', [])).toEqual({ ok: false, error: 'empty' });
    const tooLong = `${'a'.repeat(FILE_NAME_MAX_LENGTH - 1)}.c`;
    expect(validateFileName(tooLong, [])).toEqual({ ok: false, error: 'too_long' });
    for (const bad of ['main', 'main.txt', 'main.C', 'main.H', 'main.cpp', 'main.c.bak']) {
      expect(validateFileName(bad, [])).toEqual({ ok: false, error: 'bad_extension' });
    }
  });

  it('rejects leading -, leading ., .., spaces, slashes, and non-ASCII names without trimming', () => {
    for (const bad of [
      '-main.c',
      '.hidden.h',
      '.c',
      'a..b.c',
      'a..c',
      ' main.c',
      'main.c ',
      'my file.c',
      'dir/main.c',
      'dir\\main.c',
      'niño.c',
      '<script>.c',
    ]) {
      expect(validateFileName(bad, [])).toEqual({ ok: false, error: 'invalid_name' });
    }
  });

  it('enforces case-insensitive uniqueness and honors options.exclude', () => {
    expect(validateFileName('MAIN.c', ['main.c'])).toEqual({ ok: false, error: 'duplicate' });
    expect(validateFileName('Helper.h', ['main.c', 'helper.h'])).toEqual({
      ok: false,
      error: 'duplicate',
    });
    expect(validateFileName('MAIN.c', ['main.c'], { exclude: 'main.c' })).toEqual({ ok: true });
    expect(validateFileName('Helper.c', ['main.c', 'helper.c'], { exclude: 'main.c' })).toEqual({
      ok: false,
      error: 'duplicate',
    });
  });
});

describe('validateProgramFiles', () => {
  it('accepts valid arrays within the file limit', () => {
    expect(validateProgramFiles([{ name: 'main.c', text: '' }])).toBe(true);
    const maxFiles = Array.from({ length: FILE_LIMIT }, (_, index) => ({
      name: `f${index}.c`,
      text: `/* ${index} */`,
    }));
    expect(validateProgramFiles(maxFiles)).toBe(true);
  });

  it('rejects non-arrays, empty lists, too many files, bad shapes, invalid or duplicate names', () => {
    const overLimit = Array.from({ length: FILE_LIMIT + 1 }, (_, index) => ({
      name: `f${index}.c`,
      text: '',
    }));
    for (const bad of [
      null,
      'main.c',
      {},
      [],
      overLimit,
      [{ name: 'main.c' }],
      [{ text: '' }],
      [{ name: 42, text: '' }],
      [{ name: 'main.c', text: 42 }],
      [null],
      [{ name: '-bad.c', text: '' }],
      [
        { name: 'main.c', text: '' },
        { name: 'MAIN.c', text: '' },
      ],
    ]) {
      expect(validateProgramFiles(bad)).toBe(false);
    }
  });
});

describe('formatRefusedName', () => {
  it('replaces control, invisible, and bidi characters with visible marks and caps length', () => {
    expect(formatRefusedName('a\u202eb\tc\nd\x00e')).toBe('aU+202Eb\\tc\\nd\\0e');
    const long = 'x'.repeat(LIMITS.text + 50);
    const formatted = formatRefusedName(long);
    expect(Array.from(formatted)).toHaveLength(LIMITS.text);
    expect(formatted.endsWith('…')).toBe(true);

    const huge = 'x'.repeat(100_000);
    const hugeFormatted = formatRefusedName(huge);
    expect(Array.from(hugeFormatted)).toHaveLength(LIMITS.text);
    expect(hugeFormatted.endsWith('…')).toBe(true);

    const emoji = '😀'.repeat(LIMITS.text + 10);
    const emojiFormatted = formatRefusedName(emoji);
    expect(Array.from(emojiFormatted)).toHaveLength(LIMITS.text);
    expect(emojiFormatted.endsWith('…')).toBe(true);
  });
});
