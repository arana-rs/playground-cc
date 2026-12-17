// Browser persistence for the editor's code: saved in `localStorage` under `CODE_KEY`, and
// replaced with the starter program when nothing is saved or the stored value cannot be read
// (design/frontend.md#saving-the-code).
import { STARTER_PROGRAM } from './starter';

export const CODE_KEY = 'playground-cc.code';

/** How long after the last edit to persist the code automatically. */
export const SAVE_DELAY_MS = 400;

export interface LoadedCode {
  readonly code: string;
  /** False when `localStorage` could not be read, so edits will not survive a reload. */
  readonly persistent: boolean;
}

/**
 * Loads saved code from `localStorage`, falling back to `fallback` if nothing is saved or the
 * stored payload is unreadable. Reports `persistent: false` when `localStorage` is unavailable.
 */
export function loadSavedCode(fallback = STARTER_PROGRAM): LoadedCode {
  let raw: string | null;
  try {
    raw = localStorage.getItem(CODE_KEY);
  } catch {
    return { code: fallback, persistent: false };
  }
  if (raw === null) return { code: fallback, persistent: true };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      'code' in parsed &&
      typeof (parsed as { code: unknown }).code === 'string'
    ) {
      return { code: (parsed as { code: string }).code, persistent: true };
    }
  } catch {
    // Unreadable data falls through and is cleared below.
  }
  try {
    localStorage.removeItem(CODE_KEY);
  } catch {
    // Ignore failure while clearing unreadable saved data.
  }
  return { code: fallback, persistent: true };
}

/** Persists `code` in `localStorage`, returning whether writing succeeded. */
export function saveCode(code: string): boolean {
  try {
    localStorage.setItem(CODE_KEY, JSON.stringify({ code }));
    return true;
  } catch {
    return false;
  }
}
