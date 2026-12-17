import { describe, expect, it } from 'vitest';
import { DiagnosticError, type Range } from '../../src/diagnostic';
import {
  BOOL_TYPE,
  bigintToFloat,
  CHAR_TYPE,
  convertValue,
  DOUBLE_TYPE,
  defaultPromote,
  FLOAT_TYPE,
  formatType,
  INT_TYPE,
  integerPromote,
  LONG_LONG_TYPE,
  LONG_TYPE,
  sameType,
  sizeOf,
  UNSIGNED_INT_TYPE,
  UNSIGNED_LONG_LONG_TYPE,
  UNSIGNED_LONG_TYPE,
  unqualify,
  usualArithmetic,
  VOID_TYPE,
} from '../../src/types';

const RANGE: Range = {
  file: 'main.c',
  start: { line: 1, column: 1 },
  end: { line: 1, column: 2 },
};

describe('types', () => {
  it('computes LP64 sizes and promotions', () => {
    expect(sizeOf(BOOL_TYPE)).toBe(1);
    expect(sizeOf(CHAR_TYPE)).toBe(1);
    expect(sizeOf({ base: 'short' })).toBe(2);
    expect(sizeOf(INT_TYPE)).toBe(4);
    expect(sizeOf(LONG_TYPE)).toBe(8);
    expect(sizeOf(LONG_LONG_TYPE)).toBe(8);
    expect(sizeOf(FLOAT_TYPE)).toBe(4);
    expect(sizeOf(DOUBLE_TYPE)).toBe(8);

    expect(integerPromote({ base: 'unsigned short' }).base).toBe('int');
    expect(integerPromote({ base: 'int', alias: 'int32_t' }).alias).toBe('int32_t');
    expect(defaultPromote(FLOAT_TYPE).base).toBe('double');
    expect(defaultPromote(CHAR_TYPE).base).toBe('int');
  });

  it('implements C11 LP64 usual arithmetic conversions', () => {
    expect(usualArithmetic(UNSIGNED_INT_TYPE, LONG_TYPE).base).toBe('long');
    expect(usualArithmetic(UNSIGNED_LONG_TYPE, LONG_LONG_TYPE).base).toBe('unsigned long long');
    expect(usualArithmetic(UNSIGNED_INT_TYPE, INT_TYPE).base).toBe('unsigned int');
    expect(usualArithmetic(FLOAT_TYPE, LONG_LONG_TYPE).base).toBe('float');
    expect(usualArithmetic(FLOAT_TYPE, DOUBLE_TYPE).base).toBe('double');
    expect(usualArithmetic(CHAR_TYPE, { base: 'unsigned short' }).base).toBe('int');
  });

  it('distinguishes distinct base types and formats aliases', () => {
    expect(sameType(CHAR_TYPE, { base: 'signed char' })).toBe(false);
    expect(sameType(LONG_TYPE, LONG_LONG_TYPE)).toBe(false);
    expect(sameType(INT_TYPE, { base: 'int', alias: 'int32_t' })).toBe(true);
    expect(sameType(INT_TYPE, { base: 'int', const: true }, true)).toBe(false);
    expect(sameType(INT_TYPE, { base: 'int', const: true }, false)).toBe(true);
    expect(formatType({ base: 'unsigned long', alias: 'size_t', const: true })).toBe(
      'const size_t',
    );
    expect(formatType(unqualify({ base: 'int', alias: 'int32_t', const: true }))).toBe('int32_t');
  });

  it('converts bigint to float without double rounding', () => {
    // 2^54 + 2^30 + 1 lies strictly above the midpoint between 2^54 and 2^54 + 2^31.
    const aboveMidpoint = (1n << 54n) + (1n << 30n) + 1n;
    expect(bigintToFloat(aboveMidpoint)).toBe(2 ** 54 + 2 ** 31);
    // Exact tie rounds to even (2^54).
    const tie = (1n << 54n) + (1n << 30n);
    expect(bigintToFloat(tie)).toBe(2 ** 54);
    expect(bigintToFloat(-(2n ** 63n))).toBe(-(2 ** 63));
  });

  it('converts scalars and detects out-of-range float conversions', () => {
    expect(convertValue(undefined as never, INT_TYPE, VOID_TYPE, RANGE)).toBeUndefined();
    expect(convertValue(Number.NaN, DOUBLE_TYPE, BOOL_TYPE, RANGE)).toBe(1n);
    expect(convertValue(-0.0, DOUBLE_TYPE, BOOL_TYPE, RANGE)).toBe(0n);
    expect(convertValue(255n, INT_TYPE, CHAR_TYPE, RANGE)).toBe(-1n);
    expect(convertValue(-1n, INT_TYPE, UNSIGNED_INT_TYPE, RANGE)).toBe(0xffffffffn);
    expect(convertValue(-0.9, DOUBLE_TYPE, UNSIGNED_INT_TYPE, RANGE)).toBe(0n);
    expect(convertValue(2 ** 63 - 1024, DOUBLE_TYPE, LONG_TYPE, RANGE)).toBe(2n ** 63n - 1024n);
    expect(convertValue(-(2 ** 63), DOUBLE_TYPE, LONG_TYPE, RANGE)).toBe(-(2n ** 63n));
    expect(convertValue(2 ** 64 - 2048, DOUBLE_TYPE, UNSIGNED_LONG_LONG_TYPE, RANGE)).toBe(
      2n ** 64n - 2048n,
    );

    for (const [val, target] of [
      [Number.NaN, INT_TYPE],
      [Number.POSITIVE_INFINITY, UNSIGNED_LONG_TYPE],
      [-1.0, UNSIGNED_INT_TYPE],
      [2 ** 31, INT_TYPE],
      [2 ** 63, LONG_TYPE],
      [2 ** 64, UNSIGNED_LONG_TYPE],
      [128.0, CHAR_TYPE],
    ] as const) {
      expect(() => convertValue(val, DOUBLE_TYPE, target, RANGE)).toThrow(DiagnosticError);
    }
  });
});
