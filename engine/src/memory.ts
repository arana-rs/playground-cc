// Block-based memory model with lazy 4 KiB pages, per-byte initialization and pointer
// provenance, deterministic x86-64-like addresses, heap allocations, and memory UB detection
// (design/memory.md).
import type { FunctionSymbol } from './checker';
import { type Diagnostic, DiagnosticError, type Range } from './diagnostic';
import { LIMITS } from './limits';
import {
  bitsOf,
  integerBase,
  isEnum,
  isSigned,
  POINTER_SIZE,
  type ScalarValue,
  sizeOf,
  type Type,
} from './types';

export type BlockKind = 'local' | 'global' | 'string' | 'heap';

export type HeapAllocator = 'malloc' | 'calloc' | 'realloc';

export interface LeakEntry {
  readonly size: number;
  readonly range: Range;
}

export interface LeakReport {
  readonly entries: LeakEntry[];
  readonly totalBlocks: number;
  readonly totalBytes: number;
}

export interface PointerValue {
  readonly kind: 'pointer';
  readonly block: Block | null;
  readonly offset: bigint;
  readonly address: bigint;
  readonly invalid?: boolean;
  readonly fn?: FunctionSymbol;
}

export interface ByteProvenance {
  readonly pointer: PointerValue;
  readonly index: number;
}

export interface ByteTypeTag {
  readonly type: Type;
  readonly index: number;
}

/** An unwritten byte read through `unsigned char`, which may be copied without triggering UB. */
export interface UnwrittenByteValue {
  readonly kind: 'unwritten';
  readonly name?: string;
  readonly block?: Block;
}

/** A pointer byte copied through `unsigned char`, preserving its provenance. */
export interface ProvenanceByteValue {
  readonly kind: 'uchar';
  readonly value: bigint;
  readonly provenance: ByteProvenance;
}

/** A byte-for-byte copy of a `struct` or `union` value on the operand stack. */
export interface AggregateValue {
  readonly kind: 'aggregate';
  readonly cells: readonly RawCell[];
}

export type RuntimeValue =
  | ScalarValue
  | PointerValue
  | UnwrittenByteValue
  | ProvenanceByteValue
  | AggregateValue
  | undefined;

export interface RawCell {
  readonly init: boolean;
  readonly byte: number;
  readonly zeroed?: boolean;
  readonly provenance?: ByteProvenance;
  readonly tag?: ByteTypeTag;
}

export const NULL_POINTER: PointerValue = {
  kind: 'pointer',
  block: null,
  offset: 0n,
  address: 0n,
};

export function isPointerValue(value: RuntimeValue): value is PointerValue {
  return typeof value === 'object' && value !== null && value.kind === 'pointer';
}

export function isUnwrittenValue(value: RuntimeValue): value is UnwrittenByteValue {
  return typeof value === 'object' && value !== null && value.kind === 'unwritten';
}

export function isProvenanceByteValue(value: RuntimeValue): value is ProvenanceByteValue {
  return typeof value === 'object' && value !== null && value.kind === 'uchar';
}

export function isAggregateValue(value: RuntimeValue): value is AggregateValue {
  return typeof value === 'object' && value !== null && value.kind === 'aggregate';
}

const PAGE_SIZE = 4096;
const STATIC_BASE = 0x400000n;
const HEAP_BASE = 0x10000000n;
const HEAP_LIMIT_ADDR = 0x700000000000n;
const STACK_TOP = 0x7ffffff00000n;
const sharedView = new DataView(new ArrayBuffer(8));

export type DebugMemoryError =
  | { readonly code: 'ub.invalid_pointer' }
  | { readonly code: 'ub.null_dereference' }
  | { readonly code: 'ub.use_after_free' }
  | { readonly code: 'ub.dangling_pointer'; readonly name?: string }
  | {
      readonly code: 'ub.out_of_bounds';
      readonly size: number;
      readonly offset: bigint;
      readonly name?: string;
    }
  | { readonly code: 'ub.string_literal_write' }
  | { readonly code: 'ub.const_write'; readonly name?: string };

export type DebugScalarRead =
  | { readonly kind: 'unwritten' }
  | { readonly kind: 'value'; readonly value: RuntimeValue };

/** Decodes an initialized scalar/pointer/enum runtime value without mutating state or throwing diagnostics. */
function decodeInitializedScalar(cells: readonly RawCell[], type: Type): RuntimeValue {
  if (type.kind === 'pointer') return reconstructPointer(cells);
  if (type.kind !== 'scalar' && !isEnum(type)) throw new Error('expected scalar type');

  const base = integerBaseOrFloatBase(type);
  if (base === 'void') throw new Error('expected non-void scalar type');
  if (base === 'float') {
    for (let i = 0; i < 4; i++) sharedView.setUint8(i, cells[i]?.byte as number);
    return sharedView.getFloat32(0, true);
  }
  if (base === 'double') {
    for (let i = 0; i < 8; i++) sharedView.setUint8(i, cells[i]?.byte as number);
    return sharedView.getFloat64(0, true);
  }

  let raw = 0n;
  for (let i = cells.length - 1; i >= 0; i--) {
    raw = (raw << 8n) | BigInt(cells[i]?.byte as number);
  }
  if (base === '_Bool') return raw !== 0n ? 1n : 0n;
  const bits = bitsOf(base);
  return isSigned(base) ? BigInt.asIntN(bits, raw) : BigInt.asUintN(bits, raw);
}

/** Decodes a scalar/pointer/enum runtime value from initialized byte cells (used by both memory and rvalue member extraction). */
export function decodeScalar(
  cells: readonly RawCell[],
  type: Type,
  range: Range,
  blockName?: string,
  block?: Block,
): RuntimeValue {
  if (type.kind === 'scalar' && type.base === 'unsigned char') {
    const cell = cells[0] as RawCell;
    if (!cell.init) {
      return {
        kind: 'unwritten',
        ...(blockName !== undefined && { name: blockName }),
        ...(block !== undefined && { block }),
      };
    }
    if (cell.provenance !== undefined) {
      return {
        kind: 'uchar',
        value: BigInt(cell.byte),
        provenance: cell.provenance,
      };
    }
    return BigInt(cell.byte);
  }

  for (const cell of cells) {
    if (!cell.init) {
      fail(
        'ub.uninitialized_read',
        range,
        blockName !== undefined ? { name: blockName } : {},
        block,
      );
    }
  }

  return decodeInitializedScalar(cells, type);
}

function integerBaseOrFloatBase(
  type: Type,
): ReturnType<typeof integerBase> | 'float' | 'double' | 'void' {
  if (type.kind === 'enum') return integerBase(type);
  if (type.kind === 'scalar') return type.base;
  throw new Error('expected arithmetic type');
}

interface Page {
  readonly bytes: Uint8Array;
  readonly init: Uint8Array;
  provenance?: Map<number, ByteProvenance>;
  tags?: Map<number, ByteTypeTag>;
}

function fail(
  code: Diagnostic['code'],
  range: Range,
  args: Diagnostic['args'] = {},
  block?: Block,
): never {
  throw new DiagnosticError({ code, args, range }, block);
}

function alignUp(value: bigint, align: number): bigint {
  const a = BigInt(Math.max(1, align));
  const rem = value % a;
  return rem === 0n ? value : value + (a - rem);
}

function alignDown(value: bigint, align: number): bigint {
  const a = BigInt(Math.max(1, align));
  return value - (value % a);
}

export class Block {
  readonly id: number;
  readonly address: bigint;
  readonly size: number;
  readonly kind: BlockKind;
  readonly readOnly: boolean;
  readonly name?: string;
  readonly allocator?: HeapAllocator;
  readonly ownerFunction?: string;
  readonly createdAt?: Range;
  readonly defaultInit: boolean;
  alive = true;
  #pages?: Map<number, Page>;

  constructor(options: {
    id: number;
    address: bigint;
    size: number;
    kind: BlockKind;
    readOnly: boolean;
    defaultInit: boolean;
    name?: string;
    allocator?: HeapAllocator;
    ownerFunction?: string;
    createdAt?: Range;
  }) {
    this.id = options.id;
    this.address = options.address;
    this.size = options.size;
    this.kind = options.kind;
    this.readOnly = options.readOnly;
    this.defaultInit = options.defaultInit;
    if (options.name !== undefined) this.name = options.name;
    if (options.allocator !== undefined) this.allocator = options.allocator;
    if (options.ownerFunction !== undefined) this.ownerFunction = options.ownerFunction;
    if (options.createdAt !== undefined) this.createdAt = options.createdAt;
  }

  /** Ends this block's lifetime and drops its backing pages. */
  kill(): void {
    this.alive = false;
    this.#pages = undefined;
  }

  #getPage(pageIndex: number, create: boolean): Page | undefined {
    const page = this.#pages?.get(pageIndex);
    if (page !== undefined || !create) return page;
    this.#pages ??= new Map();
    const bytes = new Uint8Array(PAGE_SIZE);
    const init = new Uint8Array(PAGE_SIZE);
    if (this.defaultInit) init.fill(this.kind === 'heap' ? 2 : 1);
    const created: Page = { bytes, init };
    this.#pages.set(pageIndex, created);
    return created;
  }

  readRaw(offset: number): RawCell {
    const pageIndex = Math.floor(offset / PAGE_SIZE);
    const pageOffset = offset - pageIndex * PAGE_SIZE;
    const page = this.#getPage(pageIndex, false);
    if (page === undefined) {
      const zeroed = this.kind === 'heap' && this.defaultInit;
      return { init: this.defaultInit, byte: 0, ...(zeroed && { zeroed: true }) };
    }
    const state = page.init[pageOffset] as number;
    const init = state !== 0;
    const zeroed = state === 2;
    const byte = page.bytes[pageOffset] as number;
    const provenance = page.provenance?.get(pageOffset);
    const tag = page.tags?.get(pageOffset);
    return {
      init,
      byte,
      ...(zeroed && { zeroed: true }),
      ...(provenance !== undefined && { provenance }),
      ...(tag !== undefined && { tag }),
    };
  }

  /** Returns the length of a contiguous run of unwritten or untouched calloc-zeroed bytes starting at `offset`. */
  runLength(offset: number, run: 'unwritten' | 'zeroed'): number {
    const wantState = run === 'unwritten' ? 0 : 2;
    const defaultMatches =
      run === 'unwritten' ? !this.defaultInit : this.kind === 'heap' && this.defaultInit;
    let pos = offset;
    while (pos < this.size) {
      const pageIndex = Math.floor(pos / PAGE_SIZE);
      const pageStart = pageIndex * PAGE_SIZE;
      const pageEnd = Math.min(this.size, pageStart + PAGE_SIZE);
      const page = this.#getPage(pageIndex, false);
      if (page === undefined) {
        if (!defaultMatches) break;
        pos = pageEnd;
        continue;
      }
      const startOff = pos - pageStart;
      const endOff = pageEnd - pageStart;
      let i = startOff;
      while (i < endOff && page.init[i] === wantState) i++;
      pos = pageStart + i;
      if (i < endOff) break;
    }
    return pos - offset;
  }

  writeRaw(offset: number, cell: RawCell): void {
    const pageIndex = Math.floor(offset / PAGE_SIZE);
    const pageOffset = offset - pageIndex * PAGE_SIZE;
    const page = this.#getPage(pageIndex, true) as Page;
    page.bytes[pageOffset] = cell.byte & 0xff;
    page.init[pageOffset] = !cell.init ? 0 : cell.zeroed ? 2 : 1;
    if (cell.provenance !== undefined) {
      page.provenance ??= new Map();
      page.provenance.set(pageOffset, cell.provenance);
    } else {
      page.provenance?.delete(pageOffset);
    }
    if (cell.tag !== undefined) {
      page.tags ??= new Map();
      page.tags.set(pageOffset, cell.tag);
    } else {
      page.tags?.delete(pageOffset);
    }
  }
}

export interface StackAllocSpec {
  readonly size: number;
  readonly align: number;
  readonly readOnly: boolean;
  readonly name: string;
  readonly ownerFunction?: string;
  readonly createdAt?: Range;
}

export class Memory {
  readonly #heapLimit: number;
  readonly #heapOverhead: number;
  #nextId = 1;
  #staticCursor = STATIC_BASE;
  #heapCursor = HEAP_BASE;
  #heapUsed = 0n;
  readonly #liveHeap = new Map<number, Block>();
  #stackCursor = STACK_TOP;
  #stdinBlock: Block | undefined;
  readonly #view = new DataView(new ArrayBuffer(8));

  constructor(heapLimit = LIMITS.heap, heapOverhead = LIMITS.heapOverhead) {
    this.#heapLimit = heapLimit;
    this.#heapOverhead = heapOverhead;
  }

  /** Allocates an uninitialized or zeroed heap block, or returns `null` when the heap limit is exceeded. */
  allocHeap(
    sizeBig: bigint,
    defaultInit: boolean,
    createdAt: Range,
    replacing?: Block,
    allocator: HeapAllocator = 'malloc',
  ): Block | null {
    if (sizeBig < 0n || sizeBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const needed = sizeBig + BigInt(this.#heapOverhead);
    const freed =
      replacing !== undefined ? BigInt(replacing.size) + BigInt(this.#heapOverhead) : 0n;
    if (this.#heapUsed - freed + needed > BigInt(this.#heapLimit)) return null;

    const size = Number(sizeBig);
    const address = alignUp(this.#heapCursor, 16);
    const nextCursor = address + BigInt(Math.max(size, 1)) + 16n;
    if (nextCursor > HEAP_LIMIT_ADDR) return null;
    this.#heapCursor = nextCursor;

    const block = new Block({
      id: this.#nextId++,
      address,
      size,
      kind: 'heap',
      readOnly: false,
      defaultInit,
      allocator,
      createdAt,
    });
    this.#liveHeap.set(block.id, block);
    this.#heapUsed += needed;
    return block;
  }

  /**
   * Validates a pointer passed to `free` or `realloc`. Returns `null` for `NULL`, the live heap
   * block for a valid start-of-block pointer, or stops with `ub.double_free` / `ub.invalid_free`.
   */
  checkHeapFree(ptr: PointerValue, range: Range): Block | null {
    if (ptr.invalid || ptr.fn !== undefined) fail('ub.invalid_free', range);
    if (ptr.block === null) return null;
    if (ptr.block.kind !== 'heap' || ptr.offset !== 0n) {
      fail('ub.invalid_free', range, {}, ptr.block);
    }
    if (!ptr.block.alive) fail('ub.double_free', range, {}, ptr.block);
    return ptr.block;
  }

  /** Frees a live heap block and releases its heap budget, without ever reusing its address. */
  freeBlock(block: Block): void {
    block.kill();
    if (this.#liveHeap.delete(block.id)) {
      this.#heapUsed -= BigInt(block.size) + BigInt(this.#heapOverhead);
    }
  }

  /** Builds a leak report of all live heap blocks in allocation order, or `undefined` if none leak. */
  collectLeaks(maxEntries: number): LeakReport | undefined {
    if (this.#liveHeap.size === 0) return undefined;
    const entries: LeakEntry[] = [];
    let totalBytes = 0;
    for (const block of this.#liveHeap.values()) {
      totalBytes += block.size;
      if (entries.length < maxEntries) {
        entries.push({ size: block.size, range: block.createdAt as Range });
      }
    }
    return { entries, totalBlocks: this.#liveHeap.size, totalBytes };
  }

  /** Sentinel block representing `stdin`, placed below `STATIC_BASE` so static addresses do not shift. */
  get stdinBlock(): Block {
    this.#stdinBlock ??= new Block({
      id: 0,
      address: 0x3ffff0n,
      size: 1,
      kind: 'global',
      readOnly: true,
      defaultInit: true,
      name: 'stdin',
    });
    return this.#stdinBlock;
  }

  /** Returns the canonical pointer representing `stdin`. */
  stdinPointer(): PointerValue {
    return this.pointerTo(this.stdinBlock);
  }

  /** Verifies that `ptr` is the valid `stdin` stream pointer. */
  checkStdin(ptr: PointerValue, range: Range): void {
    const block = this.checkUse(ptr, range);
    if (this.#stdinBlock !== undefined && block === this.#stdinBlock) {
      if (ptr.offset === 0n) return;
      fail('ub.out_of_bounds', range, {
        size: block.size,
        offset: Number(ptr.offset),
        name: 'stdin',
      });
    }
    fail('ub.invalid_pointer', range, {}, block);
  }

  /** Allocates a zero-initialized static or global block with ascending deterministic address. */
  allocStatic(
    size: number,
    align: number,
    readOnly: boolean,
    name?: string,
    createdAt?: Range,
  ): Block {
    const address = alignUp(this.#staticCursor, Math.max(16, align));
    // Always leave at least one byte after the end so one-past-end never equals the next block.
    this.#staticCursor = address + BigInt(Math.max(size, 1)) + 16n;
    return new Block({
      id: this.#nextId++,
      address,
      size,
      kind: 'global',
      readOnly,
      defaultInit: true,
      ...(name !== undefined && { name }),
      ...(createdAt !== undefined && { createdAt }),
    });
  }

  /** Allocates a read-only string literal block containing `bytes` plus its NUL terminator. */
  allocString(bytes: Uint8Array, createdAt?: Range): Block {
    const block = new Block({
      id: this.#nextId++,
      address: alignUp(this.#staticCursor, 16),
      size: bytes.length + 1,
      kind: 'string',
      readOnly: true,
      defaultInit: true,
      ...(createdAt !== undefined && { createdAt }),
    });
    this.#staticCursor = block.address + BigInt(block.size) + 16n;
    for (let i = 0; i < bytes.length; i++) {
      block.writeRaw(i, { init: true, byte: bytes[i] as number });
    }
    return block;
  }

  /**
   * Allocates all parameter/local blocks of a frame together: stack grows down across frames,
   * and within each frame variables get ascending deterministic addresses in declaration order.
   */
  allocFrame(specs: readonly StackAllocSpec[]): { blocks: Block[]; previousCursor: bigint } {
    const previousCursor = this.#stackCursor;
    if (specs.length === 0) return { blocks: [], previousCursor };
    let rel = 0n;
    const relOffsets: bigint[] = [];
    for (const spec of specs) {
      const aligned = alignUp(rel, Math.max(1, spec.align));
      relOffsets.push(aligned);
      rel = aligned + BigInt(Math.max(spec.size, 1)) + 1n;
    }
    const frameBase = alignDown(this.#stackCursor - rel, 16);
    this.#stackCursor = frameBase - 16n;
    const blocks = specs.map(
      (spec, i) =>
        new Block({
          id: this.#nextId++,
          address: frameBase + (relOffsets[i] as bigint),
          size: spec.size,
          kind: 'local',
          readOnly: spec.readOnly,
          defaultInit: false,
          name: spec.name,
          ...(spec.ownerFunction !== undefined && { ownerFunction: spec.ownerFunction }),
          ...(spec.createdAt !== undefined && { createdAt: spec.createdAt }),
        }),
    );
    return { blocks, previousCursor };
  }

  restoreStack(previousCursor: bigint): void {
    this.#stackCursor = previousCursor;
  }

  /** Creates a fresh local block at `template`'s precomputed stack address for block re-entry. */
  recreateLocalBlock(template: Block): Block {
    return new Block({
      id: this.#nextId++,
      address: template.address,
      size: template.size,
      kind: 'local',
      readOnly: template.readOnly,
      defaultInit: false,
      ...(template.name !== undefined && { name: template.name }),
      ...(template.ownerFunction !== undefined && { ownerFunction: template.ownerFunction }),
      ...(template.createdAt !== undefined && { createdAt: template.createdAt }),
    });
  }

  /** Creates a pointer to byte 0 of `block`. */
  pointerTo(block: Block, offset = 0n): PointerValue {
    return { kind: 'pointer', block, offset, address: block.address + offset };
  }

  /** Creates a pointer targeting a function at its deterministic code address. */
  functionPointer(fn: FunctionSymbol, address: bigint): PointerValue {
    return { kind: 'pointer', block: null, offset: 0n, address, fn };
  }

  /** Allocates an ephemeral read-only local block holding raw cells (for temporary rvalue array decay). */
  allocTemp(cells: readonly RawCell[]): Block {
    const address = alignUp(this.#heapCursor, 16);
    this.#heapCursor = address + BigInt(Math.max(cells.length, 1)) + 16n;
    const block = new Block({
      id: this.#nextId++,
      address,
      size: cells.length,
      kind: 'local',
      readOnly: true,
      defaultInit: false,
    });
    for (let i = 0; i < cells.length; i++) block.writeRaw(i, cells[i] as RawCell);
    return block;
  }

  /** Checks that `ptr` is valid, non-null, and refers to a live block. */
  checkUse(ptr: PointerValue, range: Range): Block {
    if (ptr.invalid || ptr.fn !== undefined) fail('ub.invalid_pointer', range);
    if (ptr.block === null) fail('ub.null_dereference', range);
    if (!ptr.block.alive) {
      if (ptr.block.kind === 'heap') fail('ub.use_after_free', range, {}, ptr.block);
      fail(
        'ub.dangling_pointer',
        range,
        ptr.block.name !== undefined ? { name: ptr.block.name } : {},
        ptr.block,
      );
    }
    return ptr.block;
  }

  /** Adds `byteDelta` to `ptr`, enforcing C11 one-past-end rules and null+0 exception. */
  pointerAdd(ptr: PointerValue, byteDelta: bigint, range: Range): PointerValue {
    if (ptr.invalid || ptr.fn !== undefined) fail('ub.invalid_pointer', range);
    if (ptr.block === null) {
      if (byteDelta === 0n) return NULL_POINTER;
      fail('ub.null_dereference', range);
    }
    const block = this.checkUse(ptr, range);
    const nextOffset = ptr.offset + byteDelta;
    if (nextOffset < 0n || nextOffset > BigInt(block.size)) {
      fail(
        'ub.out_of_bounds',
        range,
        {
          size: block.size,
          offset: Number(nextOffset),
          ...(block.name !== undefined && { name: block.name }),
        },
        block,
      );
    }
    return {
      kind: 'pointer',
      block,
      offset: nextOffset,
      address: block.address + nextOffset,
    };
  }

  /** Checks that accessing `accessSize` bytes at `ptr` is valid, in-bounds, and writable if `write`. */
  checkAccess(ptr: PointerValue, accessSize: number, write: boolean, range: Range): Block {
    const block = this.checkUse(ptr, range);
    if (ptr.offset < 0n || ptr.offset + BigInt(accessSize) > BigInt(block.size)) {
      fail(
        'ub.out_of_bounds',
        range,
        {
          size: block.size,
          offset: Number(ptr.offset),
          ...(block.name !== undefined && { name: block.name }),
        },
        block,
      );
    }
    if (write && block.readOnly) {
      if (block.kind === 'string') fail('ub.string_literal_write', range, {}, block);
      fail('ub.const_write', range, block.name !== undefined ? { name: block.name } : {}, block);
    }
    return block;
  }

  /** Reads a scalar (arithmetic, enum, or pointer) value at `ptr`. */
  readScalar(ptr: PointerValue, type: Type, range: Range): RuntimeValue {
    const size = sizeOf(type);
    const block = this.checkAccess(ptr, size, false, range);
    const start = Number(ptr.offset);
    const cells: RawCell[] = new Array(size);
    for (let i = 0; i < size; i++) cells[i] = block.readRaw(start + i);
    return decodeScalar(cells, type, range, block.name, block);
  }

  /** Reads `size` raw byte cells (preserving unwritten state, provenance, and tags) for struct/union values. */
  readAggregate(ptr: PointerValue, size: number, range: Range): AggregateValue {
    const block = this.checkAccess(ptr, size, false, range);
    const start = Number(ptr.offset);
    const cells: RawCell[] = new Array(size);
    for (let i = 0; i < size; i++) cells[i] = block.readRaw(start + i);
    return { kind: 'aggregate', cells };
  }

  /** Writes a `struct` or `union` value at `ptr` cell by cell. */
  writeAggregate(ptr: PointerValue, agg: AggregateValue, range: Range): void {
    const size = agg.cells.length;
    const block = this.checkAccess(ptr, size, true, range);
    const start = Number(ptr.offset);
    for (let i = 0; i < size; i++) block.writeRaw(start + i, agg.cells[i] as RawCell);
  }

  /** Initializes a `struct` or `union` directly inside `block`, bypassing `readOnly`. */
  initAggregateValue(block: Block, offset: number, agg: AggregateValue): void {
    for (let i = 0; i < agg.cells.length; i++) {
      block.writeRaw(offset + i, agg.cells[i] as RawCell);
    }
  }

  /** Writes zero-initialized bytes without type tags inside `block`, bypassing `readOnly`. */
  zeroRange(block: Block, offset: number, size: number): void {
    for (let i = 0; i < size; i++) block.writeRaw(offset + i, { init: true, byte: 0 });
  }

  /** Writes a scalar (arithmetic, enum, or pointer) value at `ptr`. */
  writeScalar(ptr: PointerValue, type: Type, value: RuntimeValue, range: Range): void {
    const size = sizeOf(type);
    const block = this.checkAccess(ptr, size, true, range);
    this.#writeScalarRaw(block, Number(ptr.offset), type, value);
  }

  /** Initializes a scalar (or pointer) directly inside `block`, bypassing `readOnly`. */
  initScalar(block: Block, offset: number, type: Type, value: RuntimeValue): void {
    this.#writeScalarRaw(block, offset, type, value);
  }

  /** Initializes one byte directly inside `block`, bypassing `readOnly`. */
  initByte(block: Block, offset: number, byte: number): void {
    block.writeRaw(offset, { init: true, byte: byte & 0xff });
  }

  /** Initializes raw bytes directly inside `block`, bypassing `readOnly`. */
  initBytes(block: Block, bytes: Uint8Array, offset = 0): void {
    for (let i = 0; i < bytes.length; i++) {
      block.writeRaw(offset + i, { init: true, byte: bytes[i] ?? 0 });
    }
  }

  #writeScalarRaw(block: Block, start: number, type: Type, value: RuntimeValue): void {
    const size = sizeOf(type);

    if (type.kind === 'scalar' && type.base === 'unsigned char') {
      if (isUnwrittenValue(value)) {
        block.writeRaw(start, { init: false, byte: 0 });
        return;
      }
      if (isProvenanceByteValue(value)) {
        block.writeRaw(start, {
          init: true,
          byte: Number(value.value) & 0xff,
          provenance: value.provenance,
          tag: { type, index: 0 },
        });
        return;
      }
      const byte = Number(BigInt.asUintN(8, value as bigint));
      block.writeRaw(start, { init: true, byte, tag: { type, index: 0 } });
      return;
    }

    if (type.kind === 'pointer') {
      const ptrVal = value as PointerValue;
      let addr = BigInt.asUintN(64, ptrVal.address);
      const keepProv = !ptrVal.invalid && ptrVal.address !== 0n;
      for (let i = 0; i < POINTER_SIZE; i++) {
        const byte = Number(addr & 0xffn);
        addr >>= 8n;
        block.writeRaw(start + i, {
          init: true,
          byte,
          ...(keepProv && { provenance: { pointer: ptrVal, index: i } }),
          tag: { type, index: i },
        });
      }
      return;
    }
    if (type.kind !== 'scalar' && !isEnum(type)) throw new Error('expected scalar type');

    const base = integerBaseOrFloatBase(type);
    if (base === 'void') throw new Error('expected non-void scalar type');

    if (base === 'float') {
      this.#view.setFloat32(0, value as number, true);
      for (let i = 0; i < 4; i++) {
        block.writeRaw(start + i, {
          init: true,
          byte: this.#view.getUint8(i),
          tag: { type, index: i },
        });
      }
      return;
    }
    if (base === 'double') {
      this.#view.setFloat64(0, value as number, true);
      for (let i = 0; i < 8; i++) {
        block.writeRaw(start + i, {
          init: true,
          byte: this.#view.getUint8(i),
          tag: { type, index: i },
        });
      }
      return;
    }

    const raw =
      base === '_Bool'
        ? (value as bigint) !== 0n
          ? 1n
          : 0n
        : BigInt.asUintN(bitsOf(base), value as bigint);
    let temp = raw;
    for (let i = 0; i < size; i++) {
      block.writeRaw(start + i, {
        init: true,
        byte: Number(temp & 0xffn),
        tag: { type, index: i },
      });
      temp >>= 8n;
    }
  }

  /** Reads one initialized byte at `ptr` (for strings, `printf("%s")`, `puts`, `<string.h>`). */
  readByte(ptr: PointerValue, range: Range): number {
    const block = this.checkAccess(ptr, 1, false, range);
    const cell = block.readRaw(Number(ptr.offset));
    if (!cell.init) {
      fail(
        'ub.uninitialized_read',
        range,
        block.name !== undefined ? { name: block.name } : {},
        block,
      );
    }
    return cell.byte;
  }

  /** Writes one initialized byte at `ptr`, clearing any pointer provenance. */
  writeByte(ptr: PointerValue, byte: number, range: Range): void {
    const block = this.checkAccess(ptr, 1, true, range);
    block.writeRaw(Number(ptr.offset), { init: true, byte: byte & 0xff });
  }

  /** Copies one raw byte cell (including unwritten state and pointer provenance) for `memcpy`/`memmove`. */
  copyCell(dst: PointerValue, src: PointerValue, range: Range): void {
    const srcBlock = this.checkAccess(src, 1, false, range);
    const dstBlock = this.checkAccess(dst, 1, true, range);
    const cell = srcBlock.readRaw(Number(src.offset));
    if (cell.zeroed) {
      const { zeroed: _, ...written } = cell;
      dstBlock.writeRaw(Number(dst.offset), written);
      return;
    }
    dstBlock.writeRaw(Number(dst.offset), cell);
  }

  // Read-only and zero-step-cost helpers for the debugger.

  /** Live heap blocks in allocation order. */
  liveHeapBlocks(): readonly Block[] {
    return Array.from(this.#liveHeap.values());
  }

  /** Safely reads one raw cell, returning `undefined` if the block is dead or offset out of bounds. */
  readRawChecked(block: Block, offset: bigint): RawCell | undefined {
    if (!block.alive || offset < 0n || offset >= BigInt(block.size)) return undefined;
    return block.readRaw(Number(offset));
  }

  /** Safely reads `length` raw cells, returning `undefined` if the block is dead or range out of bounds. */
  readBytesChecked(block: Block, offset: bigint, length: number): RawCell[] | undefined {
    if (!block.alive || length < 0 || offset < 0n || offset + BigInt(length) > BigInt(block.size)) {
      return undefined;
    }
    const start = Number(offset);
    const cells: RawCell[] = new Array(length);
    for (let i = 0; i < length; i++) cells[i] = block.readRaw(start + i);
    return cells;
  }

  /** Validates a debugger memory access without throwing or charging steps. */
  validateDebugAccess(
    pointer: PointerValue,
    size: bigint,
    write: boolean,
    isConst = false,
  ): DebugMemoryError | undefined {
    if (pointer.invalid || pointer.fn !== undefined) return { code: 'ub.invalid_pointer' };
    if (pointer.block === null) return { code: 'ub.null_dereference' };
    const block = pointer.block;
    if (!block.alive) {
      if (block.kind === 'heap') return { code: 'ub.use_after_free' };
      return {
        code: 'ub.dangling_pointer',
        ...(block.name !== undefined && { name: block.name }),
      };
    }
    if (size < 0n || pointer.offset < 0n || pointer.offset + size > BigInt(block.size)) {
      return {
        code: 'ub.out_of_bounds',
        size: block.size,
        offset: pointer.offset,
        ...(block.name !== undefined && { name: block.name }),
      };
    }
    if (write && (block.readOnly || isConst)) {
      if (block.kind === 'string') return { code: 'ub.string_literal_write' };
      return {
        code: 'ub.const_write',
        ...(block.name !== undefined && { name: block.name }),
      };
    }
    return undefined;
  }

  /** Reads a scalar/pointer/enum value for the debugger, distinguishing unwritten bytes without throwing. */
  readScalarDebug(block: Block, offset: bigint, type: Type): DebugScalarRead | undefined {
    const size = sizeOf(type);
    const cells = this.readBytesChecked(block, offset, size);
    if (cells === undefined) return undefined;
    if (type.kind === 'scalar' && type.base === 'unsigned char') {
      const cell = cells[0] as RawCell;
      if (!cell.init) return { kind: 'unwritten' };
      if (cell.provenance !== undefined) {
        return {
          kind: 'value',
          value: { kind: 'uchar', value: BigInt(cell.byte), provenance: cell.provenance },
        };
      }
      return { kind: 'value', value: BigInt(cell.byte) };
    }
    for (const cell of cells) {
      if (!cell.init) return { kind: 'unwritten' };
    }
    return { kind: 'value', value: decodeInitializedScalar(cells, type) };
  }

  /** Writes a scalar/pointer/enum value with zero step cost (for debugger `set var`). */
  writeScalarDebug(block: Block, offset: bigint, type: Type, value: RuntimeValue): void {
    this.#writeScalarRaw(block, Number(offset), type, value);
  }

  /** Writes raw cells (for debugger `set var` on structs/unions/aggregates) with zero step cost. */
  writeAggregateDebug(block: Block, offset: bigint, cells: readonly RawCell[]): void {
    const start = Number(offset);
    for (let i = 0; i < cells.length; i++) {
      block.writeRaw(start + i, cells[i] as RawCell);
    }
  }
}

function sameProvenanceTarget(a: PointerValue, b: PointerValue): boolean {
  return (
    a.block === b.block &&
    a.offset === b.offset &&
    a.address === b.address &&
    Boolean(a.invalid) === Boolean(b.invalid) &&
    a.fn === b.fn
  );
}

function reconstructPointer(cells: readonly RawCell[]): PointerValue {
  let rawAddr = 0n;
  for (let i = POINTER_SIZE - 1; i >= 0; i--) {
    rawAddr = (rawAddr << 8n) | BigInt(cells[i]?.byte as number);
  }
  const firstProv = cells[0]?.provenance;
  if (firstProv !== undefined && firstProv.index === 0) {
    let valid = true;
    for (let i = 1; i < POINTER_SIZE; i++) {
      const prov = cells[i]?.provenance;
      if (
        prov === undefined ||
        prov.index !== i ||
        !sameProvenanceTarget(prov.pointer, firstProv.pointer)
      ) {
        valid = false;
        break;
      }
    }
    if (valid) return firstProv.pointer;
  }
  if (rawAddr === 0n && cells.every((c) => c.provenance === undefined)) {
    return NULL_POINTER;
  }
  return { kind: 'pointer', block: null, offset: 0n, address: rawAddr, invalid: true };
}
