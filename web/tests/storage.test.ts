// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODE_KEY, loadSavedProgram, saveProgram, starterFiles } from '../src/storage';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('program storage', () => {
  it('returns the starter files when nothing is saved', () => {
    expect(loadSavedProgram()).toEqual({
      files: starterFiles(),
      active: 'main.c',
      persistent: true,
    });
  });

  it('round-trips multi-file programs including empty text, Unicode, and active tab', () => {
    const files = [
      { name: 'helper.h', text: '' },
      { name: 'helper.c', text: '// ñandú 😀\nint f(void) { return 1; }\n' },
      { name: 'main.c', text: '#include "helper.h"\nint main(void) { return 0; }\n' },
    ];
    expect(saveProgram(files, 'helper.c')).toBe(true);
    expect(loadSavedProgram()).toEqual({ files, active: 'helper.c', persistent: true });
  });

  it('falls back to the first file when active is missing or not present', () => {
    const files = [
      { name: 'alpha.c', text: 'int a;' },
      { name: 'beta.c', text: 'int b;' },
    ];
    localStorage.setItem(CODE_KEY, JSON.stringify({ files }));
    expect(loadSavedProgram()).toEqual({ files, active: 'alpha.c', persistent: true });

    localStorage.setItem(CODE_KEY, JSON.stringify({ files, active: 'missing.c' }));
    expect(loadSavedProgram()).toEqual({ files, active: 'alpha.c', persistent: true });
  });

  it('migrates legacy single-file payloads as main.c', () => {
    localStorage.setItem(CODE_KEY, JSON.stringify({ code: 'int main(void) { return 7; }' }));
    expect(loadSavedProgram()).toEqual({
      files: [{ name: 'main.c', text: 'int main(void) { return 7; }' }],
      active: 'main.c',
      persistent: true,
    });
  });

  it('replaces unreadable or invalid stored payloads with starter files and clears them', () => {
    const tooMany = Array.from({ length: 17 }, (_, index) => ({
      name: `f${index}.c`,
      text: '',
    }));
    for (const bad of [
      '{not json',
      '123',
      'null',
      '[]',
      '{}',
      '{"code":42}',
      '{"files":[]}',
      JSON.stringify({ files: tooMany, active: 'f0.c' }),
      JSON.stringify({ files: [{ name: '-bad.c', text: '' }], active: '-bad.c' }),
      JSON.stringify({
        files: [
          { name: 'a.c', text: '' },
          { name: 'A.c', text: '' },
        ],
        active: 'a.c',
      }),
      JSON.stringify({ files: [{ name: 'main.c', text: '' }], active: 42 }),
      JSON.stringify({ files: [{ name: 'main.c', text: '' }], code: 'legacy' }),
    ]) {
      localStorage.setItem(CODE_KEY, bad);
      expect(loadSavedProgram()).toEqual({
        files: starterFiles(),
        active: 'main.c',
        persistent: true,
      });
      expect(localStorage.getItem(CODE_KEY)).toBeNull();
    }
  });

  it('reports persistent: false when localStorage cannot be read or written', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(loadSavedProgram()).toEqual({
      files: starterFiles(),
      active: 'main.c',
      persistent: false,
    });

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(saveProgram([{ name: 'main.c', text: 'int main(void) {}' }], 'main.c')).toBe(false);
  });
});
