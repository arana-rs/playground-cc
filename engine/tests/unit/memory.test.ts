import { describe, expect, it } from 'vitest';
import { DiagnosticError, type Range } from '../../src/diagnostic';
import {
  type Block,
  isPointerValue,
  isProvenanceByteValue,
  isUnwrittenValue,
  Memory,
  NULL_POINTER,
} from '../../src/memory';
import { CHAR_PTR_TYPE, DOUBLE_TYPE, INT_TYPE, UNSIGNED_CHAR_TYPE } from '../../src/types';

const RANGE: Range = {
  file: 'main.c',
  start: { line: 1, column: 1 },
  end: { line: 1, column: 2 },
};

function errorCode(fn: () => void): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof DiagnosticError) return error.diagnostic.code;
    throw error;
  }
  return undefined;
}

describe('Memory', () => {
  it('allocates deterministic addresses and lazy static/stack blocks', () => {
    const mem = new Memory();
    const g1 = mem.allocStatic(4, 4, false, 'g1');
    const g2 = mem.allocStatic(8, 8, true, 'g2');
    const s = mem.allocString(new Uint8Array([0x68, 0x69]));
    expect(g1.address).toBe(0x400000n);
    expect(g2.address).toBeGreaterThan(g1.address + 4n);
    expect(s.address).toBeGreaterThan(g2.address + 8n);
    expect(mem.readScalar(mem.pointerTo(g1), INT_TYPE, RANGE)).toBe(0n);

    // Large lazy block allocates no pages upfront.
    const big = mem.allocStatic(16 * 1024 * 1024, 1, false, 'big');
    expect(mem.readByte(mem.pointerTo(big, 1_000_000n), RANGE)).toBe(0);

    const frame = mem.allocFrame([
      { size: 4, align: 4, readOnly: false, name: 'a' },
      { size: 8, align: 8, readOnly: false, name: 'b' },
    ]);
    const [a, b] = frame.blocks as [Block, Block];
    expect(b.address).toBeGreaterThan(a.address);
    const child = mem.allocFrame([{ size: 4, align: 4, readOnly: false, name: 'c' }]);
    const [cBlock] = child.blocks as [Block];
    expect(cBlock.address).toBeLessThan(a.address);
  });

  it('reads and writes scalars little-endian and preserves unsigned char unwritten copies', () => {
    const mem = new Memory();
    const frame = mem.allocFrame([
      { size: 4, align: 4, readOnly: false, name: 'x' },
      { size: 1, align: 1, readOnly: false, name: 'u' },
      { size: 8, align: 8, readOnly: false, name: 'd' },
    ]);
    const [x, u, d] = frame.blocks as [Block, Block, Block];

    expect(errorCode(() => mem.readScalar(mem.pointerTo(x), INT_TYPE, RANGE))).toBe(
      'ub.uninitialized_read',
    );
    const rawUninit = mem.readScalar(mem.pointerTo(x), UNSIGNED_CHAR_TYPE, RANGE);
    expect(isUnwrittenValue(rawUninit)).toBe(true);
    mem.writeScalar(mem.pointerTo(u), UNSIGNED_CHAR_TYPE, rawUninit, RANGE);
    expect(isUnwrittenValue(mem.readScalar(mem.pointerTo(u), UNSIGNED_CHAR_TYPE, RANGE))).toBe(
      true,
    );

    mem.writeScalar(mem.pointerTo(x), INT_TYPE, -2n, RANGE);
    expect(mem.readScalar(mem.pointerTo(x), INT_TYPE, RANGE)).toBe(-2n);
    expect(mem.readByte(mem.pointerTo(x, 0n), RANGE)).toBe(0xfe);
    expect(mem.readByte(mem.pointerTo(x, 3n), RANGE)).toBe(0xff);

    mem.writeScalar(mem.pointerTo(d), DOUBLE_TYPE, 3.5, RANGE);
    expect(mem.readScalar(mem.pointerTo(d), DOUBLE_TYPE, RANGE)).toBe(3.5);
  });

  it('tracks pointer provenance byte-by-byte and detects memory UBs', () => {
    const mem = new Memory();
    const g = mem.allocStatic(4, 4, false, 'g');
    const c = mem.allocStatic(4, 4, true, 'c');
    const s = mem.allocString(new Uint8Array([0x61]));
    const frame = mem.allocFrame([
      { size: 8, align: 8, readOnly: false, name: 'p1' },
      { size: 8, align: 8, readOnly: false, name: 'p2' },
    ]);
    const [p1, p2] = frame.blocks as [Block, Block];
    const ptr = mem.pointerTo(g);

    mem.writeScalar(mem.pointerTo(p1), CHAR_PTR_TYPE, ptr, RANGE);
    const loaded = mem.readScalar(mem.pointerTo(p1), CHAR_PTR_TYPE, RANGE);
    expect(isPointerValue(loaded) && loaded.block === g && loaded.offset === 0n).toBe(true);

    // Copying byte by byte via unsigned char preserves provenance.
    for (let i = 0n; i < 8n; i++) {
      const b = mem.readScalar(mem.pointerTo(p1, i), UNSIGNED_CHAR_TYPE, RANGE);
      expect(isProvenanceByteValue(b)).toBe(true);
      mem.writeScalar(mem.pointerTo(p2, i), UNSIGNED_CHAR_TYPE, b, RANGE);
    }
    const copied = mem.readScalar(mem.pointerTo(p2), CHAR_PTR_TYPE, RANGE);
    expect(isPointerValue(copied) && copied.block === g && !copied.invalid).toBe(true);

    // Corrupting one byte produces an invalid pointer whose use stops with ub.invalid_pointer.
    mem.writeByte(mem.pointerTo(p2, 0n), 0x00, RANGE);
    const corrupted = mem.readScalar(mem.pointerTo(p2), CHAR_PTR_TYPE, RANGE);
    expect(isPointerValue(copied)).toBe(true);
    expect(errorCode(() => mem.checkUse(corrupted as typeof ptr, RANGE))).toBe(
      'ub.invalid_pointer',
    );

    // Out-of-bounds, one-past-end, null arithmetic, const/string writes, dangling pointer.
    const onePast = mem.pointerAdd(ptr, 4n, RANGE);
    expect(onePast.offset).toBe(4n);
    expect(errorCode(() => mem.readByte(onePast, RANGE))).toBe('ub.out_of_bounds');
    expect(errorCode(() => mem.pointerAdd(ptr, 5n, RANGE))).toBe('ub.out_of_bounds');
    expect(mem.pointerAdd(NULL_POINTER, 0n, RANGE)).toEqual(NULL_POINTER);
    expect(errorCode(() => mem.pointerAdd(NULL_POINTER, 1n, RANGE))).toBe('ub.null_dereference');
    expect(errorCode(() => mem.writeByte(mem.pointerTo(c), 1, RANGE))).toBe('ub.const_write');
    expect(errorCode(() => mem.writeByte(mem.pointerTo(s), 1, RANGE))).toBe(
      'ub.string_literal_write',
    );

    const p1Ptr = mem.pointerTo(p1);
    p1.kill();
    expect(errorCode(() => mem.checkUse(p1Ptr, RANGE))).toBe('ub.dangling_pointer');

    // initScalar, initBytes, and recreateLocalBlock work across const blocks and loop re-entry.
    mem.initScalar(c, 0, INT_TYPE, 99n);
    expect(mem.readScalar(mem.pointerTo(c), INT_TYPE, RANGE)).toBe(99n);
    const buf = mem.allocStatic(4, 1, true, 'ro');
    mem.initBytes(buf, Uint8Array.from([0x61, 0x62, 0x00]));
    expect(mem.readByte(mem.pointerTo(buf, 1n), RANGE)).toBe(0x62);
    const fresh = mem.recreateLocalBlock(p1);
    expect(fresh.id).not.toBe(p1.id);
    expect(fresh.address).toBe(p1.address);
    expect(fresh.alive).toBe(true);
  });
});
