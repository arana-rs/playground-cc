// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STARTER_PROGRAM } from '../src/starter';
import { CODE_KEY, loadSavedCode, saveCode } from '../src/storage';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('code storage', () => {
  it('returns the starter program when nothing is saved', () => {
    expect(loadSavedCode()).toEqual({ code: STARTER_PROGRAM, persistent: true });
  });

  it('round-trips saved code including empty string and Unicode', () => {
    expect(saveCode('')).toBe(true);
    expect(loadSavedCode()).toEqual({ code: '', persistent: true });

    const unicode = '// ñandú 😀\nint main(void) { return 0; }\n';
    expect(saveCode(unicode)).toBe(true);
    expect(loadSavedCode()).toEqual({ code: unicode, persistent: true });
  });

  it('replaces unreadable stored data with the starter program and clears it', () => {
    for (const bad of ['{not json', '123', 'null', '[]', '{}', '{"code":42}']) {
      localStorage.setItem(CODE_KEY, bad);
      expect(loadSavedCode()).toEqual({ code: STARTER_PROGRAM, persistent: true });
      expect(localStorage.getItem(CODE_KEY)).toBeNull();
    }
  });

  it('reports persistent: false when localStorage cannot be read or written', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(loadSavedCode()).toEqual({ code: STARTER_PROGRAM, persistent: false });

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(saveCode('int main(void) {}')).toBe(false);
  });
});
