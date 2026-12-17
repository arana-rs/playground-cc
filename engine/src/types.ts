// C17 LP64 scalar types, promotions, usual arithmetic conversions, and runtime value conversions
// (design/language.md#types, design/libc.md#headers-and-functions).
import { DiagnosticError, type Range } from './diagnostic';

export type BaseType =
  | 'void'
  | '_Bool'
  | 'char'
  | 'signed char'
  | 'unsigned char'
  | 'short'
  | 'unsigned short'
  | 'int'
  | 'unsigned int'
  | 'long'
  | 'unsigned long'
  | 'long long'
  | 'unsigned long long'
  | 'float'
  | 'double';

export type IntegerBaseType = Exclude<BaseType, 'void' | 'float' | 'double'>;

export interface Type {
  readonly base: BaseType;
  readonly const?: boolean;
  /** Standard-header typedef name preserved for diagnostics (design/errors.md#format). */
  readonly alias?: string;
}

export type ScalarValue = bigint | number;

export const VOID_TYPE: Type = { base: 'void' };
export const BOOL_TYPE: Type = { base: '_Bool' };
export const CHAR_TYPE: Type = { base: 'char' };
export const INT_TYPE: Type = { base: 'int' };
export const UNSIGNED_INT_TYPE: Type = { base: 'unsigned int' };
export const LONG_TYPE: Type = { base: 'long' };
export const UNSIGNED_LONG_TYPE: Type = { base: 'unsigned long' };
export const LONG_LONG_TYPE: Type = { base: 'long long' };
export const UNSIGNED_LONG_LONG_TYPE: Type = { base: 'unsigned long long' };
export const FLOAT_TYPE: Type = { base: 'float' };
export const DOUBLE_TYPE: Type = { base: 'double' };

interface IntegerInfo {
  readonly size: number;
  readonly bits: number;
  readonly signed: boolean;
  readonly rank: number;
  readonly unsigned: IntegerBaseType;
  readonly min: bigint;
  readonly max: bigint;
}

const INTEGER_INFO: Readonly<Record<IntegerBaseType, IntegerInfo>> = {
  _Bool: {
    size: 1,
    bits: 1,
    signed: false,
    rank: 0,
    unsigned: '_Bool',
    min: 0n,
    max: 1n,
  },
  char: {
    size: 1,
    bits: 8,
    signed: true,
    rank: 1,
    unsigned: 'unsigned char',
    min: -128n,
    max: 127n,
  },
  'signed char': {
    size: 1,
    bits: 8,
    signed: true,
    rank: 1,
    unsigned: 'unsigned char',
    min: -128n,
    max: 127n,
  },
  'unsigned char': {
    size: 1,
    bits: 8,
    signed: false,
    rank: 1,
    unsigned: 'unsigned char',
    min: 0n,
    max: 255n,
  },
  short: {
    size: 2,
    bits: 16,
    signed: true,
    rank: 2,
    unsigned: 'unsigned short',
    min: -32768n,
    max: 32767n,
  },
  'unsigned short': {
    size: 2,
    bits: 16,
    signed: false,
    rank: 2,
    unsigned: 'unsigned short',
    min: 0n,
    max: 65535n,
  },
  int: {
    size: 4,
    bits: 32,
    signed: true,
    rank: 3,
    unsigned: 'unsigned int',
    min: -(2n ** 31n),
    max: 2n ** 31n - 1n,
  },
  'unsigned int': {
    size: 4,
    bits: 32,
    signed: false,
    rank: 3,
    unsigned: 'unsigned int',
    min: 0n,
    max: 2n ** 32n - 1n,
  },
  long: {
    size: 8,
    bits: 64,
    signed: true,
    rank: 4,
    unsigned: 'unsigned long',
    min: -(2n ** 63n),
    max: 2n ** 63n - 1n,
  },
  'unsigned long': {
    size: 8,
    bits: 64,
    signed: false,
    rank: 4,
    unsigned: 'unsigned long',
    min: 0n,
    max: 2n ** 64n - 1n,
  },
  'long long': {
    size: 8,
    bits: 64,
    signed: true,
    rank: 5,
    unsigned: 'unsigned long long',
    min: -(2n ** 63n),
    max: 2n ** 63n - 1n,
  },
  'unsigned long long': {
    size: 8,
    bits: 64,
    signed: false,
    rank: 5,
    unsigned: 'unsigned long long',
    min: 0n,
    max: 2n ** 64n - 1n,
  },
};

/** Standard typedefs provided by each header in 0.2 (x86-64 Linux LP64). */
export const HEADER_TYPES: ReadonlyMap<string, Readonly<Record<string, BaseType>>> = new Map<
  string,
  Readonly<Record<string, BaseType>>
>([
  ['stddef.h', { size_t: 'unsigned long', ptrdiff_t: 'long', wchar_t: 'int' }],
  [
    'stdint.h',
    {
      int8_t: 'signed char',
      int16_t: 'short',
      int32_t: 'int',
      int64_t: 'long',
      uint8_t: 'unsigned char',
      uint16_t: 'unsigned short',
      uint32_t: 'unsigned int',
      uint64_t: 'unsigned long',
      int_least8_t: 'signed char',
      int_least16_t: 'short',
      int_least32_t: 'int',
      int_least64_t: 'long',
      uint_least8_t: 'unsigned char',
      uint_least16_t: 'unsigned short',
      uint_least32_t: 'unsigned int',
      uint_least64_t: 'unsigned long',
      int_fast8_t: 'signed char',
      int_fast16_t: 'long',
      int_fast32_t: 'long',
      int_fast64_t: 'long',
      uint_fast8_t: 'unsigned char',
      uint_fast16_t: 'unsigned long',
      uint_fast32_t: 'unsigned long',
      uint_fast64_t: 'unsigned long',
      intptr_t: 'long',
      uintptr_t: 'unsigned long',
      intmax_t: 'long',
      uintmax_t: 'unsigned long',
    },
  ],
]);

export function isVoid(type: Type): boolean {
  return type.base === 'void';
}

export function isFloating(type: Type): boolean {
  return type.base === 'float' || type.base === 'double';
}

export function isInteger(type: Type): boolean {
  return !isVoid(type) && !isFloating(type);
}

export function isArithmetic(type: Type): boolean {
  return !isVoid(type);
}

export function isSigned(base: BaseType): boolean {
  if (base === 'float' || base === 'double') return true;
  if (base === 'void') return false;
  return INTEGER_INFO[base].signed;
}

export function sizeOf(type: Type): number {
  if (type.base === 'void') return 0;
  if (type.base === 'float') return 4;
  if (type.base === 'double') return 8;
  return INTEGER_INFO[type.base].size;
}

export function alignOf(type: Type): number {
  // System V x86-64 ABI: every scalar is aligned to its size.
  return sizeOf(type);
}

export function bitsOf(base: IntegerBaseType): number {
  return INTEGER_INFO[base].bits;
}

export function rankOf(base: IntegerBaseType): number {
  return INTEGER_INFO[base].rank;
}

export function minOf(base: IntegerBaseType): bigint {
  return INTEGER_INFO[base].min;
}

export function maxOf(base: IntegerBaseType): bigint {
  return INTEGER_INFO[base].max;
}

export function unqualify(type: Type): Type {
  if (!type.const) return type;
  return type.alias !== undefined ? { base: type.base, alias: type.alias } : { base: type.base };
}

export function sameType(a: Type, b: Type, checkConst = true): boolean {
  return a.base === b.base && (!checkConst || Boolean(a.const) === Boolean(b.const));
}

export function formatType(type: Type): string {
  const name = type.alias ?? type.base;
  return type.const ? `const ${name}` : name;
}

/** C17 6.3.1.1p2 integer promotions. */
export function integerPromote(type: Type): Type {
  if (!isInteger(type)) return unqualify(type);
  const base = type.base as IntegerBaseType;
  if (INTEGER_INFO[base].rank < INTEGER_INFO.int.rank) return INT_TYPE;
  return unqualify(type);
}

/** C17 6.3.1.8 usual arithmetic conversions on LP64. */
export function usualArithmetic(a: Type, b: Type): Type {
  if (a.base === 'double' || b.base === 'double') return DOUBLE_TYPE;
  if (a.base === 'float' || b.base === 'float') return FLOAT_TYPE;
  const left = integerPromote(a);
  const right = integerPromote(b);
  if (left.base === right.base) return { base: left.base };
  const lInfo = INTEGER_INFO[left.base as IntegerBaseType];
  const rInfo = INTEGER_INFO[right.base as IntegerBaseType];
  if (lInfo.signed === rInfo.signed) {
    return { base: lInfo.rank >= rInfo.rank ? left.base : right.base };
  }
  const [signedBase, sInfo, unsignedBase, uInfo] = lInfo.signed
    ? [left.base, lInfo, right.base, rInfo]
    : [right.base, rInfo, left.base, lInfo];
  if (uInfo.rank >= sInfo.rank) return { base: unsignedBase };
  if (sInfo.bits > uInfo.bits) return { base: signedBase };
  return { base: sInfo.unsigned };
}

/** C17 6.5.2.2p6 default argument promotions for variadic calls. */
export function defaultPromote(type: Type): Type {
  if (type.base === 'float') return DOUBLE_TYPE;
  return integerPromote(type);
}

export function zeroValue(type: Type): ScalarValue {
  return isFloating(type) ? 0 : 0n;
}

const floatView = new DataView(new ArrayBuffer(4));

/**
 * Converts a `bigint` directly to IEEE 754 binary32 with a single round-to-nearest-even step
 * (avoiding double rounding through binary64).
 */
export function bigintToFloat(value: bigint): number {
  if (value === 0n) return 0;
  const sign = value < 0n ? 1 : 0;
  const mag = value < 0n ? -value : value;
  let exp = mag.toString(2).length - 1;
  if (exp <= 23) return Number(value);
  const shift = exp - 23;
  let sig = mag >> BigInt(shift);
  const rem = mag & ((1n << BigInt(shift)) - 1n);
  const half = 1n << BigInt(shift - 1);
  if (rem > half || (rem === half && (sig & 1n) === 1n)) {
    sig += 1n;
    if (sig === 1n << 24n) {
      sig >>= 1n;
      exp += 1;
    }
  }
  if (exp >= 128) return sign ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  const bits = ((sign << 31) | ((exp + 127) << 23) | (Number(sig) & 0x7fffff)) >>> 0;
  floatView.setUint32(0, bits);
  return floatView.getFloat32(0);
}

const TWO_POW_63 = 2 ** 63;
const TWO_POW_64 = 2 ** 64;

/** Converts a runtime scalar value from `from` to `to`, checking UB for float->int overflow. */
export function convertValue(
  value: ScalarValue,
  _from: Type,
  to: Type,
  range: Range,
): ScalarValue | undefined {
  if (to.base === 'void') return undefined;
  if (to.base === '_Bool') {
    return (typeof value === 'bigint' ? value !== 0n : value !== 0) ? 1n : 0n;
  }
  if (to.base === 'double') return typeof value === 'bigint' ? Number(value) : value;
  if (to.base === 'float') {
    return typeof value === 'bigint' ? bigintToFloat(value) : Math.fround(value);
  }
  const target = to.base as IntegerBaseType;
  const info = INTEGER_INFO[target];
  if (typeof value === 'bigint') {
    return info.signed ? BigInt.asIntN(info.bits, value) : BigInt.asUintN(info.bits, value);
  }
  if (!Number.isFinite(value)) {
    throw new DiagnosticError({
      code: 'ub.float_conversion',
      args: { type: formatType(unqualify(to)) },
      range,
    });
  }
  const truncated = Math.trunc(value);
  const inRange =
    info.bits === 64
      ? info.signed
        ? truncated >= -TWO_POW_63 && truncated < TWO_POW_63
        : truncated >= 0 && truncated < TWO_POW_64
      : truncated >= Number(info.min) && truncated <= Number(info.max);
  if (!inRange) {
    throw new DiagnosticError({
      code: 'ub.float_conversion',
      args: { type: formatType(unqualify(to)) },
      range,
    });
  }
  return BigInt(truncated);
}
