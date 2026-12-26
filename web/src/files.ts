// File-name rules, program file validation, and safe text formatting for refused names
// (design/sharing.md#file-names, design/limits.md#run-limits, design/security.md).
import { LIMITS, type SourceInput } from 'engine';
import { marksOf, pieces } from './visible';

/** Maximum number of files in a single program (provisional, design/limits.md#run-limits). */
export const FILE_LIMIT = 16;

/** Maximum length of a file name in characters (chosen, design/limits.md#run-limits). */
export const FILE_NAME_MAX_LENGTH = 64;

const FILE_NAME_CHARS = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const FILE_EXTENSION_PATTERN = /\.(c|h)$/;

export type FileNameError = 'empty' | 'too_long' | 'bad_extension' | 'invalid_name' | 'duplicate';

export type FileNameValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: FileNameError };

/**
 * Formats a refused file name for display in a plain-text notice: control, invisible, and
 * bidirectional characters become visible marks, tabs and newlines become escapes, and long names
 * are capped at `LIMITS.text` characters ending in `…`.
 */
export function formatRefusedName(raw: string): string {
  let sample = raw;
  if (raw.length > LIMITS.text + 1) {
    let count = 0;
    let end = 0;
    for (const ch of raw) {
      end += ch.length;
      count++;
      if (count > LIMITS.text) break;
    }
    sample = raw.slice(0, end);
  }
  let visible = '';
  for (const piece of pieces(sample)) {
    visible +=
      typeof piece === 'string'
        ? piece.replaceAll('\t', '\\t').replaceAll('\n', '\\n')
        : marksOf(piece.codes);
  }
  const chars = Array.from(visible);
  if (chars.length <= LIMITS.text) return visible;
  return `${chars.slice(0, LIMITS.text - 1).join('')}…`;
}

/**
 * Validates a single file name against the spec's rules without trimming whitespace:
 * non-empty, at most 64 characters, `.c` or `.h` suffix, ASCII `[A-Za-z0-9_][A-Za-z0-9_.-]*`,
 * no `..`, and unique ignoring case within the program (optionally excluding `options.exclude`).
 */
export function validateFileName(
  name: string,
  existingNames: readonly string[],
  options?: { readonly exclude?: string },
): FileNameValidation {
  if (name.length === 0) return { ok: false, error: 'empty' };
  if (name.length > FILE_NAME_MAX_LENGTH) return { ok: false, error: 'too_long' };
  if (!FILE_NAME_CHARS.test(name) || name.includes('..')) {
    return { ok: false, error: 'invalid_name' };
  }
  if (!FILE_EXTENSION_PATTERN.test(name)) return { ok: false, error: 'bad_extension' };
  const lower = name.toLowerCase();
  const excludeLower = options?.exclude?.toLowerCase();
  for (const existing of existingNames) {
    const existingLower = existing.toLowerCase();
    if (excludeLower !== undefined && existingLower === excludeLower) continue;
    if (existingLower === lower) return { ok: false, error: 'duplicate' };
  }
  return { ok: true };
}

/** Validates an untrusted array of program files (count, shape, valid unique names). */
export function validateProgramFiles(files: unknown): files is SourceInput[] {
  if (!Array.isArray(files) || files.length < 1 || files.length > FILE_LIMIT) return false;
  const seen: string[] = [];
  for (const item of files) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return false;
    if (!('name' in item) || typeof item.name !== 'string') return false;
    if (!('text' in item) || typeof item.text !== 'string') return false;
    if (!validateFileName(item.name, seen).ok) return false;
    seen.push(item.name);
  }
  return true;
}
