// The library functions that run during the program: `printf`, `putchar` and `puts`
// (design/libc.md). Each one is a generator that charges one step per byte it processes and
// pauses after each, so a long call runs across slices like any other code
// (design/engine.md#execution-model).
import { type Diagnostic, DiagnosticError, type Range } from './diagnostic';
import { type FormatSegment, formatFloat } from './float';
import type { Steps } from './steps';
import { formatType, type ScalarValue, type Type } from './types';

export type ArgumentValue = ScalarValue | Uint8Array;

export interface Argument {
  readonly value: ArgumentValue;
  readonly type: Type | 'string';
}

/** What a library function runs with. */
export interface LibraryCall {
  args: Argument[];
  /** Each argument's range. */
  ranges: Range[];
  /** The call's range. */
  range: Range;
  steps: Steps;
  /** Writes one byte of output, or stops with `limit.output`. */
  write(byte: number, range: Range): void;
}

/** A library function in progress; it ends with its `int` return value. */
export type Task = Generator<void, bigint, void>;

const PERCENT = 0x25;
const SPACE = 0x20;
const ZERO = 0x30;
const DIGITS = /^[0-9]$/;
const FLAGS = '-+ #0';
const SPECIFIERS = 'diouxXfFeEgGaAcspn%';
/** Each length modifier, with the specifiers C17 allows it on (7.21.6.1p7). */
const LENGTHS: ReadonlyMap<string, string> = new Map([
  ['hh', 'diouxXn'],
  ['h', 'diouxXn'],
  ['l', 'diouxXncsaAeEfFgG'],
  ['ll', 'diouxXn'],
  ['j', 'diouxXn'],
  ['z', 'diouxXn'],
  ['t', 'diouxXn'],
  ['L', 'aAeEfFgG'],
]);

const CONVERSION_RE = /^%([-+ #0]*)(\*|[1-9][0-9]*)?(\.(?:\*|[0-9]*))?(hh|h|ll|l|j|z|t|L)?(.)$/su;

function fail(code: Diagnostic['code'], range: Range, args: Diagnostic['args'] = {}): never {
  throw new DiagnosticError({ code, args, range });
}

/** Pauses, then charges the step of the work that follows. */
function* step(call: LibraryCall): Generator<void, void, void> {
  yield;
  call.steps.charge(1, call.range);
}

/** `putchar`: writes its argument converted to `unsigned char`, and returns that value. */
export function* putchar(call: LibraryCall): Task {
  const byte = Number(BigInt.asUintN(8, call.args[0]?.value as bigint));
  yield* step(call);
  call.write(byte, call.range);
  return BigInt(byte);
}

/** `puts`: writes its string and a newline, and returns what glibc returns, the bytes written. */
export function* puts(call: LibraryCall): Task {
  const bytes = call.args[0]?.value as Uint8Array;
  let written = 0;
  for (; written < bytes.length && bytes[written] !== 0; written++) {
    yield* step(call);
    call.write(bytes[written] as number, call.range);
  }
  yield* step(call);
  call.write(0x0a, call.range);
  return BigInt(written + 1);
}

/**
 * `printf`: writes its format, checking each conversion as it reaches it (design/libc.md#printf),
 * and returns the bytes written. One step per byte of the format it reads and per byte a
 * conversion writes.
 */
export function* printf(call: LibraryCall): Task {
  const format = call.args[0]?.value as Uint8Array;
  const [formatRange] = call.ranges as [Range];
  let written = 0n;
  let next = 1;
  let i = 0;

  const write = function* (byte: number): Generator<void, void, void> {
    yield* step(call);
    call.write(byte, call.range);
    written++;
  };

  const emitSegments = function* (segments: FormatSegment[]): Generator<void, void, void> {
    for (const seg of segments) {
      if (seg.kind === 'bytes') {
        for (const byte of seg.bytes) yield* write(byte);
      } else {
        for (let k = 0n; k < seg.count; k++) yield* write(seg.byte);
      }
    }
  };

  const takeArg = (conversion: string): { arg: Argument; range: Range } => {
    if (next >= call.args.length) {
      fail('ub.format_missing_argument', call.range, { conversion });
    }
    const arg = call.args[next] as Argument;
    const range = call.ranges[next] as Range;
    next++;
    return { arg, range };
  };

  while (i < format.length && format[i] !== 0) {
    if (format[i] !== PERCENT) {
      yield* write(format[i] as number);
      i++;
      continue;
    }
    const end = yield* readConversion(call, format, i);
    const bytes = format.subarray(i, end);
    i = end;
    const conversion = decode(bytes);
    const parsed = parseConversion(conversion);
    if (parsed === undefined) fail('ub.format_invalid', formatRange, { conversion });
    if (isUnsupportedConversion(parsed)) {
      fail('unsupported.conversion', formatRange, { conversion });
    }
    if (parsed.specifier === '%') {
      yield* write(PERCENT);
      continue;
    }

    let left = parsed.flags.includes('-');
    const plus = parsed.flags.includes('+');
    const space = parsed.flags.includes(' ');
    const alt = parsed.flags.includes('#');
    const zero = parsed.flags.includes('0');

    let width: bigint | undefined;
    if (parsed.width === '*') {
      const { arg, range } = takeArg(conversion);
      if (!matchesInt(arg.type)) mismatch(conversion, arg.type, range);
      const signed = BigInt.asIntN(32, arg.value as bigint);
      if (signed < 0n) {
        left = true;
        width = -signed;
      } else {
        width = signed;
      }
    } else if (parsed.width !== undefined) {
      width = BigInt(parsed.width);
    }

    let precision: bigint | undefined;
    if (parsed.precision === '.*') {
      const { arg, range } = takeArg(conversion);
      if (!matchesInt(arg.type)) mismatch(conversion, arg.type, range);
      const signed = BigInt.asIntN(32, arg.value as bigint);
      precision = signed < 0n ? undefined : signed;
    } else if (parsed.precision !== undefined) {
      const digits = parsed.precision.slice(1);
      precision = digits === '' ? 0n : BigInt(digits);
    }

    const { arg, range } = takeArg(conversion);
    if (!matchesConversion(parsed.specifier, parsed.length, arg.type)) {
      mismatch(conversion, arg.type, range);
    }

    if (parsed.specifier === 's') {
      const str = arg.value as Uint8Array;
      const limit =
        precision !== undefined && precision < BigInt(str.length) ? Number(precision) : str.length;
      let len = 0;
      while (len < limit && str[len] !== 0) len++;
      const pad = width !== undefined && width > BigInt(len) ? width - BigInt(len) : 0n;
      const segments: FormatSegment[] = [];
      if (!left && pad > 0n) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
      if (len > 0) segments.push({ kind: 'bytes', bytes: str.subarray(0, len) });
      if (left && pad > 0n) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
      yield* emitSegments(segments);
    } else if (parsed.specifier === 'c') {
      const ch = Number(BigInt.asUintN(8, arg.value as bigint));
      const pad = width !== undefined && width > 1n ? width - 1n : 0n;
      const segments: FormatSegment[] = [];
      if (!left && pad > 0n) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
      segments.push({ kind: 'bytes', bytes: Uint8Array.from([ch]) });
      if (left && pad > 0n) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
      yield* emitSegments(segments);
    } else if ('fFeEgGaA'.includes(parsed.specifier)) {
      const segments = formatFloat(arg.value as number, {
        specifier: parsed.specifier as 'f' | 'F' | 'e' | 'E' | 'g' | 'G' | 'a' | 'A',
        left,
        plus,
        space,
        alt,
        zero,
        ...(width !== undefined && { width }),
        ...(precision !== undefined && { precision }),
      });
      yield* emitSegments(segments);
    } else {
      const segments = formatInteger(arg.value as bigint, {
        specifier: parsed.specifier as 'd' | 'i' | 'u' | 'o' | 'x' | 'X',
        length: parsed.length,
        left,
        plus,
        space,
        alt,
        zero,
        ...(width !== undefined && { width }),
        ...(precision !== undefined && { precision }),
      });
      yield* emitSegments(segments);
    }
  }
  // Extra arguments were evaluated and are ignored, as C17 allows.
  return written;
}

interface ParsedConversion {
  flags: string;
  width: string | undefined;
  precision: string | undefined;
  length: string | undefined;
  specifier: string;
}

function parseConversion(conversion: string): ParsedConversion | undefined {
  const match = CONVERSION_RE.exec(conversion);
  if (match === null) return undefined;
  const [, flags = '', width, precision, length, specifier = ''] = match;
  if (!SPECIFIERS.includes(specifier)) return undefined;
  if (specifier === '%')
    return conversion === '%%' ? { flags, width, precision, length, specifier } : undefined;
  if (specifier === 'n' && (flags !== '' || width !== undefined || precision !== undefined)) {
    return undefined;
  }
  if (flags.includes('#') && !'oxXaAeEfFgG'.includes(specifier)) return undefined;
  if (flags.includes('0') && !'diouxXaAeEfFgG'.includes(specifier)) return undefined;
  if (precision !== undefined && !'diouxXaAeEfFgGs'.includes(specifier)) return undefined;
  if (length !== undefined && !(LENGTHS.get(length) as string).includes(specifier))
    return undefined;
  return { flags, width, precision, length, specifier };
}

function isUnsupportedConversion(parsed: ParsedConversion): boolean {
  if (parsed.specifier === 'n' || parsed.specifier === 'p' || parsed.length === 'L') return true;
  if (parsed.length === 'l' && (parsed.specifier === 'c' || parsed.specifier === 's')) return true;
  return false;
}

function matchesInt(type: Type | 'string'): boolean {
  return type !== 'string' && (type.base === 'int' || type.base === 'unsigned int');
}

function matchesLong(type: Type | 'string'): boolean {
  return type !== 'string' && (type.base === 'long' || type.base === 'unsigned long');
}

function matchesLongLong(type: Type | 'string'): boolean {
  return type !== 'string' && (type.base === 'long long' || type.base === 'unsigned long long');
}

function matchesConversion(
  specifier: string,
  length: string | undefined,
  type: Type | 'string',
): boolean {
  if (specifier === 's') return type === 'string';
  if (specifier === 'c') return matchesInt(type);
  if ('fFeEgGaA'.includes(specifier)) return type !== 'string' && type.base === 'double';
  if (length === 'll') return matchesLongLong(type);
  if (length === 'l' || length === 'j' || length === 'z' || length === 't')
    return matchesLong(type);
  return matchesInt(type);
}

function mismatch(conversion: string, type: Type | 'string', range: Range): never {
  fail('ub.format_mismatch', range, {
    conversion,
    type: type === 'string' ? 'char *' : formatType(type),
  });
}

function formatInteger(
  raw: bigint,
  options: {
    specifier: 'd' | 'i' | 'u' | 'o' | 'x' | 'X';
    length: string | undefined;
    left: boolean;
    plus: boolean;
    space: boolean;
    alt: boolean;
    zero: boolean;
    width?: bigint;
    precision?: bigint;
  },
): FormatSegment[] {
  const { specifier, length, left, plus, space, alt, zero, width, precision } = options;
  const signedSpec = specifier === 'd' || specifier === 'i';
  const bits = length === 'hh' ? 8 : length === 'h' ? 16 : length === undefined ? 32 : 64;
  const narrowed = signedSpec ? BigInt.asIntN(bits, raw) : BigInt.asUintN(bits, raw);

  let sign = '';
  let mag = narrowed;
  if (signedSpec) {
    if (narrowed < 0n) {
      sign = '-';
      mag = -narrowed;
    } else if (plus) {
      sign = '+';
    } else if (space) {
      sign = ' ';
    }
  }

  const radix = specifier === 'o' ? 8 : specifier === 'x' || specifier === 'X' ? 16 : 10;
  let prefix = '';
  if (alt && mag !== 0n) {
    if (specifier === 'x') prefix = '0x';
    else if (specifier === 'X') prefix = '0X';
  }

  let digits = '';
  if (mag === 0n && precision === 0n) {
    if (alt && specifier === 'o') digits = '0';
  } else {
    digits = mag.toString(radix);
    if (specifier === 'X') digits = digits.toUpperCase();
  }

  const minDigits = precision ?? (alt && specifier === 'o' && digits === '' ? 1n : 1n);
  let digitZeros = 0n;
  if (digits.length === 0) {
    digitZeros = precision === 0n ? 0n : minDigits;
  } else {
    const needed = BigInt(digits.length) < minDigits ? minDigits - BigInt(digits.length) : 0n;
    digitZeros = alt && specifier === 'o' && digits[0] !== '0' && needed === 0n ? 1n : needed;
  }

  const useZeroPad = zero && !left && precision === undefined;
  const totalLen = BigInt(sign.length + prefix.length) + digitZeros + BigInt(digits.length);
  const pad = width !== undefined && width > totalLen ? width - totalLen : 0n;

  const segments: FormatSegment[] = [];
  const pushAscii = (text: string) => {
    if (text.length > 0) {
      segments.push({ kind: 'bytes', bytes: Uint8Array.from(text, (c) => c.charCodeAt(0)) });
    }
  };

  if (pad > 0n && !left && !useZeroPad) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
  pushAscii(sign);
  pushAscii(prefix);
  if (pad > 0n && useZeroPad) segments.push({ kind: 'repeat', byte: ZERO, count: pad });
  if (digitZeros > 0n) segments.push({ kind: 'repeat', byte: ZERO, count: digitZeros });
  pushAscii(digits);
  if (pad > 0n && left) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
  return segments;
}

/**
 * Reads the conversion at `start`, one step per byte, and returns where it ends: after `%`, its
 * flags, width, precision and length modifier, and the next character (a whole UTF-8 character,
 * so the conversion reads as written), or at the end of the format.
 */
function* readConversion(
  call: LibraryCall,
  format: Uint8Array,
  start: number,
): Generator<void, number, void> {
  const char = (at: number) =>
    at < format.length && format[at] !== 0 ? String.fromCharCode(format[at] as number) : '';
  let i = start;
  const take = function* (): Generator<void, void, void> {
    yield* step(call);
    i++;
  };
  yield* take();
  while (char(i) !== '' && FLAGS.includes(char(i))) yield* take();
  if (char(i) === '*') yield* take();
  else while (DIGITS.test(char(i))) yield* take();
  if (char(i) === '.') {
    yield* take();
    if (char(i) === '*') yield* take();
    else while (DIGITS.test(char(i))) yield* take();
  }
  const length = ['hh', 'h', 'll', 'l', 'j', 'z', 't', 'L'].find((l) =>
    [...l].every((c, k) => char(i + k) === c),
  );
  for (const _ of length ?? '') yield* take();
  if (char(i) === '') return i;
  const lead = format[i] as number;
  const size =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 1;
  const last = i + size;
  yield* take();
  while (i < last && i < format.length && ((format[i] as number) & 0xc0) === 0x80) yield* take();
  return i;
}

/** UTF-8 bytes as text; when they are not valid UTF-8, each byte past ASCII is U+FFFD. */
function decode(bytes: Uint8Array): string {
  try {
    return decodeURIComponent(
      Array.from(bytes, (b) => `%${b.toString(16).padStart(2, '0')}`).join(''),
    );
  } catch {
    return Array.from(bytes, (b) => (b < 0x80 ? String.fromCharCode(b) : '\uFFFD')).join('');
  }
}
