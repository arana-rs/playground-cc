// The library functions that run during the program (design/libc.md). Each one is a generator
// that charges one step per byte it processes and pauses after each, so a long call runs
// across slices like any other code (design/engine.md#execution-model).
import { type Diagnostic, DiagnosticError, type Range } from './diagnostic';
import { type FormatSegment, formatFloat } from './float';
import { type Memory, NULL_POINTER, type PointerValue, type RuntimeValue } from './memory';
import type { Steps } from './steps';
import { formatType, isCharType, isVoid, type Type } from './types';

export type ArgumentValue = RuntimeValue;

export interface Argument {
  readonly value: ArgumentValue;
  readonly type: Type;
}

/** What a library function runs with. */
export interface LibraryCall {
  args: Argument[];
  /** Each argument's range. */
  ranges: Range[];
  /** The call's range. */
  range: Range;
  steps: Steps;
  memory: Memory;
  /** Writes one byte of output, or stops with `limit.output`. */
  write(byte: number, range: Range): void;
}

/** A library function in progress; it ends with its return value. */
export type Task = Generator<void, RuntimeValue, void>;

const PERCENT = 0x25;
const SPACE = 0x20;
const ZERO = 0x30;
const DIGITS = /^[0-9]$/;
const FLAGS = '-+ #0';
const SPECIFIERS = 'diouxXfFeEgGaAcspn%';
/** Each length modifier, with the specifiers C11 allows it on (7.21.6.1p7). */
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

function ptrAt(memory: Memory, base: PointerValue, offset: bigint, range: Range): PointerValue {
  return offset === 0n ? base : memory.pointerAdd(base, offset, range);
}

function checkSameBlockOverlap(
  aPtr: PointerValue,
  aBlockId: number,
  aLen: bigint,
  bPtr: PointerValue,
  bBlockId: number,
  bLen: bigint,
  fnName: string,
  range: Range,
): void {
  if (aBlockId !== bBlockId || aLen === 0n || bLen === 0n) return;
  if (aPtr.offset < bPtr.offset + bLen && bPtr.offset < aPtr.offset + aLen) {
    fail('ub.overlapping_copy', range, { function: fnName });
  }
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
  const base = call.args[0]?.value as PointerValue;
  const range = call.ranges[0] ?? call.range;
  let written = 0n;
  for (;;) {
    yield* step(call);
    const byte = call.memory.readByte(ptrAt(call.memory, base, written, range), range);
    if (byte === 0) {
      call.write(0x0a, call.range);
      return written + 1n;
    }
    call.write(byte, call.range);
    written++;
  }
}

/** `strlen`: returns the number of bytes before the terminating null byte. */
export function* strlen(call: LibraryCall): Task {
  const s = call.args[0]?.value as PointerValue;
  const range = call.ranges[0] ?? call.range;
  let len = 0n;
  for (;;) {
    yield* step(call);
    if (call.memory.readByte(ptrAt(call.memory, s, len, range), range) === 0) return len;
    len++;
  }
}

/** `strcpy`: copies `src` (including NUL) to `dst` and returns `dst`. */
export function* strcpy(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  yield* copyStringTail(call, dst, rDst, src, rSrc, 0n, 'strcpy');
  return dst;
}

function* copyStringTail(
  call: LibraryCall,
  dst: PointerValue,
  rDst: Range,
  src: PointerValue,
  rSrc: Range,
  initialCheckDstOffset: bigint,
  fnName: string,
): Generator<void, void, void> {
  const srcBlock = call.memory.checkUse(src, rSrc);
  const dstBlock = call.memory.checkUse(dst, rDst);
  if (dstBlock.id !== srcBlock.id) {
    let i = 0n;
    for (;;) {
      yield* step(call);
      const b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
      call.memory.writeByte(ptrAt(call.memory, dst, i, rDst), b, rDst);
      if (b === 0) return;
      i++;
    }
  }
  const dist = dst.offset >= src.offset ? dst.offset - src.offset : src.offset - dst.offset;
  const buf: number[] = [];
  let i = 0n;
  for (;;) {
    yield* step(call);
    if (i === 0n) {
      call.memory.checkAccess(ptrAt(call.memory, dst, initialCheckDstOffset, rDst), 1, true, rDst);
    }
    const b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
    if (i >= dist) fail('ub.overlapping_copy', call.range, { function: fnName });
    buf.push(b);
    i++;
    if (b === 0) break;
  }
  for (let j = 0; j < buf.length; j++) {
    call.memory.writeByte(ptrAt(call.memory, dst, BigInt(j), rDst), buf[j] as number, rDst);
  }
}

/** `strncpy`: copies up to `n` bytes from `src` to `dst`, zero-padding any remainder. */
export function* strncpy(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  if (n === 0n) return dst;

  const srcBlock = call.memory.checkUse(src, rSrc);
  const dstBlock = call.memory.checkUse(dst, rDst);
  if (dstBlock.id !== srcBlock.id) {
    let ended = false;
    for (let i = 0n; i < n; i++) {
      yield* step(call);
      let b = 0;
      if (!ended) {
        b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
        if (b === 0) ended = true;
      }
      call.memory.writeByte(ptrAt(call.memory, dst, i, rDst), b, rDst);
    }
    return dst;
  }

  const buf: number[] = [];
  for (let i = 0n; i < n; i++) {
    yield* step(call);
    if (i === 0n) call.memory.checkAccess(dst, 1, true, rDst);
    const b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
    if (dst.offset <= src.offset && src.offset < dst.offset + n) {
      fail('ub.overlapping_copy', call.range, { function: 'strncpy' });
    }
    if (src.offset < dst.offset && i >= dst.offset - src.offset) {
      fail('ub.overlapping_copy', call.range, { function: 'strncpy' });
    }
    buf.push(b);
    if (b === 0) break;
  }
  for (let j = 0; j < buf.length; j++) {
    call.memory.writeByte(ptrAt(call.memory, dst, BigInt(j), rDst), buf[j] as number, rDst);
  }
  for (let k = BigInt(buf.length); k < n; k++) {
    yield* step(call);
    call.memory.writeByte(ptrAt(call.memory, dst, k, rDst), 0, rDst);
  }
  return dst;
}

/** `strcat`: appends `src` to `dst` and returns `dst`. */
export function* strcat(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  let dstLen = 0n;
  for (;;) {
    yield* step(call);
    if (call.memory.readByte(ptrAt(call.memory, dst, dstLen, rDst), rDst) === 0) break;
    dstLen++;
  }
  const appendDst = ptrAt(call.memory, dst, dstLen, rDst);
  yield* copyStringTail(call, appendDst, rDst, src, rSrc, 0n, 'strcat');
  return dst;
}

/** `strncat`: appends up to `n` non-NUL bytes from `src` plus NUL to `dst` and returns `dst`. */
export function* strncat(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  let dstLen = 0n;
  for (;;) {
    yield* step(call);
    if (call.memory.readByte(ptrAt(call.memory, dst, dstLen, rDst), rDst) === 0) break;
    dstLen++;
  }
  const appendDst = ptrAt(call.memory, dst, dstLen, rDst);
  if (n === 0n) {
    yield* step(call);
    call.memory.writeByte(appendDst, 0, rDst);
    return dst;
  }

  const srcBlock = call.memory.checkUse(src, rSrc);
  const dstBlock = call.memory.checkUse(dst, rDst);
  if (dstBlock.id !== srcBlock.id) {
    let i = 0n;
    for (; i < n; i++) {
      yield* step(call);
      const b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
      if (b === 0) {
        call.memory.writeByte(ptrAt(call.memory, appendDst, i, rDst), 0, rDst);
        return dst;
      }
      call.memory.writeByte(ptrAt(call.memory, appendDst, i, rDst), b, rDst);
    }
    yield* step(call);
    call.memory.writeByte(ptrAt(call.memory, appendDst, i, rDst), 0, rDst);
    return dst;
  }

  const appendOff = appendDst.offset;
  const buf: number[] = [];
  let sawNul = false;
  for (let i = 0n; i < n; i++) {
    yield* step(call);
    if (i === 0n) call.memory.checkAccess(appendDst, 1, true, rDst);
    const b = call.memory.readByte(ptrAt(call.memory, src, i, rSrc), rSrc);
    if (src.offset < appendOff && i >= appendOff - src.offset) {
      fail('ub.overlapping_copy', call.range, { function: 'strncat' });
    }
    if (src.offset === appendOff) fail('ub.overlapping_copy', call.range, { function: 'strncat' });
    if (src.offset > appendOff) {
      const writesSoFar = BigInt(buf.length) + 1n;
      if (writesSoFar > src.offset - appendOff) {
        fail('ub.overlapping_copy', call.range, { function: 'strncat' });
      }
    }
    if (b === 0) {
      sawNul = true;
      break;
    }
    buf.push(b);
  }
  if (!sawNul && src.offset > appendOff && BigInt(buf.length) + 1n > src.offset - appendOff) {
    fail('ub.overlapping_copy', call.range, { function: 'strncat' });
  }
  for (let j = 0; j < buf.length; j++) {
    call.memory.writeByte(ptrAt(call.memory, appendDst, BigInt(j), rDst), buf[j] as number, rDst);
  }
  if (!sawNul) yield* step(call);
  call.memory.writeByte(ptrAt(call.memory, appendDst, BigInt(buf.length), rDst), 0, rDst);
  return dst;
}

/** `strcmp`: lexicographically compares unsigned bytes of `s1` and `s2`. */
export function* strcmp(call: LibraryCall): Task {
  const s1 = call.args[0]?.value as PointerValue;
  const s2 = call.args[1]?.value as PointerValue;
  const r1 = call.ranges[0] ?? call.range;
  const r2 = call.ranges[1] ?? call.range;
  let i = 0n;
  for (;;) {
    yield* step(call);
    const b1 = call.memory.readByte(ptrAt(call.memory, s1, i, r1), r1);
    const b2 = call.memory.readByte(ptrAt(call.memory, s2, i, r2), r2);
    if (b1 !== b2) return BigInt(b1 - b2);
    if (b1 === 0) return 0n;
    i++;
  }
}

/** `strncmp`: compares at most `n` unsigned bytes of `s1` and `s2`. */
export function* strncmp(call: LibraryCall): Task {
  const s1 = call.args[0]?.value as PointerValue;
  const s2 = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const r1 = call.ranges[0] ?? call.range;
  const r2 = call.ranges[1] ?? call.range;
  for (let i = 0n; i < n; i++) {
    yield* step(call);
    const b1 = call.memory.readByte(ptrAt(call.memory, s1, i, r1), r1);
    const b2 = call.memory.readByte(ptrAt(call.memory, s2, i, r2), r2);
    if (b1 !== b2) return BigInt(b1 - b2);
    if (b1 === 0) return 0n;
  }
  return 0n;
}

/** `strchr`: finds first occurrence of `(unsigned char)c` in `s` (including NUL). */
export function* strchr(call: LibraryCall): Task {
  const s = call.args[0]?.value as PointerValue;
  const target = Number(BigInt.asUintN(8, call.args[1]?.value as bigint));
  const range = call.ranges[0] ?? call.range;
  let i = 0n;
  for (;;) {
    yield* step(call);
    const ptr = ptrAt(call.memory, s, i, range);
    const b = call.memory.readByte(ptr, range);
    if (b === target) return ptr;
    if (b === 0) return NULL_POINTER;
    i++;
  }
}

/** `strrchr`: finds last occurrence of `(unsigned char)c` in `s` (including NUL). */
export function* strrchr(call: LibraryCall): Task {
  const s = call.args[0]?.value as PointerValue;
  const target = Number(BigInt.asUintN(8, call.args[1]?.value as bigint));
  const range = call.ranges[0] ?? call.range;
  let found: PointerValue = NULL_POINTER;
  let i = 0n;
  for (;;) {
    yield* step(call);
    const ptr = ptrAt(call.memory, s, i, range);
    const b = call.memory.readByte(ptr, range);
    if (b === target) found = ptr;
    if (b === 0) return found;
    i++;
  }
}

/** `strstr`: locates first occurrence of `needle` in `haystack` using O(N + M) KMP. */
export function* strstr(call: LibraryCall): Task {
  const haystack = call.args[0]?.value as PointerValue;
  const needle = call.args[1]?.value as PointerValue;
  const rHaystack = call.ranges[0] ?? call.range;
  const rNeedle = call.ranges[1] ?? call.range;

  const pattern: number[] = [];
  for (let i = 0n; ; i++) {
    yield* step(call);
    const b = call.memory.readByte(ptrAt(call.memory, needle, i, rNeedle), rNeedle);
    if (b === 0) break;
    pattern.push(b);
  }
  if (pattern.length === 0) {
    call.memory.checkUse(haystack, rHaystack);
    return haystack;
  }

  const lps = new Array<number>(pattern.length).fill(0);
  for (let i = 1, len = 0; i < pattern.length; ) {
    if (pattern[i] === pattern[len]) {
      len++;
      lps[i] = len;
      i++;
    } else if (len > 0) {
      len = lps[len - 1] as number;
    } else {
      lps[i] = 0;
      i++;
    }
  }

  let matched = 0;
  for (let hi = 0n; ; hi++) {
    yield* step(call);
    const b = call.memory.readByte(ptrAt(call.memory, haystack, hi, rHaystack), rHaystack);
    if (b === 0) return NULL_POINTER;
    while (matched > 0 && b !== (pattern[matched] as number)) {
      matched = lps[matched - 1] as number;
    }
    if (b === (pattern[matched] as number)) {
      matched++;
      if (matched === pattern.length) {
        return ptrAt(call.memory, haystack, hi - BigInt(pattern.length) + 1n, rHaystack);
      }
    }
  }
}

/** `memcpy`: copies `n` raw cells (preserving unwritten state and pointer provenance). */
export function* memcpy(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  if (n === 0n) return dst;

  const srcBlock = call.memory.checkUse(src, rSrc);
  const dstBlock = call.memory.checkUse(dst, rDst);
  checkSameBlockOverlap(dst, dstBlock.id, n, src, srcBlock.id, n, 'memcpy', call.range);

  for (let i = 0n; i < n; i++) {
    yield* step(call);
    call.memory.copyCell(
      ptrAt(call.memory, dst, i, rDst),
      ptrAt(call.memory, src, i, rSrc),
      call.range,
    );
  }
  return dst;
}

/** `memmove`: copies `n` raw cells, handling overlapping regions. */
export function* memmove(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const src = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const rDst = call.ranges[0] ?? call.range;
  const rSrc = call.ranges[1] ?? call.range;
  if (n === 0n) return dst;

  const srcBlock = call.memory.checkUse(src, rSrc);
  const dstBlock = call.memory.checkUse(dst, rDst);
  const backwards =
    dstBlock.id === srcBlock.id && dst.offset > src.offset && dst.offset < src.offset + n;

  if (backwards) {
    for (let i = n - 1n; i >= 0n; i--) {
      yield* step(call);
      call.memory.copyCell(
        ptrAt(call.memory, dst, i, rDst),
        ptrAt(call.memory, src, i, rSrc),
        call.range,
      );
    }
  } else {
    for (let i = 0n; i < n; i++) {
      yield* step(call);
      call.memory.copyCell(
        ptrAt(call.memory, dst, i, rDst),
        ptrAt(call.memory, src, i, rSrc),
        call.range,
      );
    }
  }
  return dst;
}

/** `memset`: writes `n` bytes of `(unsigned char)c` starting at `dst`. */
export function* memset(call: LibraryCall): Task {
  const dst = call.args[0]?.value as PointerValue;
  const byte = Number(BigInt.asUintN(8, call.args[1]?.value as bigint));
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const rDst = call.ranges[0] ?? call.range;
  for (let i = 0n; i < n; i++) {
    yield* step(call);
    call.memory.writeByte(ptrAt(call.memory, dst, i, rDst), byte, rDst);
  }
  return dst;
}

/** `memcmp`: compares `n` unsigned bytes from `s1` and `s2`. */
export function* memcmp(call: LibraryCall): Task {
  const s1 = call.args[0]?.value as PointerValue;
  const s2 = call.args[1]?.value as PointerValue;
  const n = BigInt.asUintN(64, call.args[2]?.value as bigint);
  const r1 = call.ranges[0] ?? call.range;
  const r2 = call.ranges[1] ?? call.range;
  for (let i = 0n; i < n; i++) {
    yield* step(call);
    const b1 = call.memory.readByte(ptrAt(call.memory, s1, i, r1), r1);
    const b2 = call.memory.readByte(ptrAt(call.memory, s2, i, r2), r2);
    if (b1 !== b2) return BigInt(b1 - b2);
  }
  return 0n;
}

/**
 * `printf`: writes its format, checking each conversion as it reaches it (design/libc.md#printf),
 * and returns the bytes written. One step per byte of the format it reads and per byte a
 * conversion writes.
 */
export function* printf(call: LibraryCall): Task {
  const formatPtr = call.args[0]?.value as PointerValue;
  const [formatRange] = call.ranges as [Range];
  let written = 0n;
  let next = 1;
  let i = 0n;

  const readFormat = (offset: bigint): number =>
    call.memory.readByte(ptrAt(call.memory, formatPtr, offset, formatRange), formatRange);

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

  for (;;) {
    const ch = readFormat(i);
    if (ch === 0) break;
    if (ch !== PERCENT) {
      yield* write(ch);
      i++;
      continue;
    }
    const { bytes, nextOffset } = yield* readConversion(call, readFormat, i);
    i = nextOffset;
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
      const strPtr = arg.value as PointerValue;
      if (precision === 0n) {
        call.memory.checkUse(strPtr, range);
        if (width !== undefined && width > 0n) {
          yield* emitSegments([{ kind: 'repeat', byte: SPACE, count: width }]);
        }
      } else if (left || width === undefined || width === 0n) {
        let len = 0n;
        while (precision === undefined || len < precision) {
          const b = call.memory.readByte(ptrAt(call.memory, strPtr, len, range), range);
          if (b === 0) break;
          yield* write(b);
          len++;
        }
        if (width !== undefined && width > len) {
          yield* emitSegments([{ kind: 'repeat', byte: SPACE, count: width - len }]);
        }
      } else {
        const buf: number[] = [];
        let ended = false;
        let len = 0n;
        while ((precision === undefined || len < precision) && len < width) {
          const b = call.memory.readByte(ptrAt(call.memory, strPtr, len, range), range);
          if (b === 0) {
            ended = true;
            break;
          }
          buf.push(b);
          len++;
        }
        if (width > len) {
          yield* emitSegments([{ kind: 'repeat', byte: SPACE, count: width - len }]);
        }
        for (const b of buf) yield* write(b);
        while (!ended && (precision === undefined || len < precision)) {
          const b = call.memory.readByte(ptrAt(call.memory, strPtr, len, range), range);
          if (b === 0) break;
          yield* write(b);
          len++;
        }
      }
    } else if (parsed.specifier === 'p') {
      const ptr = arg.value as PointerValue;
      const text = ptr.block === null && !ptr.invalid ? '(nil)' : `0x${ptr.address.toString(16)}`;
      const out = Uint8Array.from(text, (c) => c.charCodeAt(0));
      const pad =
        width !== undefined && width > BigInt(out.length) ? width - BigInt(out.length) : 0n;
      const segments: FormatSegment[] = [];
      if (!left && pad > 0n) segments.push({ kind: 'repeat', byte: SPACE, count: pad });
      segments.push({ kind: 'bytes', bytes: out });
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
  // Extra arguments were evaluated and are ignored, as C11 allows.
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
  if (specifier === '%') {
    return conversion === '%%' ? { flags, width, precision, length, specifier } : undefined;
  }
  if (specifier === 'n' && (flags !== '' || width !== undefined || precision !== undefined)) {
    return undefined;
  }
  if (flags.includes('#') && !'oxXaAeEfFgG'.includes(specifier)) return undefined;
  if (flags.includes('0') && !'diouxXaAeEfFgG'.includes(specifier)) return undefined;
  if (precision !== undefined && !'diouxXaAeEfFgGs'.includes(specifier)) return undefined;
  if (length !== undefined && !(LENGTHS.get(length) as string).includes(specifier)) {
    return undefined;
  }
  return { flags, width, precision, length, specifier };
}

function isUnsupportedConversion(parsed: ParsedConversion): boolean {
  if (parsed.specifier === 'n' || parsed.length === 'L') return true;
  if (parsed.length === 'l' && (parsed.specifier === 'c' || parsed.specifier === 's')) return true;
  return false;
}

function matchesInt(type: Type): boolean {
  return type.kind === 'scalar' && (type.base === 'int' || type.base === 'unsigned int');
}

function matchesLong(type: Type): boolean {
  return type.kind === 'scalar' && (type.base === 'long' || type.base === 'unsigned long');
}

function matchesLongLong(type: Type): boolean {
  return (
    type.kind === 'scalar' && (type.base === 'long long' || type.base === 'unsigned long long')
  );
}

function matchesConversion(specifier: string, length: string | undefined, type: Type): boolean {
  if (specifier === 's') return type.kind === 'pointer' && isCharType(type.target);
  if (specifier === 'p') {
    return type.kind === 'pointer' && (isVoid(type.target) || isCharType(type.target));
  }
  if (specifier === 'c') return matchesInt(type);
  if ('fFeEgGaA'.includes(specifier)) return type.kind === 'scalar' && type.base === 'double';
  if (length === 'll') return matchesLongLong(type);
  if (length === 'l' || length === 'j' || length === 'z' || length === 't') {
    return matchesLong(type);
  }
  return matchesInt(type);
}

function mismatch(conversion: string, type: Type, range: Range): never {
  fail('ub.format_mismatch', range, { conversion, type: formatType(type) });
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
 * Reads the conversion at `start`, one step per byte, and returns its bytes and the next offset:
 * after `%`, its flags, width, precision and length modifier, and the next UTF-8 character, or at
 * the terminating null byte.
 */
function* readConversion(
  call: LibraryCall,
  readFormat: (offset: bigint) => number,
  start: bigint,
): Generator<void, { bytes: Uint8Array; nextOffset: bigint }, void> {
  const bytes: number[] = [];
  const peek = (): number => readFormat(start + BigInt(bytes.length));
  const peekChar = (): string => {
    const b = peek();
    return b === 0 ? '' : String.fromCharCode(b);
  };
  const take = function* (): Generator<void, void, void> {
    yield* step(call);
    bytes.push(peek());
  };

  yield* take();
  while (peekChar() !== '' && FLAGS.includes(peekChar())) yield* take();
  if (peekChar() === '*') yield* take();
  else while (DIGITS.test(peekChar())) yield* take();
  if (peekChar() === '.') {
    yield* take();
    if (peekChar() === '*') yield* take();
    else while (DIGITS.test(peekChar())) yield* take();
  }
  const length = ['hh', 'h', 'll', 'l', 'j', 'z', 't', 'L'].find((l) =>
    [...l].every((c, k) => {
      const b = readFormat(start + BigInt(bytes.length + k));
      return b !== 0 && String.fromCharCode(b) === c;
    }),
  );
  for (const _ of length ?? '') yield* take();
  const lead = peek();
  if (lead === 0)
    return { bytes: Uint8Array.from(bytes), nextOffset: start + BigInt(bytes.length) };
  const size =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 1;
  const end = bytes.length + size;
  yield* take();
  while (bytes.length < end) {
    const b = peek();
    if (b === 0 || (b & 0xc0) !== 0x80) break;
    yield* take();
  }
  return { bytes: Uint8Array.from(bytes), nextOffset: start + BigInt(bytes.length) };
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
