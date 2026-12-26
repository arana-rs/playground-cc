// Formats C values, strings, arrays, structs/unions, and `x` memory dumps under the shared
// printed-elements and text-length budgets (design/debugger.md#commands, design/limits.md).
import { type FormatSegment, formatFloat } from '../float';
import type { Limits } from '../limits';
import {
  type Block,
  type DebugMemoryError,
  isPointerValue,
  isProvenanceByteValue,
  isUnwrittenValue,
  type Memory,
  type PointerValue,
  type RawCell,
  type RuntimeValue,
} from '../memory';
import {
  bitsOf,
  formatType,
  isCharType,
  isEnum,
  isFloating,
  isPointer,
  isRecord,
  isSigned,
  pointerType,
  sizeOf,
  sizeOfBig,
  type Type,
} from '../types';
import type {
  DebugArrayItem,
  DebugError,
  DebugRecordField,
  DebugValue,
  ExamineLine,
  ExamineSpec,
  ExamineUnit,
  PrintFormat,
} from './types';

const REPEAT_THRESHOLD = 10;
const convView = new DataView(new ArrayBuffer(8));

export interface PrintBudget {
  remaining: number;
}

export function createPrintBudget(limits: Readonly<Limits>): PrintBudget {
  return { remaining: limits.printedElements };
}

/** Cuts `text` to `limit` Unicode code points, replacing the last one with `…` when longer. */
export function cutText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}

export function formatAddress(address: bigint): string {
  return `0x${BigInt.asUintN(64, address).toString(16)}`;
}

export function unitSizeOf(unit: ExamineUnit): number {
  switch (unit) {
    case 'b':
      return 1;
    case 'h':
      return 2;
    case 'w':
      return 4;
    case 'g':
      return 8;
  }
}

function itemsPerExamineLine(unit: ExamineUnit): number {
  switch (unit) {
    case 'b':
      return 8;
    case 'h':
      return 8;
    case 'w':
      return 4;
    case 'g':
      return 2;
  }
}

export function formatCharLiteral(byte: number): string {
  const b = byte & 0xff;
  switch (b) {
    case 0x00:
      return "'\\0'";
    case 0x07:
      return "'\\a'";
    case 0x08:
      return "'\\b'";
    case 0x09:
      return "'\\t'";
    case 0x0a:
      return "'\\n'";
    case 0x0b:
      return "'\\v'";
    case 0x0c:
      return "'\\f'";
    case 0x0d:
      return "'\\r'";
    case 0x27:
      return "'\\''";
    case 0x5c:
      return "'\\\\'";
    default:
      if (b >= 0x20 && b <= 0x7e) return `'${String.fromCharCode(b)}'`;
      return `'\\x${b.toString(16).padStart(2, '0')}'`;
  }
}

function escapeCStringByte(byte: number): string {
  const b = byte & 0xff;
  switch (b) {
    case 0x07:
      return '\\a';
    case 0x08:
      return '\\b';
    case 0x09:
      return '\\t';
    case 0x0a:
      return '\\n';
    case 0x0b:
      return '\\v';
    case 0x0c:
      return '\\f';
    case 0x0d:
      return '\\r';
    case 0x22:
      return '\\"';
    case 0x5c:
      return '\\\\';
    default:
      if (b >= 0x20 && b <= 0x7e) return String.fromCharCode(b);
      return `\\x${b.toString(16).padStart(2, '0')}`;
  }
}

function segmentsToString(segments: readonly FormatSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'bytes') {
      for (const byte of seg.bytes) out += String.fromCharCode(byte);
    } else {
      out += String.fromCharCode(seg.byte).repeat(Number(seg.count));
    }
  }
  return out;
}

export function formatFloatValue(value: number, isFloat: boolean): string {
  const segments = formatFloat(value, {
    specifier: 'g',
    left: false,
    plus: false,
    space: false,
    alt: false,
    zero: false,
    precision: isFloat ? 7n : 15n,
  });
  return segmentsToString(segments);
}

export function debugMemoryErrorToDebugError(
  error: DebugMemoryError,
  textLimit: number,
): DebugError {
  switch (error.code) {
    case 'ub.invalid_pointer':
      return {
        code: 'memory_invalid_pointer',
        args: {},
        diagnostic: { code: 'ub.invalid_pointer', args: {} },
      };
    case 'ub.null_dereference':
      return {
        code: 'memory_null_dereference',
        args: {},
        diagnostic: { code: 'ub.null_dereference', args: {} },
      };
    case 'ub.use_after_free':
      return {
        code: 'memory_use_after_free',
        args: {},
        diagnostic: { code: 'ub.use_after_free', args: {} },
      };
    case 'ub.dangling_pointer': {
      const args: Record<string, string | number> =
        error.name !== undefined ? { name: cutText(error.name, textLimit) } : {};
      return {
        code: 'memory_dangling_pointer',
        args,
        diagnostic: { code: 'ub.dangling_pointer', args },
      };
    }
    case 'ub.out_of_bounds': {
      const args: Record<string, string | number> = {
        size: error.size,
        offset: Number(error.offset),
        ...(error.name !== undefined && { name: cutText(error.name, textLimit) }),
      };
      return {
        code: 'memory_out_of_bounds',
        args,
        diagnostic: { code: 'ub.out_of_bounds', args },
      };
    }
    case 'ub.string_literal_write':
      return {
        code: 'string_literal_write',
        args: {},
        diagnostic: { code: 'ub.string_literal_write', args: {} },
      };
    case 'ub.const_write': {
      const args: Record<string, string | number> =
        error.name !== undefined ? { name: cutText(error.name, textLimit) } : {};
      return {
        code: 'const_write',
        args,
        diagnostic: { code: 'ub.const_write', args },
      };
    }
  }
}

function formatIntegerWithFormat(
  raw: bigint,
  bits: number,
  signed: boolean,
  format: PrintFormat,
): DebugValue {
  const unsigned = BigInt.asUintN(bits, raw);
  switch (format) {
    case 'x':
    case 'a':
      return { kind: 'int', text: `0x${unsigned.toString(16)}` };
    case 'd':
      return { kind: 'int', text: BigInt.asIntN(bits, unsigned).toString(10) };
    case 'u':
      return { kind: 'int', text: unsigned.toString(10) };
    case 'o':
      return { kind: 'int', text: unsigned === 0n ? '0' : `0${unsigned.toString(8)}` };
    case 't':
      return { kind: 'int', text: unsigned.toString(2) };
    case 'c': {
      const lowByte = Number(unsigned & 0xffn);
      const num = signed ? BigInt.asIntN(bits, unsigned) : unsigned;
      return { kind: 'int', text: num.toString(10), charText: formatCharLiteral(lowByte) };
    }
    case 'f': {
      if (bits <= 32) {
        convView.setUint32(0, Number(BigInt.asUintN(32, unsigned)), true);
        return { kind: 'float', text: formatFloatValue(convView.getFloat32(0, true), true) };
      }
      convView.setBigUint64(0, BigInt.asUintN(64, unsigned), true);
      return { kind: 'float', text: formatFloatValue(convView.getFloat64(0, true), false) };
    }
    case 's':
      return {
        kind: 'int',
        text: (signed ? BigInt.asIntN(bits, unsigned) : unsigned).toString(10),
      };
  }
}

function floatToRawBits(value: number, isFloat: boolean): bigint {
  if (isFloat) {
    convView.setFloat32(0, value, true);
    return BigInt(convView.getUint32(0, true));
  }
  convView.setFloat64(0, value, true);
  return convView.getBigUint64(0, true);
}

/** Formats a scalar, enum, or pointer value without string dereferencing. */
export function formatScalarValue(
  value: RuntimeValue,
  type: Type,
  limits: Readonly<Limits>,
  format?: PrintFormat,
): DebugValue {
  if (value === undefined) return { kind: 'unwritten' };
  if (isUnwrittenValue(value)) return { kind: 'unwritten' };

  if (isPointer(type) || isPointerValue(value)) {
    const ptr = value as PointerValue;
    const addr = BigInt.asUintN(64, ptr.address);
    if (format !== undefined && format !== 's' && format !== 'a') {
      return formatIntegerWithFormat(addr, 64, false, format);
    }
    if (format === 'a') {
      return { kind: 'int', text: formatAddress(addr) };
    }
    const isFn = ptr.fn !== undefined && !ptr.invalid;
    const isNull = ptr.block === null && !ptr.invalid && ptr.fn === undefined;
    return {
      kind: 'pointer',
      type: cutText(formatType(type), limits.text),
      address: formatAddress(addr),
      ...(isNull && { null: true }),
      ...(ptr.invalid && { invalid: true }),
      ...(isFn && { fn: cutText(ptr.fn.name, limits.text) }),
    };
  }

  if (isFloating(type)) {
    const num = value as number;
    const isFloat = type.base === 'float';
    if (format !== undefined && format !== 'f' && format !== 's') {
      const bits = isFloat ? 32 : 64;
      const rawBits = floatToRawBits(num, isFloat);
      return formatIntegerWithFormat(rawBits, bits, format === 'd' || format === 'c', format);
    }
    return { kind: 'float', text: formatFloatValue(num, isFloat) };
  }

  const rawBig = isProvenanceByteValue(value) ? value.value : (value as bigint);

  if (isEnum(type)) {
    const base = type.def.underlying;
    const bits = bitsOf(base);
    const signed = isSigned(base);
    const normalized = signed ? BigInt.asIntN(bits, rawBig) : BigInt.asUintN(bits, rawBig);
    if (format !== undefined) {
      return formatIntegerWithFormat(normalized, bits, signed, format);
    }
    const found = type.def.enumerators.find((e) => e.value === normalized);
    return {
      kind: 'enum',
      ...(found !== undefined && { name: cutText(found.name, limits.text) }),
      value: normalized.toString(10),
    };
  }

  if (
    type.kind === 'scalar' &&
    type.base !== 'void' &&
    type.base !== 'float' &&
    type.base !== 'double'
  ) {
    const base = type.base;
    if (base === '_Bool') {
      const b = rawBig !== 0n ? 1n : 0n;
      if (format !== undefined) return formatIntegerWithFormat(b, 8, false, format);
      return { kind: 'int', text: b === 0n ? 'false' : 'true' };
    }
    const bits = bitsOf(base);
    const signed = isSigned(base);
    const normalized = signed ? BigInt.asIntN(bits, rawBig) : BigInt.asUintN(bits, rawBig);
    if (format !== undefined) {
      return formatIntegerWithFormat(normalized, bits, signed, format);
    }
    if (isCharType(type)) {
      const lowByte = Number(BigInt.asUintN(8, normalized));
      return {
        kind: 'int',
        text: normalized.toString(10),
        charText: formatCharLiteral(lowByte),
      };
    }
    return { kind: 'int', text: normalized.toString(10) };
  }

  return { kind: 'unwritten' };
}

export interface StringReadResult {
  readonly text: string;
  readonly bytesRead: number;
  readonly terminated: boolean;
  readonly hitEnd: boolean;
  readonly hitUnwritten: boolean;
  readonly unwrittenAtStart: boolean;
  readonly truncated: boolean;
  readonly rawCells: RawCell[];
}

/**
 * Reads a C string from `block` at `offset`, charging 1 element per character scanned against
 * `budget` and never reading past `budget.remaining === 0`, `maxBytes`, or `block.size`.
 */
export function readCStringBounded(
  block: Block,
  offset: bigint,
  memory: Memory,
  budget: PrintBudget,
  maxBytes?: bigint,
): StringReadResult {
  const rawCells: RawCell[] = [];
  let text = '';
  let bytesRead = 0;
  let terminated = false;
  let hitEnd = false;
  let hitUnwritten = false;
  let truncated = false;
  const limit = maxBytes !== undefined ? maxBytes : BigInt(block.size) - offset;

  for (;;) {
    if (BigInt(bytesRead) >= limit) {
      if (maxBytes === undefined) hitEnd = true;
      break;
    }
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    const cell = memory.readRawChecked(block, offset + BigInt(bytesRead));
    if (cell === undefined) {
      hitEnd = true;
      break;
    }
    if (!cell.init) {
      hitUnwritten = true;
      rawCells.push(cell);
      break;
    }
    if (cell.byte === 0) {
      terminated = true;
      rawCells.push(cell);
      break;
    }
    budget.remaining--;
    rawCells.push(cell);
    text += escapeCStringByte(cell.byte);
    bytesRead++;
  }

  return {
    text,
    bytesRead,
    terminated,
    hitEnd,
    hitUnwritten,
    unwrittenAtStart: hitUnwritten && bytesRead === 0,
    truncated,
    rawCells,
  };
}

export interface FormattedResult {
  readonly value: DebugValue;
  readonly truncated: boolean;
}

export function debugValuesEqual(a: DebugValue, b: DebugValue): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'int':
      return b.kind === 'int' && a.text === b.text && a.charText === b.charText;
    case 'enum':
      return b.kind === 'enum' && a.name === b.name && a.value === b.value;
    case 'float':
      return b.kind === 'float' && a.text === b.text;
    case 'pointer':
      return (
        b.kind === 'pointer' &&
        a.type === b.type &&
        a.address === b.address &&
        a.null === b.null &&
        a.invalid === b.invalid &&
        a.fn === b.fn &&
        a.string === b.string &&
        a.stringTruncated === b.stringTruncated
      );
    case 'string':
      return b.kind === 'string' && a.text === b.text && a.truncated === b.truncated;
    case 'unwritten':
    case 'truncated':
    case 'void':
      return true;
    case 'array':
      if (b.kind !== 'array' || a.truncated !== b.truncated) return false;
      if (a.elements.length !== b.elements.length) return false;
      for (let i = 0; i < a.elements.length; i++) {
        const ea = a.elements[i] as DebugArrayItem;
        const eb = b.elements[i] as DebugArrayItem;
        if (ea.repeat !== eb.repeat || !debugValuesEqual(ea.value, eb.value)) return false;
      }
      return true;
    case 'record':
      if (b.kind !== 'record' || a.truncated !== b.truncated) return false;
      if (a.fields.length !== b.fields.length) return false;
      for (let i = 0; i < a.fields.length; i++) {
        const fa = a.fields[i] as DebugRecordField;
        const fb = b.fields[i] as DebugRecordField;
        if (fa.name !== fb.name || !debugValuesEqual(fa.value, fb.value)) return false;
      }
      return true;
  }
}

class ArrayRunBuilder {
  readonly items: DebugArrayItem[] = [];
  #current: DebugValue | undefined;
  #count = 0;

  push(value: DebugValue): void {
    if (this.#current !== undefined && debugValuesEqual(this.#current, value)) {
      this.#count++;
      return;
    }
    this.flush();
    this.#current = value;
    this.#count = 1;
  }

  pushRaw(value: DebugValue): void {
    this.flush();
    this.items.push({ value });
  }

  flush(): void {
    if (this.#current === undefined) return;
    if (this.#count >= REPEAT_THRESHOLD) {
      this.items.push({ value: this.#current, repeat: this.#count });
    } else {
      for (let i = 0; i < this.#count; i++) this.items.push({ value: this.#current });
    }
    this.#current = undefined;
    this.#count = 0;
  }
}

/** Formats a pointer's string preview or `/s` dereference under `budget`. */
export function formatPointerValue(
  ptr: PointerValue,
  type: Type,
  memory: Memory,
  budget: PrintBudget,
  limits: Readonly<Limits>,
  format?: PrintFormat,
): FormattedResult {
  if (budget.remaining <= 0) return { value: { kind: 'truncated' }, truncated: true };

  if (format !== undefined && format !== 's') {
    budget.remaining--;
    return { value: formatScalarValue(ptr, type, limits, format), truncated: false };
  }

  const canPreviewString = format === 's' || (isPointer(type) && isCharType(type.target));
  if (canPreviewString && ptr.block !== null && !ptr.invalid && ptr.block.alive) {
    if (ptr.offset >= 0n && ptr.offset < BigInt(ptr.block.size)) {
      const read = readCStringBounded(ptr.block, ptr.offset, memory, budget);
      if (format === 's') {
        if (read.unwrittenAtStart) {
          budget.remaining--;
          return { value: { kind: 'unwritten' }, truncated: false };
        }
        if (read.bytesRead === 0 && !read.truncated) budget.remaining--;
        return {
          value: {
            kind: 'string',
            text: read.text,
            ...(read.truncated && { truncated: true }),
          },
          truncated: read.truncated,
        };
      }
      if (read.bytesRead === 0 && !read.truncated) budget.remaining--;
      return {
        value: {
          kind: 'pointer',
          type: cutText(formatType(type), limits.text),
          address: formatAddress(ptr.address),
          ...(!read.unwrittenAtStart && { string: read.text }),
          ...(read.truncated && { stringTruncated: true }),
        },
        truncated: read.truncated,
      };
    }
  }

  budget.remaining--;
  return { value: formatScalarValue(ptr, type, limits, format), truncated: false };
}

/** Formats a value directly from memory at `block + offset` under `budget`. */
export function formatValueFromMemory(
  block: Block,
  offset: bigint,
  type: Type,
  memory: Memory,
  budget: PrintBudget,
  limits: Readonly<Limits>,
  format?: PrintFormat,
): FormattedResult {
  if (budget.remaining <= 0) return { value: { kind: 'truncated' }, truncated: true };

  if (type.kind === 'scalar' && type.base === 'void') {
    return { value: { kind: 'void' }, truncated: false };
  }

  if (type.kind === 'array') {
    const length = type.length;
    if (length === undefined || length === 0n) {
      return { value: { kind: 'array', elements: [] }, truncated: false };
    }
    if (isCharType(type.element) && (format === 's' || format === undefined)) {
      const read = readCStringBounded(block, offset, memory, budget, length);
      if (format === 's') {
        if (read.unwrittenAtStart) {
          budget.remaining--;
          return { value: { kind: 'unwritten' }, truncated: false };
        }
        if (read.bytesRead === 0 && !read.truncated) budget.remaining--;
        return {
          value: {
            kind: 'string',
            text: read.text,
            ...(read.truncated && { truncated: true }),
          },
          truncated: read.truncated,
        };
      }
      // Default format for `char[N]`: show as string when initialized up to `\0` or end/budget;
      // if an unwritten byte appears before `\0`, fall back to element array without re-reading.
      if (!read.hitUnwritten) {
        if (read.bytesRead === 0 && !read.truncated) budget.remaining--;
        return {
          value: {
            kind: 'string',
            text: read.text,
            ...(read.truncated && { truncated: true }),
          },
          truncated: read.truncated,
        };
      }
      const builder = new ArrayRunBuilder();
      const baseSigned = type.element.kind === 'scalar' && isSigned(type.element.base);
      // Emit initialized prefix already scanned.
      for (let i = 0; i < read.bytesRead; i++) {
        const cell = read.rawCells[i] as RawCell;
        const val = baseSigned ? BigInt.asIntN(8, BigInt(cell.byte)) : BigInt(cell.byte);
        builder.push({
          kind: 'int',
          text: val.toString(10),
          charText: formatCharLiteral(cell.byte),
        });
      }
      // Charge 1 for the unwritten byte we already saw and push it.
      let truncated = false;
      if (budget.remaining <= 0) {
        truncated = true;
      } else {
        budget.remaining--;
        builder.push({ kind: 'unwritten' });
        for (let i = BigInt(read.bytesRead + 1); i < length; i++) {
          if (budget.remaining <= 0) {
            truncated = true;
            break;
          }
          const cell = memory.readRawChecked(block, offset + i);
          budget.remaining--;
          if (cell === undefined || !cell.init) {
            builder.push({ kind: 'unwritten' });
          } else {
            const val = baseSigned ? BigInt.asIntN(8, BigInt(cell.byte)) : BigInt(cell.byte);
            builder.push({
              kind: 'int',
              text: val.toString(10),
              charText: formatCharLiteral(cell.byte),
            });
          }
        }
      }
      builder.flush();
      return {
        value: {
          kind: 'array',
          elements: builder.items,
          ...(truncated && { truncated: true }),
        },
        truncated,
      };
    }

    const builder = new ArrayRunBuilder();
    const elemSize = sizeOfBig(type.element);
    let truncated = false;
    for (let i = 0n; i < length; i++) {
      if (budget.remaining <= 0) {
        truncated = true;
        break;
      }
      const elem = formatValueFromMemory(
        block,
        offset + i * elemSize,
        type.element,
        memory,
        budget,
        limits,
        format,
      );
      if (elem.value.kind === 'truncated') {
        truncated = true;
        break;
      }
      if (elem.truncated) {
        builder.pushRaw(elem.value);
        truncated = true;
        break;
      }
      builder.push(elem.value);
    }
    builder.flush();
    return {
      value: {
        kind: 'array',
        elements: builder.items,
        ...(truncated && { truncated: true }),
      },
      truncated,
    };
  }

  if (isRecord(type)) {
    const fields: DebugRecordField[] = [];
    let truncated = false;
    for (const member of type.def.members) {
      if (budget.remaining <= 0) {
        truncated = true;
        break;
      }
      const res = formatValueFromMemory(
        block,
        offset + member.offset,
        member.type,
        memory,
        budget,
        limits,
        format,
      );
      if (res.value.kind === 'truncated') {
        truncated = true;
        break;
      }
      fields.push({ name: cutText(member.name, limits.text), value: res.value });
      if (res.truncated) {
        truncated = true;
        break;
      }
    }
    return {
      value: {
        kind: 'record',
        fields,
        ...(truncated && { truncated: true }),
      },
      truncated,
    };
  }

  if (type.kind === 'opaque') {
    budget.remaining--;
    return { value: { kind: 'unwritten' }, truncated: false };
  }

  const read = memory.readScalarDebug(block, offset, type);
  if (read === undefined || read.kind === 'unwritten') {
    budget.remaining--;
    return { value: { kind: 'unwritten' }, truncated: false };
  }

  if (isPointer(type)) {
    return formatPointerValue(read.value as PointerValue, type, memory, budget, limits, format);
  }

  budget.remaining--;
  return { value: formatScalarValue(read.value, type, limits, format), truncated: false };
}

/** Formats a gdb slice (`arr[0]@count`) reading consecutive elements directly from memory. */
export function formatSliceFromMemory(
  block: Block,
  offset: bigint,
  elementType: Type,
  count: bigint,
  memory: Memory,
  budget: PrintBudget,
  limits: Readonly<Limits>,
  format?: PrintFormat,
): { value: DebugValue; truncated: boolean; error?: DebugError } {
  if (budget.remaining <= 0) {
    return { value: { kind: 'truncated' }, truncated: true };
  }
  const builder = new ArrayRunBuilder();
  const elemSize = sizeOfBig(elementType);
  let truncated = false;
  let error: DebugError | undefined;
  for (let i = 0n; i < count; i++) {
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    const elemOffset = offset + i * elemSize;
    if (!block.alive || elemOffset < 0n || elemOffset + elemSize > BigInt(block.size)) {
      error = debugMemoryErrorToDebugError(
        {
          code: 'ub.out_of_bounds',
          size: block.size,
          offset: elemOffset,
          ...(block.name !== undefined && { name: block.name }),
        },
        limits.text,
      );
      break;
    }
    const elem = formatValueFromMemory(
      block,
      elemOffset,
      elementType,
      memory,
      budget,
      limits,
      format,
    );
    if (elem.value.kind === 'truncated') {
      truncated = true;
      break;
    }
    if (elem.truncated) {
      builder.pushRaw(elem.value);
      truncated = true;
      break;
    }
    builder.push(elem.value);
  }
  builder.flush();
  return {
    value: {
      kind: 'array',
      elements: builder.items,
      ...(truncated && { truncated: true }),
    },
    truncated,
    ...(error !== undefined && { error }),
  };
}

/** Formats an already-evaluated runtime value (including rvalue scalars, pointers, or aggregates). */
export function formatRuntimeValue(
  value: RuntimeValue,
  type: Type,
  memory: Memory,
  budget: PrintBudget,
  limits: Readonly<Limits>,
  format?: PrintFormat,
): FormattedResult {
  if (budget.remaining <= 0) return { value: { kind: 'truncated' }, truncated: true };
  if (type.kind === 'scalar' && type.base === 'void') {
    return { value: { kind: 'void' }, truncated: false };
  }
  if (type.kind === 'function') {
    if (value === undefined || isUnwrittenValue(value)) {
      budget.remaining--;
      return { value: { kind: 'unwritten' }, truncated: false };
    }
    return formatPointerValue(
      value as PointerValue,
      pointerType(type),
      memory,
      budget,
      limits,
      format,
    );
  }
  if (isPointer(type)) {
    if (value === undefined || isUnwrittenValue(value)) {
      budget.remaining--;
      return { value: { kind: 'unwritten' }, truncated: false };
    }
    return formatPointerValue(value as PointerValue, type, memory, budget, limits, format);
  }
  if (type.kind === 'array' || isRecord(type)) {
    if (typeof value === 'object' && value !== null && value.kind === 'aggregate') {
      const cells = value.cells;
      const tempBlock = createEphemeralBlock(cells);
      return formatValueFromMemory(tempBlock, 0n, type, memory, budget, limits, format);
    }
    budget.remaining--;
    return { value: { kind: 'unwritten' }, truncated: false };
  }
  budget.remaining--;
  return { value: formatScalarValue(value, type, limits, format), truncated: false };
}

/** Creates an unrecorded, read-only ephemeral `Block` holding `cells` (never modifies `Memory` state). */
export function createEphemeralBlock(
  cells: readonly RawCell[],
  address = 0n,
  name?: string,
): Block {
  // Reuse the same minimal shape accepted by `Memory.readRawChecked` / `readScalarDebug`.
  return {
    id: -1,
    address,
    size: cells.length,
    kind: 'local',
    readOnly: true,
    defaultInit: false,
    alive: true,
    ...(name !== undefined && { name }),
    kill() {},
    readRaw(offset: number): RawCell {
      return cells[offset] ?? { init: false, byte: 0 };
    },
    writeRaw() {},
  } as unknown as Block;
}

function decodeUnsignedLE(cells: readonly RawCell[]): bigint {
  let raw = 0n;
  for (let i = cells.length - 1; i >= 0; i--) {
    raw = (raw << 8n) | BigInt((cells[i] as RawCell).byte);
  }
  return raw;
}

function formatExamineUnit(
  cells: readonly RawCell[],
  unit: ExamineUnit,
  format: PrintFormat,
): DebugValue {
  for (const cell of cells) {
    if (!cell.init) return { kind: 'unwritten' };
  }
  const size = unitSizeOf(unit);
  const bits = size * 8;
  const raw = decodeUnsignedLE(cells);
  if (format === 'a') {
    return { kind: 'int', text: formatAddress(raw) };
  }
  if (format === 'f') {
    if (size === 4) {
      convView.setUint32(0, Number(raw), true);
      return { kind: 'float', text: formatFloatValue(convView.getFloat32(0, true), true) };
    }
    if (size === 8) {
      convView.setBigUint64(0, raw, true);
      return { kind: 'float', text: formatFloatValue(convView.getFloat64(0, true), false) };
    }
    return formatIntegerWithFormat(raw, bits, false, 'd');
  }
  if (format === 'c') {
    return {
      kind: 'int',
      text: BigInt.asIntN(bits, raw).toString(10),
      charText: formatCharLiteral(Number(raw & 0xffn)),
    };
  }
  return formatIntegerWithFormat(raw, bits, format === 'd', format);
}

export interface ExamineResult {
  readonly lines: readonly ExamineLine[];
  readonly truncated: boolean;
  readonly error?: DebugError;
  readonly nextOffset: bigint;
}

/**
 * Examines memory at `pointer` according to `spec`, consuming `budget` and stopping with an error
 * at block end or on invalid/dead/null pointers (design/debugger.md#commands).
 */
export function examineMemory(
  memory: Memory,
  pointer: PointerValue,
  spec: ExamineSpec,
  budget: PrintBudget,
  limits: Readonly<Limits>,
): ExamineResult {
  const initialError = memory.validateDebugAccess(pointer, 0n, false);
  if (initialError !== undefined) {
    return {
      lines: [],
      truncated: false,
      error: debugMemoryErrorToDebugError(initialError, limits.text),
      nextOffset: pointer.offset,
    };
  }
  const block = pointer.block as Block;
  let offset = pointer.offset;
  let truncated = false;
  let error: DebugError | undefined;

  if (spec.format === 's') {
    const lines: ExamineLine[] = [];
    for (let i = 0; i < spec.count; i++) {
      if (budget.remaining <= 0) {
        truncated = true;
        break;
      }
      if (offset < 0n || offset >= BigInt(block.size)) {
        error = { code: 'end_of_block', args: {} };
        break;
      }
      const lineAddr = formatAddress(block.address + offset);
      const read = readCStringBounded(block, offset, memory, budget);
      if (read.unwrittenAtStart) {
        budget.remaining--;
        lines.push({ address: lineAddr, values: [{ kind: 'unwritten' }] });
        offset += 1n;
        continue;
      }
      if (read.bytesRead === 0 && !read.truncated) budget.remaining--;
      lines.push({
        address: lineAddr,
        values: [
          {
            kind: 'string',
            text: read.text,
            ...(read.truncated && { truncated: true }),
          },
        ],
      });
      if (read.truncated) {
        truncated = true;
        offset += BigInt(read.bytesRead);
        break;
      }
      if (read.terminated) {
        offset += BigInt(read.bytesRead + 1);
      } else if (read.hitUnwritten) {
        offset += BigInt(read.bytesRead);
      } else {
        offset += BigInt(read.bytesRead);
        error = { code: 'end_of_block', args: {} };
        break;
      }
    }
    return {
      lines,
      truncated,
      ...(error !== undefined && { error }),
      nextOffset: offset,
    };
  }

  const size = unitSizeOf(spec.unit);
  const perLine = itemsPerExamineLine(spec.unit);
  const lines: ExamineLine[] = [];
  let lineAddr = '';
  let lineValues: DebugValue[] = [];

  for (let i = 0; i < spec.count; i++) {
    if (budget.remaining <= 0) {
      truncated = true;
      break;
    }
    if (offset < 0n || offset + BigInt(size) > BigInt(block.size)) {
      error = { code: 'end_of_block', args: {} };
      break;
    }
    const cells = memory.readBytesChecked(block, offset, size);
    if (cells === undefined) {
      error = { code: 'end_of_block', args: {} };
      break;
    }
    if (lineValues.length === 0) lineAddr = formatAddress(block.address + offset);
    budget.remaining--;
    lineValues.push(formatExamineUnit(cells, spec.unit, spec.format));
    offset += BigInt(size);
    if (lineValues.length === perLine) {
      lines.push({ address: lineAddr, values: lineValues });
      lineValues = [];
    }
  }
  if (lineValues.length > 0) {
    lines.push({ address: lineAddr, values: lineValues });
  }

  return {
    lines,
    truncated,
    ...(error !== undefined && { error }),
    nextOffset: offset,
  };
}

/**
 * Checks whether two raw cell slices are bit-for-bit equal in initialization state and bytes.
 * Used for watchpoint change detection (handles `NaN` without false positives).
 */
export function rawCellsEqual(a: readonly RawCell[], b: readonly RawCell[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i] as RawCell;
    const cb = b[i] as RawCell;
    if (ca.init !== cb.init) return false;
    if (ca.init && ca.byte !== cb.byte) return false;
  }
  return true;
}

export function scalarSizeOf(type: Type): number {
  return sizeOf(type);
}
