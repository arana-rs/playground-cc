// Text that cannot read differently from what it is: control and invisible characters are drawn as
// visible marks, the same in the editor, the console and diagnostic args
// (design/frontend-screens.md#console).

/**
 * Characters drawn as marks: the C0 controls but `\t` and `\n`, DEL, the C1 controls, the line and
 * paragraph separators, and every format character (Unicode's Cf, the bidirectional controls among
 * them).
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
export const SPECIAL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;

/** A run of special characters, matched whole so a long run is one piece. */
const SPECIALS = new RegExp(`${SPECIAL.source}+`, 'gu');

/** The C escapes with a name of their own; other control bytes are written in hex. */
const ESCAPES: Readonly<Record<number, string>> = {
  0: '\\0',
  7: '\\a',
  8: '\\b',
  11: '\\v',
  12: '\\f',
  13: '\\r',
};

/**
 * The mark for a special character, in ASCII so every monospace font draws it fast: a C0 control
 * or DEL as its C escape (`\r`, `\x1b`), and any other as its code point, `U+202E`.
 */
export function markOf(code: number): string {
  if (code < 0x20 || code === 0x7f) {
    return ESCAPES[code] ?? `\\x${code.toString(16).padStart(2, '0')}`;
  }
  return codePoint(code);
}

/** A code point as Unicode writes it: `U+000D`. */
export function codePoint(code: number): string {
  return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * Text cut into plain pieces and the runs of special characters between them, in order. A run is
 * one piece, so a text of a million control characters is drawn as a few elements, not a million.
 */
export type Piece = string | { codes: number[] };

export function pieces(text: string): Piece[] {
  const result: Piece[] = [];
  let at = 0;
  for (const match of text.matchAll(SPECIALS)) {
    if (match.index > at) result.push(text.slice(at, match.index));
    result.push({ codes: Array.from(match[0], (char) => char.codePointAt(0) as number) });
    at = match.index + match[0].length;
  }
  if (at < text.length) result.push(text.slice(at));
  return result;
}

/**
 * The marks of a run: symbols side by side, and a space on each side of a code point, so
 * `U+200B U+200B` reads as two.
 */
export function marksOf(codes: readonly number[]): string {
  let text = '';
  let wide = false;
  for (const code of codes) {
    const mark = markOf(code);
    const isWide = mark.startsWith('U+');
    if (text !== '' && (isWide || wide)) text += ' ';
    text += mark;
    wide = isWide;
  }
  return text;
}
