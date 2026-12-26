import { describe, expect, it } from 'vitest';
import { DiagnosticError, type Range } from '../../src/diagnostic';
import {
  adjustParam,
  alignOf,
  arrayType,
  BOOL_TYPE,
  bigintToFloat,
  CHAR_PTR_TYPE,
  CHAR_TYPE,
  CONST_CHAR_PTR_TYPE,
  CONST_VOID_PTR_TYPE,
  canAssignPointer,
  canCast,
  canCompareEqualityPointers,
  canCompareRelationalPointers,
  canSubtractPointers,
  commonPointerType,
  compatibleTypes,
  compositeType,
  containsConst,
  convertValue,
  DOUBLE_TYPE,
  decay,
  defaultPromote,
  enumType,
  FLOAT_TYPE,
  formatType,
  functionType,
  INT_TYPE,
  integerPromote,
  isConstType,
  LONG_LONG_TYPE,
  LONG_TYPE,
  pointerType,
  qualifyConst,
  type RecordDef,
  recordType,
  SIZE_T_TYPE,
  sameType,
  scalarType,
  sizeOf,
  sizeOfBig,
  typeDepth,
  UNSIGNED_INT_TYPE,
  UNSIGNED_LONG_LONG_TYPE,
  UNSIGNED_LONG_TYPE,
  unqualify,
  usualArithmetic,
  VOID_PTR_TYPE,
  VOID_TYPE,
  withAlias,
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
    expect(sizeOf(scalarType('short'))).toBe(2);
    expect(sizeOf(INT_TYPE)).toBe(4);
    expect(sizeOf(LONG_TYPE)).toBe(8);
    expect(sizeOf(LONG_LONG_TYPE)).toBe(8);
    expect(sizeOf(FLOAT_TYPE)).toBe(4);
    expect(sizeOf(DOUBLE_TYPE)).toBe(8);
    expect(sizeOf(CHAR_PTR_TYPE)).toBe(8);
    expect(sizeOf(arrayType(INT_TYPE, 5n))).toBe(20);
    expect(sizeOfBig(arrayType(CHAR_TYPE, 1n << 40n))).toBe(1n << 40n);
    expect(alignOf(arrayType(INT_TYPE, 5n))).toBe(4);
    expect(alignOf(CHAR_PTR_TYPE)).toBe(8);

    expect(integerPromote(scalarType('unsigned short'))).toEqual(INT_TYPE);
    expect(integerPromote(scalarType('int', { alias: 'int32_t' })).alias).toBe('int32_t');
    expect(defaultPromote(FLOAT_TYPE)).toEqual(DOUBLE_TYPE);
    expect(defaultPromote(CHAR_TYPE)).toEqual(INT_TYPE);
  });

  it('implements C11 LP64 usual arithmetic conversions', () => {
    expect(usualArithmetic(UNSIGNED_INT_TYPE, LONG_TYPE)).toEqual(LONG_TYPE);
    expect(usualArithmetic(UNSIGNED_LONG_TYPE, LONG_LONG_TYPE)).toEqual(UNSIGNED_LONG_LONG_TYPE);
    expect(usualArithmetic(UNSIGNED_INT_TYPE, INT_TYPE)).toEqual(UNSIGNED_INT_TYPE);
    expect(usualArithmetic(FLOAT_TYPE, LONG_LONG_TYPE)).toEqual(FLOAT_TYPE);
    expect(usualArithmetic(FLOAT_TYPE, DOUBLE_TYPE)).toEqual(DOUBLE_TYPE);
    expect(usualArithmetic(CHAR_TYPE, scalarType('unsigned short'))).toEqual(INT_TYPE);
  });

  it('distinguishes distinct types and formats pointers, arrays, and aliases', () => {
    expect(sameType(CHAR_TYPE, scalarType('signed char'))).toBe(false);
    expect(sameType(LONG_TYPE, LONG_LONG_TYPE)).toBe(false);
    expect(sameType(INT_TYPE, scalarType('int', { alias: 'int32_t' }))).toBe(true);
    expect(sameType(INT_TYPE, scalarType('int', { const: true }), true)).toBe(false);
    expect(sameType(INT_TYPE, scalarType('int', { const: true }), false)).toBe(true);
    expect(formatType(scalarType('unsigned long', { alias: 'size_t', const: true }))).toBe(
      'const size_t',
    );
    expect(formatType(unqualify(scalarType('int', { alias: 'int32_t', const: true })))).toBe(
      'int32_t',
    );

    expect(formatType(CHAR_PTR_TYPE)).toBe('char *');
    expect(formatType(CONST_CHAR_PTR_TYPE)).toBe('const char *');
    expect(formatType(pointerType(INT_TYPE, { const: true }))).toBe('int * const');
    expect(formatType(pointerType(pointerType(INT_TYPE, { const: true })))).toBe('int * const *');
    expect(formatType(arrayType(INT_TYPE, 3n))).toBe('int[3]');
    expect(formatType(arrayType(arrayType(INT_TYPE, 3n), 2n))).toBe('int[2][3]');
    expect(formatType(arrayType(INT_TYPE))).toBe('int[]');
    expect(formatType(pointerType(arrayType(INT_TYPE, 3n)))).toBe('int (*)[3]');
    expect(formatType(arrayType(CHAR_PTR_TYPE, 2n))).toBe('char *[2]');
    expect(formatType(pointerType(arrayType(INT_TYPE, 3n), { const: true }))).toBe(
      'int (* const)[3]',
    );
    expect(formatType(SIZE_T_TYPE)).toBe('size_t');
    expect(typeDepth(pointerType(arrayType(INT_TYPE, 3n)))).toBe(3);
  });

  it('implements array decay, parameter adjustment, compatibility, and pointer rules', () => {
    const arr = arrayType(INT_TYPE, 4n);
    const constArr = qualifyConst(arr);
    expect(formatType(constArr)).toBe('const int[4]');
    expect(formatType(decay(constArr))).toBe('const int *');
    expect(formatType(adjustParam(arrayType(arrayType(INT_TYPE, 3n))))).toBe('int (*)[3]');

    const incomplete = arrayType(INT_TYPE);
    expect(sameType(arr, incomplete)).toBe(false);
    expect(compatibleTypes(arr, incomplete)).toBe(true);
    expect(compositeType(incomplete, arr)).toEqual(arr);

    expect(canAssignPointer(CONST_CHAR_PTR_TYPE, CHAR_PTR_TYPE, false)).toBe(true);
    expect(canAssignPointer(CHAR_PTR_TYPE, CONST_CHAR_PTR_TYPE, false)).toBe(false);
    expect(canAssignPointer(VOID_PTR_TYPE, CHAR_PTR_TYPE, false)).toBe(true);
    expect(canAssignPointer(CHAR_PTR_TYPE, CONST_VOID_PTR_TYPE, false)).toBe(false);
    expect(
      canAssignPointer(pointerType(CONST_CHAR_PTR_TYPE), pointerType(CHAR_PTR_TYPE), false),
    ).toBe(false);
    expect(canAssignPointer(pointerType(INT_TYPE), INT_TYPE, true)).toBe(true);

    expect(canCompareEqualityPointers(VOID_PTR_TYPE, false, CHAR_PTR_TYPE, false)).toBe(true);
    expect(canCompareRelationalPointers(VOID_PTR_TYPE, CHAR_PTR_TYPE)).toBe(false);
    expect(canCompareRelationalPointers(CONST_CHAR_PTR_TYPE, CHAR_PTR_TYPE)).toBe(true);
    expect(canSubtractPointers(pointerType(VOID_TYPE), pointerType(VOID_TYPE))).toBe(false);
    expect(canSubtractPointers(CONST_CHAR_PTR_TYPE, CHAR_PTR_TYPE)).toBe(true);
    const same = commonPointerType(CHAR_PTR_TYPE, false, CONST_CHAR_PTR_TYPE, false);
    const mixed = commonPointerType(CHAR_PTR_TYPE, false, CONST_VOID_PTR_TYPE, false);
    expect(same && formatType(same)).toBe('const char *');
    expect(mixed && formatType(mixed)).toBe('const void *');
    expect(canCast(INT_TYPE, VOID_PTR_TYPE, false)).toBe('integer_to_pointer');
    expect(canCast(INT_TYPE, VOID_PTR_TYPE, true)).toBe('ok');
    expect(canCast(DOUBLE_TYPE, VOID_PTR_TYPE, false)).toBe('incompatible');
    expect(canCast(VOID_PTR_TYPE, LONG_TYPE, false)).toBe('ok');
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

  it('handles struct, union, enum, and user typedefs without cycles', () => {
    const nodeDef: RecordDef = {
      id: 1,
      kind: 'struct',
      tag: 'Node',
      complete: true,
      members: [],
      size: 16n,
      align: 8,
      hasConstMember: false,
    };
    const nodeStruct = recordType(nodeDef);
    nodeDef.members = [
      { name: 'val', type: INT_TYPE, offset: 0n },
      { name: 'next', type: pointerType(nodeStruct), offset: 8n },
    ];
    expect(sizeOf(nodeStruct)).toBe(16);
    expect(alignOf(nodeStruct)).toBe(8);
    expect(typeDepth(pointerType(nodeStruct))).toBe(2);
    expect(sameType(nodeStruct, nodeStruct)).toBe(true);
    expect(formatType(nodeStruct)).toBe('struct Node');
    expect(formatType(qualifyConst(withAlias(nodeStruct, 'Node')))).toBe('const Node');
    expect(formatType(withAlias(pointerType(INT_TYPE), 'IntPtr'))).toBe('IntPtr');
    expect(formatType(pointerType(qualifyConst(withAlias(pointerType(INT_TYPE), 'IntPtr'))))).toBe(
      'const IntPtr *',
    );

    const constMemberDef: RecordDef = {
      id: 2,
      kind: 'struct',
      complete: true,
      members: [{ name: 'c', type: scalarType('int', { const: true }), offset: 0n }],
      size: 4n,
      align: 4,
      hasConstMember: true,
    };
    const recWithConstMember = recordType(constMemberDef);
    expect(isConstType(recWithConstMember)).toBe(false);
    expect(containsConst(recWithConstMember)).toBe(true);
    expect(formatType(recWithConstMember)).toBe('struct <anonymous>');

    const uEnum = enumType({
      id: 3,
      tag: 'Color',
      complete: true,
      underlying: 'unsigned int',
      enumerators: [],
    });
    const sEnum = enumType({
      id: 4,
      tag: 'Signed',
      complete: true,
      underlying: 'int',
      enumerators: [],
    });
    expect(sizeOf(uEnum)).toBe(4);
    expect(alignOf(uEnum)).toBe(4);
    expect(integerPromote(uEnum)).toEqual(UNSIGNED_INT_TYPE);
    expect(integerPromote(sEnum)).toEqual(INT_TYPE);
    expect(compatibleTypes(uEnum, UNSIGNED_INT_TYPE)).toBe(true);
    expect(compatibleTypes(uEnum, INT_TYPE)).toBe(false);
    expect(sameType(uEnum, UNSIGNED_INT_TYPE)).toBe(false);
    expect(compositeType(UNSIGNED_INT_TYPE, uEnum)).toEqual(uEnum);
    expect(formatType(uEnum)).toBe('enum Color');
    expect(convertValue(-1n, INT_TYPE, uEnum, RANGE)).toBe(0xffffffffn);
  });

  it('handles function types, formatting, compatibility, composites, and pointer casts', () => {
    const intToInt = functionType(INT_TYPE, [INT_TYPE]);
    const intToIntConstParam = functionType(INT_TYPE, [scalarType('int', { const: true })]);
    const intPtrParam = functionType(INT_TYPE, [pointerType(INT_TYPE)]);
    const constIntPtrParam = functionType(INT_TYPE, [
      pointerType(scalarType('int', { const: true })),
    ]);
    const voidFn = functionType(VOID_TYPE, []);
    const fp = pointerType(intToInt);
    const constFp = pointerType(intToInt, { const: true });
    const fpArray = arrayType(fp, 4n);
    const higher = pointerType(functionType(fp, [INT_TYPE]));
    const retPtr = functionType(pointerType(INT_TYPE), []);

    expect(formatType(fp)).toBe('int (*)(int)');
    expect(formatType(constFp)).toBe('int (* const)(int)');
    expect(formatType(fpArray)).toBe('int (*[4])(int)');
    expect(formatType(higher)).toBe('int (*(*)(int))(int)');
    expect(formatType(retPtr)).toBe('int *(void)');
    expect(formatType(pointerType(voidFn))).toBe('void (*)(void)');

    expect(sizeOf(fp)).toBe(8);
    expect(alignOf(fp)).toBe(8);
    expect(sizeOf(intToInt)).toBe(0);
    expect(alignOf(intToInt)).toBe(0);
    expect(typeDepth(higher)).toBe(5);
    expect(qualifyConst(intToInt)).toBe(intToInt);
    expect(formatType(decay(intToInt))).toBe('int (*)(int)');
    expect(formatType(adjustParam(intToInt))).toBe('int (*)(int)');

    expect(sameType(intToInt, intToIntConstParam)).toBe(true);
    expect(compatibleTypes(intToInt, intToIntConstParam)).toBe(true);
    expect(compatibleTypes(intPtrParam, constIntPtrParam)).toBe(false);
    expect(compatibleTypes(functionType(INT_TYPE, [arrayType(INT_TYPE)]), intToInt)).toBe(false);
    const arrParamFn = functionType(INT_TYPE, [arrayType(INT_TYPE)]);
    const arr4ParamFn = functionType(INT_TYPE, [arrayType(INT_TYPE, 4n)]);
    expect(compatibleTypes(arrParamFn, arr4ParamFn)).toBe(true);
    expect(formatType(compositeType(arrParamFn, arr4ParamFn) as typeof intToInt)).toBe(
      'int (int[4])',
    );

    expect(canAssignPointer(fp, pointerType(intToIntConstParam), false)).toBe(true);
    expect(canAssignPointer(fp, VOID_PTR_TYPE, false)).toBe(false);
    expect(canAssignPointer(VOID_PTR_TYPE, fp, false)).toBe(false);
    expect(canAssignPointer(fp, INT_TYPE, true)).toBe(true);
    expect(canCompareEqualityPointers(fp, false, VOID_PTR_TYPE, false)).toBe(false);
    expect(canCompareEqualityPointers(fp, false, pointerType(intToIntConstParam), false)).toBe(
      true,
    );
    expect(canCompareEqualityPointers(fp, false, INT_TYPE, true)).toBe(true);
    expect(canCompareRelationalPointers(fp, fp)).toBe(false);
    expect(commonPointerType(fp, false, VOID_PTR_TYPE, false)).toBeUndefined();
    expect(formatType(commonPointerType(fp, false, VOID_PTR_TYPE, true) as typeof fp)).toBe(
      'int (*)(int)',
    );

    expect(canCast(fp, pointerType(voidFn), false)).toBe('ok');
    expect(canCast(fp, VOID_PTR_TYPE, false)).toBe('incompatible');
    expect(canCast(VOID_PTR_TYPE, fp, false)).toBe('incompatible');
    expect(canCast(VOID_PTR_TYPE, fp, true)).toBe('ok');
    expect(canCast(INT_TYPE, fp, true)).toBe('ok');
    expect(canCast(INT_TYPE, fp, false)).toBe('integer_to_pointer');
    expect(canCast(fp, UNSIGNED_LONG_TYPE, false)).toBe('ok');
    expect(canCast(fp, DOUBLE_TYPE, false)).toBe('incompatible');
  });
});
