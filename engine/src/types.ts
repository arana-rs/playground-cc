// C11 LP64 scalar, pointer, array, struct, union, and enum types, promotions, usual arithmetic
// conversions, compatibility, and runtime scalar value conversions
// (design/language.md#types, design/libc.md#headers-and-functions).
import { DiagnosticError, type Range } from './diagnostic';
import type { Steps } from './steps';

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

export interface ScalarType {
  readonly kind: 'scalar';
  readonly base: BaseType;
  readonly const?: boolean;
  /** Standard-header typedef name preserved for diagnostics (design/errors.md#format). */
  readonly alias?: string;
}

export interface PointerType {
  readonly kind: 'pointer';
  readonly target: Type;
  readonly const?: boolean;
  readonly alias?: string;
}

export interface ArrayType {
  readonly kind: 'array';
  readonly element: Type;
  readonly length?: bigint;
  readonly const?: boolean;
  readonly alias?: string;
}

export interface OpaqueType {
  readonly kind: 'opaque';
  readonly name: 'FILE';
  readonly const?: boolean;
  readonly alias?: string;
}

export interface MemberInfo {
  readonly name: string;
  readonly type: Type;
  readonly offset: bigint;
}

export interface RecordDef {
  readonly id: number;
  readonly kind: 'struct' | 'union';
  readonly tag?: string;
  complete: boolean;
  members: MemberInfo[];
  size: bigint;
  align: number;
  hasConstMember: boolean;
}

export interface RecordType {
  readonly kind: 'struct' | 'union';
  readonly def: RecordDef;
  readonly const?: boolean;
  readonly alias?: string;
}

export interface EnumeratorInfo {
  readonly name: string;
  readonly value: bigint;
}

export interface EnumDef {
  readonly id: number;
  readonly tag?: string;
  complete: boolean;
  underlying: 'int' | 'unsigned int';
  enumerators: EnumeratorInfo[];
}

export interface EnumType {
  readonly kind: 'enum';
  readonly def: EnumDef;
  readonly const?: boolean;
  readonly alias?: string;
}

export interface FunctionType {
  readonly kind: 'function';
  readonly returns: Type;
  readonly params: readonly Type[];
  readonly variadic: boolean;
  readonly const?: boolean;
  readonly alias?: string;
}

export type Type =
  | ScalarType
  | PointerType
  | ArrayType
  | OpaqueType
  | RecordType
  | EnumType
  | FunctionType;

export type ScalarValue = bigint | number;

export function scalarType(
  base: BaseType,
  options?: { const?: boolean; alias?: string },
): ScalarType {
  return {
    kind: 'scalar',
    base,
    ...(options?.const && { const: true }),
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function pointerType(
  target: Type,
  options?: { const?: boolean; alias?: string },
): PointerType {
  return {
    kind: 'pointer',
    target,
    ...(options?.const && { const: true }),
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function arrayType(
  element: Type,
  length?: bigint,
  options?: { const?: boolean; alias?: string },
): ArrayType {
  return {
    kind: 'array',
    element,
    ...(length !== undefined && { length }),
    ...(options?.const && { const: true }),
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function recordType(
  def: RecordDef,
  options?: { const?: boolean; alias?: string },
): RecordType {
  return {
    kind: def.kind,
    def,
    ...(options?.const && { const: true }),
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function enumType(def: EnumDef, options?: { const?: boolean; alias?: string }): EnumType {
  return {
    kind: 'enum',
    def,
    ...(options?.const && { const: true }),
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function functionType(
  returns: Type,
  params: readonly Type[],
  variadic = false,
  options?: { alias?: string },
): FunctionType {
  return {
    kind: 'function',
    returns,
    params,
    variadic,
    ...(options?.alias !== undefined && { alias: options.alias }),
  };
}

export function withAlias<T extends Type>(type: T, alias: string): T {
  return { ...type, alias };
}

/** Strips only the outer typedef `alias`, preserving qualifiers and any nested aliases. */
export function unwrapOuterAlias<T extends Type>(type: T): T {
  if (type.alias === undefined) return type;
  const copy = { ...type };
  delete (copy as { alias?: string }).alias;
  return copy;
}

export const VOID_TYPE: ScalarType = scalarType('void');
export const BOOL_TYPE: ScalarType = scalarType('_Bool');
export const CHAR_TYPE: ScalarType = scalarType('char');
export const SIGNED_CHAR_TYPE: ScalarType = scalarType('signed char');
export const UNSIGNED_CHAR_TYPE: ScalarType = scalarType('unsigned char');
export const INT_TYPE: ScalarType = scalarType('int');
export const UNSIGNED_INT_TYPE: ScalarType = scalarType('unsigned int');
export const LONG_TYPE: ScalarType = scalarType('long');
export const UNSIGNED_LONG_TYPE: ScalarType = scalarType('unsigned long');
export const LONG_LONG_TYPE: ScalarType = scalarType('long long');
export const UNSIGNED_LONG_LONG_TYPE: ScalarType = scalarType('unsigned long long');
export const FLOAT_TYPE: ScalarType = scalarType('float');
export const DOUBLE_TYPE: ScalarType = scalarType('double');
export const SIZE_T_TYPE: ScalarType = scalarType('unsigned long', { alias: 'size_t' });
export const PTRDIFF_T_TYPE: ScalarType = scalarType('long', { alias: 'ptrdiff_t' });
export const TIME_T_TYPE: ScalarType = scalarType('long', { alias: 'time_t' });
export const CLOCK_T_TYPE: ScalarType = scalarType('long', { alias: 'clock_t' });

export const CHAR_PTR_TYPE: PointerType = pointerType(CHAR_TYPE);
export const CONST_CHAR_PTR_TYPE: PointerType = pointerType(scalarType('char', { const: true }));
export const VOID_PTR_TYPE: PointerType = pointerType(VOID_TYPE);
export const CONST_VOID_PTR_TYPE: PointerType = pointerType(scalarType('void', { const: true }));
export const FILE_TYPE: OpaqueType = { kind: 'opaque', name: 'FILE' };
export const FILE_PTR_TYPE: PointerType = pointerType(FILE_TYPE);

export const POINTER_SIZE = 8;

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

function scalarAliases(defs: Readonly<Record<string, BaseType>>): Record<string, ScalarType> {
  const out: Record<string, ScalarType> = {};
  for (const [alias, base] of Object.entries(defs)) {
    out[alias] = scalarType(base, { alias });
  }
  return out;
}

/** Standard typedefs provided by each header (x86-64 Linux LP64). */
export const HEADER_TYPES: ReadonlyMap<string, Readonly<Record<string, Type>>> = new Map<
  string,
  Readonly<Record<string, Type>>
>([
  ['stdio.h', { size_t: SIZE_T_TYPE, FILE: FILE_TYPE }],
  ['stdlib.h', scalarAliases({ size_t: 'unsigned long', wchar_t: 'int' })],
  ['stddef.h', scalarAliases({ size_t: 'unsigned long', ptrdiff_t: 'long', wchar_t: 'int' })],
  ['string.h', scalarAliases({ size_t: 'unsigned long' })],
  ['time.h', { time_t: TIME_T_TYPE, clock_t: CLOCK_T_TYPE, size_t: SIZE_T_TYPE }],
  [
    'stdint.h',
    scalarAliases({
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
    }),
  ],
]);

export function isVoid(type: Type): type is ScalarType & { base: 'void' } {
  return type.kind === 'scalar' && type.base === 'void';
}

export function isFloating(type: Type): type is ScalarType & { base: 'float' | 'double' } {
  return type.kind === 'scalar' && (type.base === 'float' || type.base === 'double');
}

export function isRecord(type: Type): type is RecordType {
  return type.kind === 'struct' || type.kind === 'union';
}

export function isEnum(type: Type): type is EnumType {
  return type.kind === 'enum';
}

export function isInteger(type: Type): type is (ScalarType & { base: IntegerBaseType }) | EnumType {
  return (
    type.kind === 'enum' || (type.kind === 'scalar' && type.base !== 'void' && !isFloating(type))
  );
}

export function integerBase(
  type: (ScalarType & { base: IntegerBaseType }) | EnumType,
): IntegerBaseType {
  return type.kind === 'enum' ? type.def.underlying : type.base;
}

export function isArithmetic(
  type: Type,
): type is (ScalarType & { base: Exclude<BaseType, 'void'> }) | EnumType {
  return type.kind === 'enum' || (type.kind === 'scalar' && type.base !== 'void');
}

export function isPointer(type: Type): type is PointerType {
  return type.kind === 'pointer';
}

export function isArray(type: Type): type is ArrayType {
  return type.kind === 'array';
}

export function isOpaque(type: Type): type is OpaqueType {
  return type.kind === 'opaque';
}

export function isFunction(type: Type): type is FunctionType {
  return type.kind === 'function';
}

export function isFunctionPointer(type: Type): type is PointerType & { target: FunctionType } {
  return type.kind === 'pointer' && type.target.kind === 'function';
}

export function isObjectPointer(type: Type): type is PointerType {
  return type.kind === 'pointer' && type.target.kind !== 'function';
}

export function isScalar(type: Type): boolean {
  return isArithmetic(type) || isPointer(type);
}

export function isAggregate(type: Type): type is RecordType | ArrayType {
  return isRecord(type) || type.kind === 'array';
}

export function isVoidPointer(type: Type): boolean {
  return type.kind === 'pointer' && isVoid(type.target);
}

export function isCharType(type: Type): boolean {
  return (
    type.kind === 'scalar' &&
    (type.base === 'char' || type.base === 'signed char' || type.base === 'unsigned char')
  );
}

export function isComplete(type: Type): boolean {
  if (type.kind === 'scalar') return type.base !== 'void';
  if (type.kind === 'pointer') return true;
  if (type.kind === 'opaque' || type.kind === 'function') return false;
  if (type.kind === 'array') return type.length !== undefined && isComplete(type.element);
  return type.def.complete;
}

/** Whether objects declared directly with this type reside in read-only storage (`const`). */
export function isConstType(type: Type): boolean {
  if (type.kind === 'array') return Boolean(type.const) || isConstType(type.element);
  return Boolean(type.const);
}

/** Whether modifying a value of this type violates `const` at compile time (`const` members included). */
export function containsConst(type: Type): boolean {
  if (type.kind === 'array') return Boolean(type.const) || containsConst(type.element);
  if (isRecord(type)) return Boolean(type.const) || type.def.hasConstMember;
  return Boolean(type.const);
}

export function isSigned(base: BaseType): boolean {
  if (base === 'float' || base === 'double') return true;
  if (base === 'void') return false;
  return INTEGER_INFO[base].signed;
}

/** Exact byte size as `bigint`, never overflowing. Returns `0n` for void, opaque, or incomplete types. */
export function sizeOfBig(type: Type): bigint {
  if (type.kind === 'pointer') return BigInt(POINTER_SIZE);
  if (type.kind === 'array') {
    if (type.length === undefined) return 0n;
    return type.length * sizeOfBig(type.element);
  }
  if (isRecord(type)) return type.def.complete ? type.def.size : 0n;
  if (type.kind === 'enum') return 4n;
  if (type.kind === 'opaque' || type.kind === 'function') return 0n;
  if (type.base === 'void') return 0n;
  if (type.base === 'float') return 4n;
  if (type.base === 'double') return 8n;
  return BigInt(INTEGER_INFO[type.base].size);
}

export function sizeOf(type: Type): number {
  return Number(sizeOfBig(type));
}

export function alignOf(type: Type): number {
  // System V x86-64 ABI: scalars align to their size; arrays to their element; records to max member.
  if (type.kind === 'array') return alignOf(type.element);
  if (type.kind === 'pointer') return POINTER_SIZE;
  if (isRecord(type)) return type.def.complete ? type.def.align : 0;
  if (type.kind === 'enum') return 4;
  if (type.kind === 'function') return 0;
  return sizeOf(type);
}

export function typeDepth(type: Type): number {
  if (type.kind === 'pointer') return 1 + typeDepth(type.target);
  if (type.kind === 'array') return 1 + typeDepth(type.element);
  if (type.kind === 'function') {
    let maxChild = typeDepth(type.returns);
    for (const param of type.params) {
      const depth = typeDepth(param);
      if (depth > maxChild) maxChild = depth;
    }
    return 1 + maxChild;
  }
  return 1;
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

export function unqualify<T extends Type>(type: T): T {
  if (!type.const) return type;
  const copy = { ...type };
  delete (copy as { const?: boolean }).const;
  return copy;
}

export function qualifyConst(type: Type): Type {
  if (type.kind === 'function') return type;
  if (type.kind === 'array') {
    // C11 6.7.3p9: qualifying an array type qualifies its element type instead.
    return {
      kind: 'array',
      element: qualifyConst(type.element),
      ...(type.length !== undefined && { length: type.length }),
    };
  }
  return { ...type, const: true };
}

export function decay(type: Type): Type {
  if (type.kind === 'array') return pointerType(type.element);
  if (type.kind === 'function') return pointerType(type);
  return unqualify(type);
}

export function adjustParam(type: Type): Type {
  if (type.kind === 'array') return pointerType(type.element);
  if (type.kind === 'function') return pointerType(type);
  return unqualify(type);
}

function chargeTypeStep(steps: Steps | undefined, range: Range | undefined): void {
  if (steps !== undefined && range !== undefined) steps.charge(1, range);
}

export function sameType(
  a: Type,
  b: Type,
  checkConst = true,
  steps?: Steps,
  range?: Range,
): boolean {
  chargeTypeStep(steps, range);
  if (a.kind !== b.kind) return false;
  if (checkConst && Boolean(a.const) !== Boolean(b.const)) return false;
  if (a.kind === 'scalar' && b.kind === 'scalar') return a.base === b.base;
  if (a.kind === 'opaque' && b.kind === 'opaque') return a.name === b.name;
  if (isRecord(a) && isRecord(b)) return a.def.id === b.def.id;
  if (a.kind === 'enum' && b.kind === 'enum') return a.def.id === b.def.id;
  if (a.kind === 'pointer' && b.kind === 'pointer') {
    return sameType(a.target, b.target, true, steps, range);
  }
  if (a.kind === 'array' && b.kind === 'array') {
    return a.length === b.length && sameType(a.element, b.element, true, steps, range);
  }
  if (a.kind === 'function' && b.kind === 'function') {
    return (
      a.variadic === b.variadic &&
      a.params.length === b.params.length &&
      sameType(a.returns, b.returns, false, steps, range) &&
      a.params.every((param, i) => sameType(param, b.params[i] as Type, false, steps, range))
    );
  }
  return false;
}

/** C11 6.2.7 type compatibility, including incomplete arrays and enums with their underlying int type. */
export function compatibleTypes(
  a: Type,
  b: Type,
  checkConst = true,
  steps?: Steps,
  range?: Range,
  crossTU = false,
  seen?: Set<string>,
): boolean {
  chargeTypeStep(steps, range);
  if (checkConst && Boolean(a.const) !== Boolean(b.const)) return false;
  if (a.kind === 'enum' && b.kind === 'scalar') {
    return a.def.complete && b.base === a.def.underlying;
  }
  if (a.kind === 'scalar' && b.kind === 'enum') {
    return b.def.complete && a.base === b.def.underlying;
  }
  if (a.kind !== b.kind) return false;
  if (a.kind === 'scalar' && b.kind === 'scalar') return a.base === b.base;
  if (a.kind === 'opaque' && b.kind === 'opaque') return a.name === b.name;
  if (isRecord(a) && isRecord(b)) {
    if (a.def.id === b.def.id) return true;
    if (!crossTU) return false;
    if (a.def.tag !== b.def.tag) return false;
    if (!a.def.complete || !b.def.complete) return true;
    const key = `${a.def.id}:${b.def.id}`;
    const visited = seen ?? new Set<string>();
    if (visited.has(key)) return true;
    if (a.def.members.length !== b.def.members.length) return false;
    visited.add(key);
    for (let i = 0; i < a.def.members.length; i++) {
      const ma = a.def.members[i] as MemberInfo;
      const mb = b.def.members[i] as MemberInfo;
      if (ma.name !== mb.name) return false;
      if (!compatibleTypes(ma.type, mb.type, true, steps, range, true, visited)) return false;
    }
    return true;
  }
  if (a.kind === 'enum' && b.kind === 'enum') {
    if (a.def.id === b.def.id) return true;
    if (!crossTU) return false;
    if (a.def.tag !== b.def.tag) return false;
    if (!a.def.complete || !b.def.complete) return true;
    if (a.def.underlying !== b.def.underlying) return false;
    if (a.def.enumerators.length !== b.def.enumerators.length) return false;
    for (let i = 0; i < a.def.enumerators.length; i++) {
      const ea = a.def.enumerators[i] as EnumeratorInfo;
      const eb = b.def.enumerators[i] as EnumeratorInfo;
      if (ea.name !== eb.name || ea.value !== eb.value) return false;
    }
    return true;
  }
  if (a.kind === 'pointer' && b.kind === 'pointer') {
    return compatibleTypes(a.target, b.target, true, steps, range, crossTU, seen);
  }
  if (a.kind === 'array' && b.kind === 'array') {
    if (a.length !== undefined && b.length !== undefined && a.length !== b.length) return false;
    return compatibleTypes(a.element, b.element, true, steps, range, crossTU, seen);
  }
  if (a.kind === 'function' && b.kind === 'function') {
    return (
      a.variadic === b.variadic &&
      a.params.length === b.params.length &&
      compatibleTypes(a.returns, b.returns, false, steps, range, crossTU, seen) &&
      a.params.every((param, i) =>
        compatibleTypes(param, b.params[i] as Type, false, steps, range, crossTU, seen),
      )
    );
  }
  return false;
}

/** Combines two compatible types (completing array lengths) per C11 6.2.7. */
export function compositeType(
  a: Type,
  b: Type,
  steps?: Steps,
  range?: Range,
  crossTU = false,
  seen?: Set<string>,
): Type | undefined {
  chargeTypeStep(steps, range);
  if (Boolean(a.const) !== Boolean(b.const)) return undefined;
  if (a.kind === 'enum' && b.kind === 'scalar') {
    return a.def.complete && b.base === a.def.underlying ? a : undefined;
  }
  if (a.kind === 'scalar' && b.kind === 'enum') {
    return b.def.complete && a.base === b.def.underlying ? b : undefined;
  }
  if (a.kind !== b.kind) return undefined;
  if (a.kind === 'scalar' && b.kind === 'scalar') {
    if (a.base !== b.base) return undefined;
    return a.alias !== undefined ? a : b;
  }
  if (a.kind === 'opaque' && b.kind === 'opaque') {
    if (a.name !== b.name) return undefined;
    return a.alias !== undefined ? a : b;
  }
  if (isRecord(a) && isRecord(b)) {
    if (a.def.id === b.def.id) return a.alias !== undefined ? a : b;
    if (!crossTU) return undefined;
    if (!compatibleTypes(a, b, true, steps, range, true, seen)) return undefined;
    if (!a.def.complete && b.def.complete) {
      return b.alias !== undefined || a.alias === undefined ? b : withAlias(b, a.alias);
    }
    if (a.def.complete && !b.def.complete) {
      return a.alias !== undefined || b.alias === undefined ? a : withAlias(a, b.alias);
    }
    return a.alias !== undefined ? a : b;
  }
  if (a.kind === 'enum' && b.kind === 'enum') {
    if (a.def.id === b.def.id) return a.alias !== undefined ? a : b;
    if (!crossTU) return undefined;
    if (!compatibleTypes(a, b, true, steps, range, true, seen)) return undefined;
    if (!a.def.complete && b.def.complete) {
      return b.alias !== undefined || a.alias === undefined ? b : withAlias(b, a.alias);
    }
    if (a.def.complete && !b.def.complete) {
      return a.alias !== undefined || b.alias === undefined ? a : withAlias(a, b.alias);
    }
    return a.alias !== undefined ? a : b;
  }
  if (a.kind === 'pointer' && b.kind === 'pointer') {
    const target = compositeType(a.target, b.target, steps, range, crossTU, seen);
    if (target === undefined) return undefined;
    return pointerType(target, {
      ...(a.const && { const: true }),
      ...(a.alias !== undefined ? { alias: a.alias } : b.alias !== undefined && { alias: b.alias }),
    });
  }
  if (a.kind === 'array' && b.kind === 'array') {
    if (a.length !== undefined && b.length !== undefined && a.length !== b.length) return undefined;
    const element = compositeType(a.element, b.element, steps, range, crossTU, seen);
    if (element === undefined) return undefined;
    const length = a.length ?? b.length;
    return arrayType(element, length, {
      ...(a.const && { const: true }),
      ...(a.alias !== undefined ? { alias: a.alias } : b.alias !== undefined && { alias: b.alias }),
    });
  }
  if (a.kind === 'function' && b.kind === 'function') {
    if (a.variadic !== b.variadic || a.params.length !== b.params.length) return undefined;
    const returns = compositeType(
      unqualify(a.returns),
      unqualify(b.returns),
      steps,
      range,
      crossTU,
      seen,
    );
    if (returns === undefined) return undefined;
    const params: Type[] = [];
    for (let i = 0; i < a.params.length; i++) {
      const merged = compositeType(
        unqualify(a.params[i] as Type),
        unqualify(b.params[i] as Type),
        steps,
        range,
        crossTU,
        seen,
      );
      if (merged === undefined) return undefined;
      params.push(merged);
    }
    return functionType(returns, params, a.variadic, {
      ...(a.alias !== undefined ? { alias: a.alias } : b.alias !== undefined && { alias: b.alias }),
    });
  }
  return undefined;
}

function formatLeafName(type: Type): string | undefined {
  if (type.alias !== undefined) return type.alias;
  if (type.kind === 'scalar') return type.base;
  if (type.kind === 'opaque') return type.name;
  if (isRecord(type)) return `${type.kind} ${type.def.tag ?? '<anonymous>'}`;
  if (type.kind === 'enum') return `enum ${type.def.tag ?? '<anonymous>'}`;
  return undefined;
}

/** Formats a C type like GCC diagnostics, preserving typedef aliases and declarator syntax. */
export function formatType(type: Type): string {
  let inner = '';
  let parens = false;
  let cur: Type = type;
  for (;;) {
    const leaf = formatLeafName(cur);
    if (leaf !== undefined) {
      const base = cur.const ? `const ${leaf}` : leaf;
      if (inner === '') return base;
      return inner.startsWith('[') ? `${base}${inner}` : `${base} ${inner}`;
    }
    if (cur.kind === 'pointer') {
      const ptr = cur.const ? '* const' : '*';
      if (inner === '') inner = ptr;
      else if (cur.const) inner = `${ptr} ${inner}`;
      else inner = `*${inner}`;
      parens = true;
      cur = cur.target;
    } else if (cur.kind === 'array') {
      const sub = cur.length === undefined ? '[]' : `[${cur.length}]`;
      inner = parens ? `(${inner})${sub}` : `${inner}${sub}`;
      parens = false;
      cur = cur.element;
    } else if (cur.kind === 'function') {
      const paramText =
        cur.params.length === 0
          ? 'void'
          : cur.params.map((p) => formatType(p)).join(', ') + (cur.variadic ? ', ...' : '');
      const call = `(${paramText})`;
      inner = parens ? `(${inner})${call}` : `${inner}${call}`;
      parens = false;
      cur = cur.returns;
    } else {
      throw new Error(`unexpected type kind: ${(cur as { kind: string }).kind}`);
    }
  }
}

/** C11 6.3.1.1p2 integer promotions. */
export function integerPromote(type: Type): Type {
  if (!isInteger(type)) return unqualify(type);
  const base = integerBase(type);
  if (INTEGER_INFO[base].rank < INTEGER_INFO.int.rank) return INT_TYPE;
  return type.kind === 'enum' ? scalarType(base) : unqualify(type);
}

/** C11 6.3.1.8 usual arithmetic conversions on LP64. */
export function usualArithmetic(a: Type, b: Type): Type {
  if (!isArithmetic(a) || !isArithmetic(b)) return INT_TYPE;
  if (a.kind === 'scalar' && a.base === 'double') return DOUBLE_TYPE;
  if (b.kind === 'scalar' && b.base === 'double') return DOUBLE_TYPE;
  if ((a.kind === 'scalar' && a.base === 'float') || (b.kind === 'scalar' && b.base === 'float')) {
    return FLOAT_TYPE;
  }
  const left = integerPromote(a) as ScalarType & { base: IntegerBaseType };
  const right = integerPromote(b) as ScalarType & { base: IntegerBaseType };
  if (left.base === right.base) return scalarType(left.base);
  const lInfo = INTEGER_INFO[left.base];
  const rInfo = INTEGER_INFO[right.base];
  if (lInfo.signed === rInfo.signed) {
    return scalarType(lInfo.rank >= rInfo.rank ? left.base : right.base);
  }
  const [signedBase, sInfo, unsignedBase, uInfo] = lInfo.signed
    ? [left.base, lInfo, right.base, rInfo]
    : [right.base, rInfo, left.base, lInfo];
  if (uInfo.rank >= sInfo.rank) return scalarType(unsignedBase);
  if (sInfo.bits > uInfo.bits) return scalarType(signedBase);
  return scalarType(sInfo.unsigned);
}

/** C11 6.5.2.2p6 default argument promotions for variadic calls. */
export function defaultPromote(type: Type): Type {
  if (type.kind === 'scalar' && type.base === 'float') return DOUBLE_TYPE;
  return integerPromote(type);
}

/**
 * C11 6.5.16.1p1 pointer assignment compatibility (for `=`, argument passing, initializers,
 * and `return`). `from` is expected to be decayed already.
 */
export function canAssignPointer(
  to: PointerType,
  from: Type,
  isNullConstant: boolean,
  steps?: Steps,
  range?: Range,
  crossTU = false,
): boolean {
  if (isNullConstant) return true;
  if (from.kind !== 'pointer') return false;
  if (isFunction(to.target) || isFunction(from.target)) {
    return (
      isFunction(to.target) &&
      isFunction(from.target) &&
      compatibleTypes(to.target, from.target, false, steps, range, crossTU)
    );
  }
  if (from.target.const && !to.target.const) return false;
  if (isVoid(to.target) || isVoid(from.target)) return true;
  return compatibleTypes(unqualify(to.target), unqualify(from.target), true, steps, range, crossTU);
}

/** C11 6.5.9p2 equality comparison (`==`, `!=`) between pointers or a pointer and null constant. */
export function canCompareEqualityPointers(
  a: Type,
  aNull: boolean,
  b: Type,
  bNull: boolean,
  steps?: Steps,
  range?: Range,
  crossTU = false,
): boolean {
  if (a.kind === 'pointer' && bNull) return true;
  if (b.kind === 'pointer' && aNull) return true;
  if (a.kind !== 'pointer' || b.kind !== 'pointer') return false;
  if (isFunction(a.target) || isFunction(b.target)) {
    return (
      isFunction(a.target) &&
      isFunction(b.target) &&
      compatibleTypes(a.target, b.target, false, steps, range, crossTU)
    );
  }
  if (isVoid(a.target) || isVoid(b.target)) return true;
  return compatibleTypes(unqualify(a.target), unqualify(b.target), true, steps, range, crossTU);
}

/** C11 6.5.8p2 relational comparison (`<`, `<=`, `>`, `>=`) between compatible object pointers. */
export function canCompareRelationalPointers(
  a: Type,
  b: Type,
  steps?: Steps,
  range?: Range,
  crossTU = false,
): boolean {
  if (a.kind !== 'pointer' || b.kind !== 'pointer') return false;
  if (isFunction(a.target) || isFunction(b.target)) return false;
  if (isVoid(a.target) || isVoid(b.target)) return false;
  return compatibleTypes(unqualify(a.target), unqualify(b.target), true, steps, range, crossTU);
}

/** C11 6.5.6p3 pointer subtraction (`p - q`) between compatible complete object pointers. */
export function canSubtractPointers(
  a: Type,
  b: Type,
  steps?: Steps,
  range?: Range,
  crossTU = false,
): boolean {
  if (a.kind !== 'pointer' || b.kind !== 'pointer') return false;
  if (!isComplete(a.target) || !isComplete(b.target)) return false;
  return compatibleTypes(unqualify(a.target), unqualify(b.target), true, steps, range, crossTU);
}

/** C11 6.5.15p6 composite pointer result type for `?:`, or undefined if incompatible. */
export function commonPointerType(
  a: Type,
  aNull: boolean,
  b: Type,
  bNull: boolean,
  steps?: Steps,
  range?: Range,
  crossTU = false,
): PointerType | undefined {
  if (a.kind === 'pointer' && bNull) return unqualify(a);
  if (b.kind === 'pointer' && aNull) return unqualify(b);
  if (a.kind !== 'pointer' || b.kind !== 'pointer') return undefined;
  if (isFunction(a.target) || isFunction(b.target)) {
    if (!isFunction(a.target) || !isFunction(b.target)) return undefined;
    const fn = compositeType(a.target, b.target, steps, range, crossTU);
    return fn !== undefined ? pointerType(fn) : undefined;
  }
  const bothConst = Boolean(a.target.const || b.target.const);
  if (isVoid(a.target) || isVoid(b.target)) {
    return pointerType(bothConst ? scalarType('void', { const: true }) : VOID_TYPE);
  }
  const baseTarget = compositeType(unqualify(a.target), unqualify(b.target), steps, range, crossTU);
  if (baseTarget === undefined) return undefined;
  return pointerType(bothConst ? qualifyConst(baseTarget) : baseTarget);
}

/** Checks whether `(to) from` is valid in C11 / the subset (`integer_to_pointer` for non-null int→ptr). */
export function canCast(
  from: Type,
  to: Type,
  isNullConstant: boolean,
): 'ok' | 'integer_to_pointer' | 'incompatible' {
  if (isVoid(to)) return 'ok';
  if (!isScalar(from) || !isScalar(to)) return 'incompatible';
  if (isPointer(to)) {
    if (isNullConstant) return 'ok';
    if (isPointer(from)) {
      return isFunction(to.target) === isFunction(from.target) ? 'ok' : 'incompatible';
    }
    if (isInteger(from)) return 'integer_to_pointer';
    return 'incompatible';
  }
  if (isPointer(from)) return isInteger(to) ? 'ok' : 'incompatible';
  return 'ok';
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

/** Converts a runtime scalar arithmetic value from `from` to `to`, checking UB for float->int overflow. */
export function convertValue(
  value: ScalarValue,
  _from: Type,
  to: Type,
  range: Range,
): ScalarValue | undefined {
  if (to.kind !== 'scalar' && to.kind !== 'enum') return value;
  const targetBase = to.kind === 'enum' ? to.def.underlying : to.base;
  if (targetBase === 'void') return undefined;
  if (targetBase === '_Bool') {
    return (typeof value === 'bigint' ? value !== 0n : value !== 0) ? 1n : 0n;
  }
  if (targetBase === 'double') return typeof value === 'bigint' ? Number(value) : value;
  if (targetBase === 'float') {
    return typeof value === 'bigint' ? bigintToFloat(value) : Math.fround(value);
  }
  const target = targetBase as IntegerBaseType;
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
