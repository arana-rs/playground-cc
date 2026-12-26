// Browser persistence for the editor's program files: saved in `localStorage` under `CODE_KEY`,
// migrating legacy single-file payloads as `main.c`, and replaced with the starter program when
// nothing is saved or the stored value cannot be read (design/frontend.md#saving-the-code).
import type { SourceInput } from 'engine';
import { validateProgramFiles } from './files';
import { STARTER_FILES } from './starter';

export const CODE_KEY = 'playground-cc.code';

/** How long after the last edit to persist the program automatically. */
export const SAVE_DELAY_MS = 400;

/** A fresh copy of the default starter program's files. */
export function starterFiles(): SourceInput[] {
  return STARTER_FILES.map(({ name, text }) => ({ name, text }));
}

export interface LoadedProgram {
  readonly files: SourceInput[];
  readonly active: string;
  /** False when `localStorage` could not be read, so edits will not survive a reload. */
  readonly persistent: boolean;
}

function cloneFallback(fallback: readonly SourceInput[]): {
  files: SourceInput[];
  active: string;
} {
  const files = fallback.map(({ name, text }) => ({ name, text }));
  return { files, active: files[0]?.name ?? 'main.c' };
}

/**
 * Loads the saved program from `localStorage`, migrating legacy `{ code }` entries as `main.c`
 * and falling back to `fallback` if nothing is saved or the stored payload is invalid. Reports
 * `persistent: false` when `localStorage` is unavailable.
 */
export function loadSavedProgram(fallback: readonly SourceInput[] = starterFiles()): LoadedProgram {
  let raw: string | null;
  try {
    raw = localStorage.getItem(CODE_KEY);
  } catch {
    return { ...cloneFallback(fallback), persistent: false };
  }
  if (raw === null) return { ...cloneFallback(fallback), persistent: true };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      if (
        'files' in parsed &&
        !('code' in parsed) &&
        validateProgramFiles((parsed as { files: unknown }).files)
      ) {
        const record = parsed as { files: SourceInput[]; active?: unknown };
        if (
          'active' in record &&
          record.active !== undefined &&
          typeof record.active !== 'string'
        ) {
          // Invalid active field falls through and clears the payload below.
        } else {
          const files = record.files.map(({ name, text }) => ({ name, text }));
          const active =
            typeof record.active === 'string' && files.some((file) => file.name === record.active)
              ? record.active
              : (files[0] as SourceInput).name;
          return { files, active, persistent: true };
        }
      } else if (
        !('files' in parsed) &&
        'code' in parsed &&
        typeof (parsed as { code: unknown }).code === 'string'
      ) {
        return {
          files: [{ name: 'main.c', text: (parsed as { code: string }).code }],
          active: 'main.c',
          persistent: true,
        };
      }
    }
  } catch {
    // Unreadable data falls through and is cleared below.
  }
  try {
    localStorage.removeItem(CODE_KEY);
  } catch {
    // Ignore failure while clearing unreadable saved data.
  }
  return { ...cloneFallback(fallback), persistent: true };
}

/** Persists the program's files and active file name in `localStorage`, returning whether writing succeeded. */
export function saveProgram(files: readonly SourceInput[], active: string): boolean {
  try {
    localStorage.setItem(
      CODE_KEY,
      JSON.stringify({
        files: files.map(({ name, text }) => ({ name, text })),
        active,
      }),
    );
    return true;
  } catch {
    return false;
  }
}
