// Exact IEEE 754 binary32/binary64 literal parsing (single round-to-nearest-even) and
// glibc-exact floating-point formatting for `printf` (design/libc.md#printf).

export type FormatSegment =
  | { kind: 'bytes'; bytes: Uint8Array }
  | { kind: 'repeat'; byte: number; count: bigint };

export interface FloatFormatOptions {
  specifier: 'f' | 'F' | 'e' | 'E' | 'g' | 'G' | 'a' | 'A';
  left: boolean;
  plus: boolean;
  space: boolean;
  alt: boolean;
  zero: boolean;
  width?: bigint;
  precision?: bigint;
}

const f32View = new DataView(new ArrayBuffer(4));
const f64View = new DataView(new ArrayBuffer(8));

/** Parses a C11 decimal or hex floating constant (without its type suffix) to float or double. */
export function parseFloatLiteral(text: string, isFloat: boolean): number {
  return parseFloatNumber(text, isFloat);
}

/** Parses a C11 decimal or hex floating-point number string (hex exponent optional) to float/double. */
export function parseFloatNumber(text: string, isFloat: boolean): number {
  if (/^0[xX]/.test(text)) return parseHexFloat(text, isFloat);
  return parseDecimalFloat(text, isFloat);
}

function packIEEE(sig: bigint, exp: number, subnormal: boolean, isFloat: boolean): number {
  const prec = isFloat ? 24 : 53;
  const maxExp = isFloat ? 127 : 1023;
  const bias = isFloat ? 127 : 1023;
  if (exp > maxExp) return Number.POSITIVE_INFINITY;
  if (subnormal && sig === 0n) return 0;
  const biasedExp = subnormal ? 0 : exp + bias;
  const fracMask = (1n << BigInt(prec - 1)) - 1n;
  const frac = sig & fracMask;
  if (isFloat) {
    const bits = ((biasedExp << 23) | Number(frac)) >>> 0;
    f32View.setUint32(0, bits);
    return f32View.getFloat32(0);
  }
  const bits = (BigInt(biasedExp) << 52n) | frac;
  f64View.setBigUint64(0, bits);
  return f64View.getFloat64(0);
}

/** Rounds positive `m * 2^e` to IEEE 754 binary32 or binary64 using half-to-even. */
function roundDyadic(m: bigint, e: number, isFloat: boolean): number {
  const prec = isFloat ? 24 : 53;
  const minExp = isFloat ? -126 : -1022;
  const maxExp = isFloat ? 127 : 1023;
  if (e > maxExp + 1) return Number.POSITIVE_INFINITY;
  if (e + 128 < minExp - prec - 1) return 0;
  const exp0 = e + m.toString(2).length - 1;
  if (exp0 > maxExp + 1) return Number.POSITIVE_INFINITY;
  if (exp0 < minExp - prec - 1) return 0;
  let exp = exp0;
  const subnormal = exp < minExp;
  const lsbExp = (subnormal ? minExp : exp) - (prec - 1);
  const shift = lsbExp - e;
  let sig: bigint;
  if (shift <= 0) {
    sig = m << BigInt(-shift);
  } else {
    sig = m >> BigInt(shift);
    const rem = m & ((1n << BigInt(shift)) - 1n);
    const half = 1n << BigInt(shift - 1);
    if (rem > half || (rem === half && (sig & 1n) === 1n)) {
      sig += 1n;
      if (!subnormal && sig === 1n << BigInt(prec)) {
        sig >>= 1n;
        exp += 1;
      } else if (subnormal && sig === 1n << BigInt(prec - 1)) {
        exp = minExp;
      }
    }
  }
  return packIEEE(sig, exp, exp < minExp, isFloat);
}

/** Rounds positive rational `N / M` to IEEE 754 binary32 or binary64 using half-to-even. */
function roundRational(num: bigint, den: bigint, isFloat: boolean): number {
  const prec = isFloat ? 24 : 53;
  const minExp = isFloat ? -126 : -1022;
  const maxExp = isFloat ? 127 : 1023;
  let exp = num.toString(2).length - den.toString(2).length;
  while (compareScaled(num, den, exp) < 0) exp--;
  while (compareScaled(num, den, exp + 1) >= 0) exp++;
  if (exp > maxExp + 1) return Number.POSITIVE_INFINITY;
  if (exp < minExp - prec - 1) return 0;
  const subnormal = exp < minExp;
  const lsbExp = (subnormal ? minExp : exp) - (prec - 1);
  const shift = -lsbExp;
  const scaledNum = shift >= 0 ? num << BigInt(shift) : num;
  const scaledDen = shift >= 0 ? den : den << BigInt(-shift);
  let sig = scaledNum / scaledDen;
  const rem = scaledNum % scaledDen;
  const twiceRem = rem * 2n;
  if (twiceRem > scaledDen || (twiceRem === scaledDen && (sig & 1n) === 1n)) {
    sig += 1n;
    if (!subnormal && sig === 1n << BigInt(prec)) {
      sig >>= 1n;
      exp += 1;
    } else if (subnormal && sig === 1n << BigInt(prec - 1)) {
      exp = minExp;
    }
  }
  return packIEEE(sig, exp, exp < minExp, isFloat);
}

function compareScaled(num: bigint, den: bigint, exp: number): number {
  const lhs = exp < 0 ? num << BigInt(-exp) : num;
  const rhs = exp > 0 ? den << BigInt(exp) : den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function parseHexFloat(text: string, isFloat: boolean): number {
  const match = /^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?(?:[pP]([+-]?[0-9]+))?$/.exec(text);
  if (match === null) throw new Error(`invalid hex float: ${text}`);
  const intHex = match[1] ?? '';
  const fracHex = match[2] ?? '';
  const expVal = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  const combined = intHex + fracHex;
  const nz = combined.search(/[1-9a-fA-F]/);
  if (nz === -1) return 0;
  const significant = combined.slice(nz);
  const kept = significant.slice(0, 20);
  const dropped = significant.slice(20);
  const sticky = /[1-9a-fA-F]/.test(dropped);
  const exp2 = expVal + 4 * (dropped.length - fracHex.length);
  const mantissa = (BigInt(`0x${kept}`) << 1n) | (sticky ? 1n : 0n);
  return roundDyadic(mantissa, exp2 - 1, isFloat);
}

function parseDecimalFloat(text: string, isFloat: boolean): number {
  const match = /^([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(text);
  if (match === null) throw new Error(`invalid decimal float: ${text}`);
  const intDec = match[1] ?? '';
  const fracDec = match[2] ?? '';
  const expVal = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  const combined = intDec + fracDec;
  const nz = combined.search(/[1-9]/);
  if (nz === -1) return 0;
  const significant = combined.slice(nz);
  const kept = significant.slice(0, 800);
  const dropped = significant.slice(800);
  const sticky = /[1-9]/.test(dropped);
  const exp10 = expVal + dropped.length - fracDec.length;
  const order = exp10 + kept.length;
  if (order > 312) return Number.POSITIVE_INFINITY;
  if (order < -326) return 0;
  const digits = BigInt(kept);
  if (exp10 >= 0) {
    return roundRational(digits * 10n ** BigInt(exp10), 1n, isFloat);
  }
  const num = 2n * digits + (sticky ? 1n : 0n);
  const den = 2n * 10n ** BigInt(-exp10);
  return roundRational(num, den, isFloat);
}

export interface UnpackedDouble {
  readonly negative: boolean;
  readonly kind: 'zero' | 'normal' | 'subnormal' | 'inf' | 'nan';
  readonly mantissa: bigint;
  readonly exp2: number;
}

export function unpackDouble(value: number): UnpackedDouble {
  f64View.setFloat64(0, value);
  const bits = f64View.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const rawFrac = bits & ((1n << 52n) - 1n);
  if (rawExp === 0x7ff) {
    return {
      negative,
      kind: rawFrac === 0n ? 'inf' : 'nan',
      mantissa: rawFrac,
      exp2: 0,
    };
  }
  if (rawExp === 0) {
    if (rawFrac === 0n) return { negative, kind: 'zero', mantissa: 0n, exp2: 0 };
    return { negative, kind: 'subnormal', mantissa: rawFrac, exp2: -1074 };
  }
  return {
    negative,
    kind: 'normal',
    mantissa: (1n << 52n) | rawFrac,
    exp2: rawExp - 1023 - 52,
  };
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
const bytesSeg = (text: string): FormatSegment => ({ kind: 'bytes', bytes: ascii(text) });
const repeatSeg = (ch: string, count: bigint): FormatSegment => ({
  kind: 'repeat',
  byte: ch.charCodeAt(0),
  count,
});

function pushRepeat(segments: FormatSegment[], ch: string, count: bigint): void {
  if (count > 0n) segments.push(repeatSeg(ch, count));
}

function segmentLength(segment: FormatSegment): bigint {
  return segment.kind === 'bytes' ? BigInt(segment.bytes.length) : segment.count;
}

/** Exact decimal representation of a finite double: `{ digits, decExp }` with no trailing zeros. */
function exactDecimal(unpacked: UnpackedDouble): { digits: string; decExp: number } {
  if (unpacked.kind === 'zero') return { digits: '', decExp: 0 };
  let raw: string;
  let decExp: number;
  if (unpacked.exp2 >= 0) {
    raw = (unpacked.mantissa << BigInt(unpacked.exp2)).toString();
    decExp = raw.length - 1;
  } else {
    const k = -unpacked.exp2;
    raw = (unpacked.mantissa * 5n ** BigInt(k)).toString();
    decExp = raw.length - 1 - k;
  }
  return { digits: raw.replace(/0+$/, ''), decExp };
}

/**
 * Rounds `{ digits, decExp }` half-to-even to `keep` significant digits (`keep >= 0`).
 * Returns normalized significant digits (trailing zeros stripped) and updated `decExp`.
 */
function roundDecimal(
  digits: string,
  decExp: number,
  keep: number,
): { digits: string; decExp: number } {
  if (digits === '' || keep < 0) return { digits: '', decExp: 0 };
  if (keep === 0) {
    const roundUp =
      digits[0] !== undefined && (digits[0] > '5' || (digits[0] === '5' && digits.length > 1));
    return roundUp ? { digits: '1', decExp: decExp + 1 } : { digits: '', decExp: 0 };
  }
  if (digits.length <= keep) return { digits, decExp };
  const next = digits[keep] as string;
  const hasRest = digits.length > keep + 1;
  const last = Number(digits[keep - 1]);
  const roundUp = next > '5' || (next === '5' && (hasRest || last % 2 === 1));
  if (!roundUp) return { digits: digits.slice(0, keep).replace(/0+$/, ''), decExp };
  const arr = [...digits.slice(0, keep)];
  let i = arr.length - 1;
  while (i >= 0 && arr[i] === '9') {
    arr[i] = '0';
    i--;
  }
  if (i >= 0) {
    arr[i] = String(Number(arr[i]) + 1);
    return { digits: arr.join('').replace(/0+$/, ''), decExp };
  }
  return { digits: '1', decExp: decExp + 1 };
}

/** Formats `%f` / `%F` body given already-rounded `{ digits, decExp }` and exact precision `p >= 0n`. */
function formatFixedBody(
  digits: string,
  decExp: number,
  precision: bigint,
  alt: boolean,
): FormatSegment[] {
  const out: FormatSegment[] = [];
  if (digits === '' || decExp < 0) {
    out.push(bytesSeg('0'));
  } else {
    const intLen = decExp + 1;
    if (digits.length <= intLen) {
      out.push(bytesSeg(digits));
      pushRepeat(out, '0', BigInt(intLen - digits.length));
    } else {
      out.push(bytesSeg(digits.slice(0, intLen)));
    }
  }
  if (precision === 0n) {
    if (alt) out.push(bytesSeg('.'));
    return out;
  }
  out.push(bytesSeg('.'));
  if (digits === '') {
    pushRepeat(out, '0', precision);
    return out;
  }
  const fracStart = decExp + 1;
  if (fracStart <= 0) {
    const leadZeros = BigInt(-fracStart);
    if (leadZeros >= precision) {
      pushRepeat(out, '0', precision);
      return out;
    }
    pushRepeat(out, '0', leadZeros);
    const avail = precision - leadZeros;
    const take = avail < BigInt(digits.length) ? Number(avail) : digits.length;
    out.push(bytesSeg(digits.slice(0, take)));
    pushRepeat(out, '0', avail - BigInt(take));
    return out;
  }
  const rest = digits.slice(fracStart);
  const take = precision < BigInt(rest.length) ? Number(precision) : rest.length;
  if (take > 0) out.push(bytesSeg(rest.slice(0, take)));
  pushRepeat(out, '0', precision - BigInt(take));
  return out;
}

/** Formats `%e` / `%E` body given already-rounded `{ digits, decExp }` and exact precision `p >= 0n`. */
function formatExponentBody(
  digits: string,
  decExp: number,
  precision: bigint,
  alt: boolean,
  upper: boolean,
): FormatSegment[] {
  const out: FormatSegment[] = [];
  const lead = digits[0] ?? '0';
  const rest = digits.slice(1);
  out.push(bytesSeg(lead));
  if (precision > 0n || alt) {
    out.push(bytesSeg('.'));
    const take = precision < BigInt(rest.length) ? Number(precision) : rest.length;
    if (take > 0) out.push(bytesSeg(rest.slice(0, take)));
    pushRepeat(out, '0', precision - BigInt(take));
  }
  const exp = digits === '' ? 0 : decExp;
  const sign = exp >= 0 ? '+' : '-';
  const absExp = String(Math.abs(exp)).padStart(2, '0');
  out.push(bytesSeg(`${upper ? 'E' : 'e'}${sign}${absExp}`));
  return out;
}

function formatHexBody(
  unpacked: UnpackedDouble,
  precision: bigint | undefined,
  alt: boolean,
  upper: boolean,
): FormatSegment[] {
  const out: FormatSegment[] = [];
  const hexDigit = (n: number) => n.toString(16)[upper ? 'toUpperCase' : 'toLowerCase']();
  if (unpacked.kind === 'zero') {
    out.push(bytesSeg('0'));
    if ((precision !== undefined && precision > 0n) || alt) {
      out.push(bytesSeg('.'));
      if (precision !== undefined) pushRepeat(out, '0', precision);
    }
    out.push(bytesSeg(`${upper ? 'P' : 'p'}+0`));
    return out;
  }
  const normal = unpacked.kind === 'normal';
  const exp = normal ? unpacked.exp2 + 52 : -1022;
  const fracBits = normal ? unpacked.mantissa & ((1n << 52n) - 1n) : unpacked.mantissa;
  const nibbles = fracBits.toString(16).padStart(13, '0');
  const rawHex = `${normal ? '1' : '0'}${nibbles}`;
  let lead: string;
  let frac: string;
  let trailingZeros = 0n;
  if (precision === undefined) {
    lead = rawHex[0] as string;
    frac = rawHex.slice(1).replace(/0+$/, '');
    if (upper) frac = frac.toUpperCase();
  } else if (precision < 13n) {
    const p = Number(precision);
    const keep = 1 + p;
    const digits = [...rawHex.slice(0, keep)].map((c) => Number.parseInt(c, 16));
    const next = Number.parseInt(rawHex[keep] as string, 16);
    const hasRest = /[1-9a-f]/.test(rawHex.slice(keep + 1));
    const last = digits[digits.length - 1] as number;
    const roundUp = next > 8 || (next === 8 && (hasRest || last % 2 === 1));
    if (roundUp) {
      let i = digits.length - 1;
      while (i > 0 && digits[i] === 15) {
        digits[i] = 0;
        i--;
      }
      digits[i] = (digits[i] as number) + 1;
    }
    lead = hexDigit(digits[0] as number);
    frac = digits.slice(1).map(hexDigit).join('');
  } else {
    lead = rawHex[0] as string;
    frac = upper ? nibbles.toUpperCase() : nibbles;
    trailingZeros = precision - 13n;
  }
  out.push(bytesSeg(lead));
  if (frac.length > 0 || trailingZeros > 0n || alt) {
    out.push(bytesSeg('.'));
    if (frac.length > 0) out.push(bytesSeg(frac));
    pushRepeat(out, '0', trailingZeros);
  }
  const pChar = upper ? 'P' : 'p';
  const expSign = exp >= 0 ? '+' : '-';
  out.push(bytesSeg(`${pChar}${expSign}${Math.abs(exp)}`));
  return out;
}

/**
 * Formats a `double` into streaming byte segments matching glibc `printf`.
 * Huge widths or precisions never materialize large strings.
 */
export function formatFloat(value: number, options: FloatFormatOptions): FormatSegment[] {
  const unpacked = unpackDouble(value);
  const spec = options.specifier;
  const upper = spec === 'F' || spec === 'E' || spec === 'G' || spec === 'A';
  const signChar = unpacked.negative ? '-' : options.plus ? '+' : options.space ? ' ' : '';

  let prefix = '';
  let body: FormatSegment[];
  const finite = unpacked.kind !== 'inf' && unpacked.kind !== 'nan';

  if (!finite) {
    const word = unpacked.kind === 'inf' ? (upper ? 'INF' : 'inf') : upper ? 'NAN' : 'nan';
    body = [bytesSeg(word)];
  } else if (spec === 'a' || spec === 'A') {
    prefix = upper ? '0X' : '0x';
    body = formatHexBody(unpacked, options.precision, options.alt, upper);
  } else {
    const precision = options.precision ?? 6n;
    const exact = exactDecimal(unpacked);
    if (spec === 'f' || spec === 'F') {
      if (exact.digits === '') {
        body = formatFixedBody('', 0, precision, options.alt);
      } else {
        const keepBig = BigInt(exact.decExp + 1) + precision;
        if (keepBig < 0n) {
          body = formatFixedBody('', 0, precision, options.alt);
        } else {
          const keep = keepBig > 2000n ? 2000 : Number(keepBig);
          const rounded = roundDecimal(exact.digits, exact.decExp, keep);
          body = formatFixedBody(rounded.digits, rounded.decExp, precision, options.alt);
        }
      }
    } else if (spec === 'e' || spec === 'E') {
      if (exact.digits === '') {
        body = formatExponentBody('', 0, precision, options.alt, upper);
      } else {
        const keep = precision >= 2000n ? 2000 : 1 + Number(precision);
        const rounded = roundDecimal(exact.digits, exact.decExp, keep);
        body = formatExponentBody(rounded.digits, rounded.decExp, precision, options.alt, upper);
      }
    } else {
      const pBig = precision === 0n ? 1n : precision;
      const keep = pBig >= 2000n ? 2000 : Number(pBig);
      const rounded =
        exact.digits === ''
          ? { digits: '', decExp: 0 }
          : roundDecimal(exact.digits, exact.decExp, keep);
      const x = rounded.digits === '' ? 0 : rounded.decExp;
      const xBig = BigInt(x);
      if (pBig > xBig && x >= -4) {
        const fPrec = pBig - 1n - xBig;
        if (options.alt) {
          body = formatFixedBody(rounded.digits, rounded.decExp, fPrec, true);
        } else {
          const usedFrac =
            rounded.digits === '' ? 0n : BigInt(Math.max(0, rounded.digits.length - (x + 1)));
          const trimmedPrec = usedFrac < fPrec ? usedFrac : fPrec;
          body = formatFixedBody(rounded.digits, rounded.decExp, trimmedPrec, false);
        }
      } else {
        const ePrec = pBig - 1n;
        if (options.alt) {
          body = formatExponentBody(rounded.digits, rounded.decExp, ePrec, true, upper);
        } else {
          const usedFrac =
            rounded.digits === '' ? 0n : BigInt(Math.max(0, rounded.digits.length - 1));
          const trimmedPrec = usedFrac < ePrec ? usedFrac : ePrec;
          body = formatExponentBody(rounded.digits, rounded.decExp, trimmedPrec, false, upper);
        }
      }
    }
  }

  let bodyLen = 0n;
  for (const seg of body) bodyLen += segmentLength(seg);
  const headLen = BigInt(signChar.length + prefix.length);
  const totalLen = headLen + bodyLen;
  const width = options.width ?? 0n;
  const pad = width > totalLen ? width - totalLen : 0n;

  const result: FormatSegment[] = [];
  if (pad > 0n && !options.left && (!options.zero || !finite)) {
    result.push(repeatSeg(' ', pad));
  }
  if (signChar.length > 0) result.push(bytesSeg(signChar));
  if (prefix.length > 0) result.push(bytesSeg(prefix));
  if (pad > 0n && !options.left && options.zero && finite) {
    result.push(repeatSeg('0', pad));
  }
  result.push(...body);
  if (pad > 0n && options.left) {
    result.push(repeatSeg(' ', pad));
  }
  return result;
}
