import { describe, expect, it } from 'vitest';
import { type FormatSegment, formatFloat, parseFloatLiteral } from '../../src/float';

function render(segments: FormatSegment[]): string {
  return segments
    .map((seg) =>
      seg.kind === 'bytes'
        ? String.fromCharCode(...seg.bytes)
        : String.fromCharCode(seg.byte).repeat(Number(seg.count)),
    )
    .join('');
}

describe('float parsing and formatting', () => {
  it('parses decimal and hex floats with single IEEE 754 rounding', () => {
    expect(parseFloatLiteral('0.5', false)).toBe(0.5);
    expect(parseFloatLiteral('0x1.8p+1', false)).toBe(3);
    expect(parseFloatLiteral('0x1p-1074', false)).toBe(5e-324);
    expect(parseFloatLiteral('1e500', false)).toBe(Number.POSITIVE_INFINITY);
    expect(parseFloatLiteral('1e-500', false)).toBe(0);
    // Double-rounding edge case in float: 1 + 2^-24 + 2^-55 rounds down to 1+2^-24 in double,
    // then down to 1 in Math.fround, whereas single rounding to binary32 must round up to 1+2^-23.
    expect(parseFloatLiteral('1.000000059604644803146242646635', true)).toBe(
      Math.fround(1 + 2 ** -23),
    );
    expect(parseFloatLiteral('1.000000059604644775390625', false)).not.toBe(1);
    expect(parseFloatLiteral('0x1.000001p0', true)).toBe(1);
    expect(parseFloatLiteral('0x1.0000010000001p0', true)).toBe(Math.fround(1 + 2 ** -23));
    expect(parseFloatLiteral('0x1.000003p0', true)).toBe(Math.fround(1 + 2 ** -22));
    // Leading zeros before decimal point or exponent.
    expect(parseFloatLiteral(`0.${'0'.repeat(1000)}1e1001`, false)).toBe(1);
  });

  it('formats floats identically to glibc without double-up rounding', () => {
    expect(
      render(
        formatFloat(0.25, {
          specifier: 'f',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 1n,
        }),
      ),
    ).toBe('0.2');
    expect(
      render(
        formatFloat(0.75, {
          specifier: 'f',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 1n,
        }),
      ),
    ).toBe('0.8');
    expect(
      render(
        formatFloat(-0.0, {
          specifier: 'g',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
        }),
      ),
    ).toBe('-0');
    expect(
      render(
        formatFloat(99.9, {
          specifier: 'g',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 2n,
        }),
      ),
    ).toBe('1e+02');
    expect(
      render(
        formatFloat(99.4, {
          specifier: 'g',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 2n,
        }),
      ),
    ).toBe('99');
    expect(
      render(
        formatFloat(1.999, {
          specifier: 'a',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 0n,
        }),
      ),
    ).toBe('0x2p+0');
    expect(
      render(
        formatFloat(1.999, {
          specifier: 'a',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
          precision: 1n,
        }),
      ),
    ).toBe('0x2.0p+0');
    expect(
      render(
        formatFloat(1.75, {
          specifier: 'A',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
        }),
      ),
    ).toBe('0X1.CP+0');
    expect(
      render(
        formatFloat(2 ** -1025, {
          specifier: 'a',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: false,
        }),
      ),
    ).toBe('0x0.2p-1022');
    expect(
      render(
        formatFloat(Number.NaN, {
          specifier: 'f',
          left: false,
          plus: false,
          space: false,
          alt: false,
          zero: true,
          width: 6n,
        }),
      ),
    ).toBe('   nan');
    expect(
      render(
        formatFloat(Number.POSITIVE_INFINITY, {
          specifier: 'F',
          left: false,
          plus: true,
          space: false,
          alt: false,
          zero: true,
          width: 6n,
        }),
      ),
    ).toBe('  +INF');
  });

  it('streams huge widths and precisions without large allocations', () => {
    const segs = formatFloat(1.5, {
      specifier: 'f',
      left: false,
      plus: false,
      space: false,
      alt: false,
      zero: false,
      width: 1_000_000_000n,
      precision: 500_000_000n,
    });
    const total = segs.reduce(
      (sum, s) => sum + (s.kind === 'bytes' ? BigInt(s.bytes.length) : s.count),
      0n,
    );
    expect(total).toBe(1_000_000_000n);
  });
});
