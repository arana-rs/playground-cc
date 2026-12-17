// The checker: names, types and the other constraints of the C that 0.3 accepts, before the run
// (design/language.md#checks). Like the parser, it is a generator that pauses between slices and
// charges one step per syntax node checked.
import type {
  Block,
  Declaration,
  Declarator,
  DeclaratorPart,
  Expression,
  FunctionDefinition,
  Include,
  Initializer,
  Statement,
  StaticAssert,
  TranslationUnit,
  TypeName,
} from './ast';
import { type DiagnosticCode, DiagnosticError, type Range } from './diagnostic';
import {
  HEADER_FUNCTIONS,
  isUnsupportedFunction,
  type LibraryFunction,
  type LibraryParameter,
  SUBSET_FUNCTIONS,
} from './library';
import type { Limits } from './limits';
import { span } from './parser';
import type { Steps } from './steps';
import {
  adjustParam,
  alignOf,
  arrayType,
  bitsOf,
  CHAR_PTR_TYPE,
  CHAR_TYPE,
  canAssignPointer,
  canCast,
  canCompareEqualityPointers,
  canCompareRelationalPointers,
  canSubtractPointers,
  commonPointerType,
  compatibleTypes,
  compositeType,
  convertValue,
  decay,
  FILE_PTR_TYPE,
  formatType,
  HEADER_TYPES,
  INT_TYPE,
  type IntegerBaseType,
  integerPromote,
  isArithmetic,
  isCharType,
  isComplete,
  isConstType,
  isFloating,
  isInteger,
  isOpaque,
  isPointer,
  isScalar,
  isSigned,
  isVoid,
  maxOf,
  minOf,
  PTRDIFF_T_TYPE,
  pointerType,
  qualifyConst,
  type ScalarValue,
  SIZE_T_TYPE,
  sameType,
  sizeOf,
  sizeOfBig,
  type Type,
  typeDepth,
  unqualify,
  usualArithmetic,
  VOID_TYPE,
} from './types';

type Gen<T> = Generator<void, T, void>;

export interface FunctionType {
  returns: Type;
  params: LibraryParameter[];
  variadic: boolean;
}

export interface VariableSymbol {
  kind: 'variable';
  name: string;
  type: Type;
  storage: 'local' | 'static';
  /** Index in `fn.locals` when `local`, or in `Program.statics` when `static`. */
  slot: number;
  /** Built-in immutable stream object such as `stdin`. */
  readonly builtin?: 'stdin';
  range: Range;
}

export type ConstantValue =
  | { readonly kind: 'scalar'; readonly value: ScalarValue }
  | { readonly kind: 'null' }
  | {
      readonly kind: 'address';
      readonly target: 'static' | 'string';
      readonly slot: number;
      readonly offset: bigint;
    };

export interface StaticInitWrite {
  readonly byteOffset: number;
  readonly type: Type;
  readonly value: ConstantValue;
}

export interface StaticVariable {
  slot: number;
  name: string;
  type: Type;
  writes: StaticInitWrite[];
}

export interface LocalInitEntry {
  readonly byteOffset: number;
  readonly type: Type;
  readonly expr: Expression;
}

export type InitPlan =
  | { readonly kind: 'scalar'; readonly expr: Expression }
  | { readonly kind: 'string'; readonly bytes: Uint8Array }
  | { readonly kind: 'aggregate'; readonly entries: LocalInitEntry[] };

export interface FunctionSymbol {
  kind: 'function';
  name: string;
  type: FunctionType;
  storage?: 'static';
  /** Where it was first declared. */
  range: Range;
  definition?: FunctionDefinition;
  /** The library function it is, when the program does not define it. */
  library?: LibraryFunction;
  /** Parameters, then every automatic local of the function, inner blocks included. */
  locals: VariableSymbol[];
}

export interface TypedefSymbol {
  kind: 'typedef';
  name: string;
  type: Type;
}

export type Symbol = VariableSymbol | FunctionSymbol | TypedefSymbol;

interface SwitchContext {
  promoted: Type;
  values: Set<bigint>;
  hasDefault: boolean;
}

/** A checked program: names, expression types, static storage, and converted `case` values. */
export interface Program {
  unit: TranslationUnit;
  main: FunctionSymbol;
  mainHasArgs: boolean;
  symbols: Map<object, Symbol>;
  types: Map<Expression, Type>;
  rawTypes: Map<Expression, Type>;
  resolvedTypes: Map<TypeName, Type>;
  initializers: Map<Declarator, InitPlan>;
  strings: Map<Expression, number>;
  stringLiterals: Uint8Array[];
  statics: StaticVariable[];
  cases: Map<Statement, bigint>;
}

const BITWISE_OR_MOD_BINARY = new Set(['%', '&', '|', '^', '<<', '>>']);
const BITWISE_OR_MOD_ASSIGN = new Set(['%=', '&=', '|=', '^=', '<<=', '>>=']);
const MUL_DIV = new Set(['*', '/']);
const MUL_DIV_ASSIGN = new Set(['*=', '/=']);

function error(
  code: DiagnosticCode,
  range: Range | undefined,
  args: Record<string, string | number> = {},
): DiagnosticError {
  return new DiagnosticError({ code, args, ...(range && { range }) });
}

function unsupported(construct: string, range: Range): DiagnosticError {
  return new DiagnosticError({ code: 'unsupported.construct', args: { construct }, range });
}

function decodeBytes(bytes: Uint8Array): string {
  try {
    return decodeURIComponent(
      Array.from(bytes, (b) => `%${b.toString(16).padStart(2, '0')}`).join(''),
    );
  } catch {
    return Array.from(bytes, (b) => (b < 0x80 ? String.fromCharCode(b) : '\uFFFD')).join('');
  }
}

export class Checker {
  /** The step count at which the checker pauses until the next slice. */
  pauseAt = 0;
  readonly #unit: TranslationUnit;
  readonly #steps: Steps;
  readonly #limits: Readonly<Limits>;
  readonly #scopes: Map<string, Symbol>[] = [];
  readonly #functions = new Map<string, FunctionSymbol>();
  readonly #globals = new Map<
    string,
    { symbol: VariableSymbol; initialized: boolean; storage: 'static' | undefined }
  >();
  readonly #statics: StaticVariable[] = [];
  /** Functions in the order of their first call, with where that call is. */
  readonly #called = new Map<FunctionSymbol, Range>();
  readonly #symbols = new Map<object, Symbol>();
  readonly #types = new Map<Expression, Type>();
  readonly #rawTypes = new Map<Expression, Type>();
  readonly #resolvedTypes = new Map<TypeName, Type>();
  readonly #initializers = new Map<Declarator, InitPlan>();
  readonly #strings = new Map<Expression, number>();
  readonly #stringLiterals: Uint8Array[] = [];
  readonly #cases = new Map<Statement, bigint>();
  readonly #switches: SwitchContext[] = [];
  #function: FunctionSymbol | undefined;
  #returns: Type = INT_TYPE;
  #mainHasArgs = false;
  #loops = 0;

  constructor(unit: TranslationUnit, steps: Steps, limits: Readonly<Limits>) {
    this.#unit = unit;
    this.#steps = steps;
    this.#limits = limits;
  }

  *check(): Gen<Program> {
    this.#scopes.push(new Map());
    for (const item of this.#unit.items) {
      if (item.kind === 'include') yield* this.#include(item);
      else if (item.kind === 'static_assert') yield* this.#staticAssert(item);
      else if (item.kind === 'declaration') yield* this.#declaration(item);
      else yield* this.#definition(item);
    }
    // Tentative incomplete global arrays: complete external ones to size 1, reject static ones.
    for (const global of this.#globals.values()) {
      if (!isComplete(global.symbol.type)) {
        if (global.storage === 'static' || global.symbol.type.kind !== 'array') {
          throw error('type.incomplete_type', global.symbol.range, {
            type: formatType(global.symbol.type),
          });
        }
        const completed = arrayType(global.symbol.type.element, 1n);
        global.symbol.type = completed;
        (this.#statics[global.symbol.slot] as StaticVariable).type = completed;
      }
    }
    // What a linker would find: each function called must be defined or be the library's.
    for (const [fn, call] of this.#called) {
      if (fn.definition !== undefined || fn.library !== undefined) continue;
      const library = SUBSET_FUNCTIONS.get(fn.name);
      if (library !== undefined && this.#sameFunctionType(fn.type, library, call)) {
        fn.library = library;
      } else if (isUnsupportedFunction(fn.name)) {
        throw error('unsupported.function', call, { name: fn.name });
      } else throw error('name.undefined_function', call, { name: fn.name });
    }
    const main = this.#functions.get('main');
    if (main?.definition === undefined) throw error('name.missing_main', undefined);
    let totalStatic = 0n;
    for (const entry of this.#statics) totalStatic += sizeOfBig(entry.type);
    for (const bytes of this.#stringLiterals) totalStatic += BigInt(bytes.length + 1);
    if (totalStatic > BigInt(this.#limits.staticData)) {
      throw error('limit.static_data', undefined, { limit: this.#limits.staticData });
    }
    return {
      unit: this.#unit,
      main,
      mainHasArgs: this.#mainHasArgs,
      symbols: this.#symbols,
      types: this.#types,
      rawTypes: this.#rawTypes,
      resolvedTypes: this.#resolvedTypes,
      initializers: this.#initializers,
      strings: this.#strings,
      stringLiterals: this.#stringLiterals,
      statics: this.#statics,
      cases: this.#cases,
    };
  }

  *#visit(range: Range): Gen<void> {
    this.#steps.charge(1, range);
    if (this.#steps.used >= this.pauseAt) yield;
  }

  // Scopes and symbols.

  get #scope(): Map<string, Symbol> {
    return this.#scopes[this.#scopes.length - 1] as Map<string, Symbol>;
  }

  #sameFunctionType(a: FunctionType, b: FunctionType, range: Range): boolean {
    return (
      compatibleTypes(a.returns, b.returns, false, this.#steps, range) &&
      a.variadic === b.variadic &&
      a.params.length === b.params.length &&
      a.params.every((param, i) =>
        compatibleTypes(param, b.params[i] as LibraryParameter, false, this.#steps, range),
      )
    );
  }

  /**
   * The symbol a name refers to. Calling an undeclared C11 library function outside the subset
   * is `unsupported.function`, not an undeclared name (design/libc.md#headers-and-functions).
   */
  #lookup(name: string, range: Range, called = false): Symbol {
    for (let i = this.#scopes.length - 1; i >= 0; i--) {
      const symbol = this.#scopes[i]?.get(name);
      if (symbol !== undefined) {
        if (symbol.kind === 'typedef') throw error('name.undeclared', range, { name });
        return symbol;
      }
    }
    if (called && isUnsupportedFunction(name)) throw error('unsupported.function', range, { name });
    throw error('name.undeclared', range, { name });
  }

  /** Declares a function in the current scope; every declaration of it must have its type. */
  #declareFunction(
    name: string,
    type: FunctionType,
    storage: 'static' | undefined,
    range: Range,
  ): FunctionSymbol {
    if (name === 'main' && storage === 'static') {
      throw error('syntax.invalid_storage_class', range);
    }
    let symbol = this.#functions.get(name);
    if (symbol === undefined) {
      symbol = {
        kind: 'function',
        name,
        type,
        ...(storage !== undefined && { storage }),
        range,
        locals: [],
      };
      this.#functions.set(name, symbol);
    } else {
      if (storage === 'static' && symbol.storage !== 'static') {
        throw error('syntax.invalid_storage_class', range);
      }
      if (!this.#sameFunctionType(symbol.type, type, range)) {
        throw error('type.conflicting_types', range, { name });
      }
    }
    const existing = this.#scope.get(name);
    if (existing !== undefined && existing.kind !== 'function') {
      throw error('name.redefined', range, { name });
    }
    this.#scope.set(name, symbol);
    return symbol;
  }

  #declareLocal(name: string, type: Type, range: Range): VariableSymbol {
    if (this.#scope.has(name)) throw error('name.redefined', range, { name });
    const fn = this.#function as FunctionSymbol;
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type,
      storage: 'local',
      slot: fn.locals.length,
      range,
    };
    fn.locals.push(symbol);
    this.#scope.set(name, symbol);
    return symbol;
  }

  #allocateStatic(name: string, type: Type): StaticVariable {
    const slot = this.#statics.length;
    const entry: StaticVariable = { slot, name, type, writes: [] };
    this.#statics.push(entry);
    return entry;
  }

  #declareStaticLocal(name: string, type: Type, range: Range): VariableSymbol {
    if (this.#scope.has(name)) throw error('name.redefined', range, { name });
    const entry = this.#allocateStatic(name, type);
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type,
      storage: 'static',
      slot: entry.slot,
      range,
    };
    this.#scope.set(name, symbol);
    return symbol;
  }

  #declareGlobal(
    name: string,
    type: Type,
    storage: 'static' | undefined,
    hasInit: boolean,
    range: Range,
  ): { symbol: VariableSymbol; entry: StaticVariable } {
    const existingInScope = this.#scope.get(name);
    if (
      existingInScope !== undefined &&
      (existingInScope.kind !== 'variable' || existingInScope.builtin !== undefined)
    ) {
      throw error('name.redefined', range, { name });
    }
    const existing = this.#globals.get(name);
    if (existing !== undefined) {
      const existingEntry = this.#statics[existing.symbol.slot] as StaticVariable;
      if (!compatibleTypes(existing.symbol.type, type, true, this.#steps, range)) {
        throw error('type.conflicting_types', range, { name });
      }
      if (existing.storage !== storage) {
        throw error('syntax.invalid_storage_class', range);
      }
      if (hasInit && existing.initialized) {
        throw error('name.redefined', range, { name });
      }
      const combined = compositeType(existing.symbol.type, type, this.#steps, range);
      if (combined !== undefined) {
        existing.symbol.type = combined;
        existingEntry.type = combined;
      }
      if (hasInit) existing.initialized = true;
      return { symbol: existing.symbol, entry: existingEntry };
    }
    const entry = this.#allocateStatic(name, type);
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type,
      storage: 'static',
      slot: entry.slot,
      range,
    };
    this.#globals.set(name, { symbol, initialized: hasInit, storage });
    this.#scope.set(name, symbol);
    return { symbol, entry };
  }

  // Type resolution from declarator parts.

  *#resolveParts(
    base: Type,
    parts: readonly DeclaratorPart[],
    allowVla: boolean,
    range: Range,
  ): Gen<Type> {
    let cur = base;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i] as DeclaratorPart;
      this.#steps.charge(1, part.range);
      if (part.kind === 'pointer') {
        cur = pointerType(cur, { ...(part.const && { const: true }) });
      } else if (part.kind === 'array') {
        if (isVoid(cur) || !isComplete(cur)) {
          throw error('type.invalid_array_element', part.range, { type: formatType(cur) });
        }
        let len: bigint | undefined;
        if (part.size !== undefined) {
          const sizeType = yield* this.#value(part.size);
          if (!isInteger(sizeType)) {
            throw error('type.expected_integer', part.size.range, { type: formatType(sizeType) });
          }
          try {
            len = this.#evalConstantInt(part.size);
          } catch (caught) {
            if (
              allowVla &&
              caught instanceof DiagnosticError &&
              caught.diagnostic.code === 'type.not_constant'
            ) {
              throw unsupported('vla', part.range);
            }
            throw caught;
          }
          if (len === 0n) throw unsupported('extension', part.range);
          if (len < 0n) throw error('type.invalid_array_size', part.range);
          if (len * sizeOfBig(cur) > maxOf('unsigned long')) {
            throw error('type.constant_overflow', part.range);
          }
        }
        cur = arrayType(cur, len);
      } else {
        throw error('type.function_returning_function', range, { name: '' });
      }
      if (typeDepth(cur) > this.#limits.nesting) {
        throw error('limit.nesting', part.range, { limit: this.#limits.nesting });
      }
    }
    return cur;
  }

  *#resolveTypeName(typeName: TypeName, allowVla = true): Gen<Type> {
    const resolved = yield* this.#resolveParts(
      typeName.base,
      typeName.parts,
      allowVla,
      typeName.range,
    );
    this.#resolvedTypes.set(typeName, resolved);
    return resolved;
  }

  // Declarations.

  *#include(include: Include): Gen<void> {
    yield* this.#visit(include.range);
    const types = HEADER_TYPES.get(include.header);
    if (types !== undefined) {
      for (const [name, type] of Object.entries(types)) {
        if (!this.#scope.has(name)) {
          this.#scope.set(name, { kind: 'typedef', name, type });
        }
      }
    }
    if (include.header === 'stdio.h' && !this.#scope.has('stdin')) {
      this.#scope.set('stdin', {
        kind: 'variable',
        name: 'stdin',
        type: FILE_PTR_TYPE,
        storage: 'static',
        slot: -2,
        builtin: 'stdin',
        range: include.range,
      });
    }
    for (const library of HEADER_FUNCTIONS.get(include.header) ?? []) {
      const symbol = this.#declareFunction(library.name, library, undefined, include.range);
      // A function the program defines is its own, whatever its name.
      if (symbol.definition === undefined) symbol.library = library;
    }
  }

  *#staticAssert(assert: StaticAssert): Gen<void> {
    yield* this.#visit(assert.range);
    const testType = yield* this.#value(assert.test);
    if (!isInteger(testType)) {
      throw error('type.expected_integer', assert.test.range, { type: formatType(testType) });
    }
    const value = this.#evalConstantInt(assert.test);
    if (value === 0n) {
      throw error('type.static_assert', assert.range, { message: decodeBytes(assert.message) });
    }
  }

  /** The type a function declarator gives, checked. */
  *#functionType(
    type: TypeName,
    storage: 'static' | undefined,
    declarator: Declarator,
  ): Gen<FunctionType> {
    const [first, ...rest] = declarator.parts;
    if (first?.kind !== 'function') throw new Error('not a function declarator');
    const parameters = first.params;
    for (const part of rest) {
      if (part.kind === 'function') {
        throw error('type.function_returning_function', declarator.range, {
          name: declarator.name,
        });
      }
    }
    const returnType = yield* this.#resolveParts(type.base, rest, false, declarator.range);
    if (returnType.kind === 'array') {
      throw error('type.function_returning_array', declarator.range, { name: declarator.name });
    }
    const params: Type[] = [];
    const names = new Set<string>();
    for (const param of parameters.params) {
      if (isVoid(param.type.base) && param.type.parts.length === 0) {
        throw error('type.invalid_void_parameter', param.range);
      }
      const rawParamType = yield* this.#resolveTypeName(param.type, true);
      if (isVoid(rawParamType)) throw error('type.invalid_void_parameter', param.range);
      const localParamType =
        rawParamType.kind === 'array' ? pointerType(rawParamType.element) : rawParamType;
      this.#resolvedTypes.set(param.type, localParamType);
      params.push(adjustParam(rawParamType));
      if (param.name === undefined) continue;
      if (names.has(param.name)) throw error('name.redefined', param.range, { name: param.name });
      names.add(param.name);
    }
    if (declarator.name === 'main') {
      if (storage === 'static') throw error('syntax.invalid_storage_class', declarator.nameRange);
      const validZero = params.length === 0;
      const validTwo =
        params.length === 2 &&
        sameType(params[0] as Type, INT_TYPE, false) &&
        sameType(params[1] as Type, pointerType(CHAR_PTR_TYPE), false);
      if (
        type.base.kind !== 'scalar' ||
        type.base.base !== 'int' ||
        type.base.const === true ||
        rest.length > 0 ||
        parameters.variadic ||
        (!validZero && !validTwo)
      ) {
        throw error('type.invalid_main', span(type.range, declarator.range));
      }
    }
    return {
      returns: unqualify(returnType),
      params,
      variadic: parameters.variadic,
    };
  }

  *#declaration(declaration: Declaration, inFor = false): Gen<void> {
    yield* this.#visit(declaration.range);
    this.#resolvedTypes.set(declaration.type, declaration.type.base);
    for (const declarator of declaration.declarators) {
      yield* this.#visit(declarator.range);
      if (declarator.parts[0]?.kind === 'function') {
        if (inFor) throw error('syntax.for_declaration', declarator.range);
        if (this.#function !== undefined && declaration.storage === 'static') {
          throw error('syntax.invalid_storage_class', declarator.range);
        }
        if (declarator.init !== undefined) {
          throw error('type.invalid_initializer', declarator.init.range);
        }
        const type = yield* this.#functionType(declaration.type, declaration.storage, declarator);
        this.#declareFunction(declarator.name, type, declaration.storage, declarator.nameRange);
        continue;
      }
      const isStatic = this.#function === undefined || declaration.storage === 'static';
      const rawVarType = yield* this.#resolveParts(
        declaration.type.base,
        declarator.parts,
        !isStatic,
        declarator.range,
      );
      if (isVoid(rawVarType)) {
        throw error('type.void_object', declarator.nameRange, { name: declarator.name });
      }
      // C11 6.7.3p9: `const` on an array declaration qualifies its element type.
      let varType = rawVarType;
      if (rawVarType.kind === 'array' && declaration.type.base.const) {
        varType = qualifyConst(unqualify(rawVarType));
      }

      if (
        !isComplete(varType) &&
        (declarator.init !== undefined ? varType.kind !== 'array' : this.#function !== undefined)
      ) {
        throw error('type.incomplete_type', declarator.nameRange, { type: formatType(varType) });
      }

      if (isStatic) {
        let entry: StaticVariable;
        let symbol: VariableSymbol;
        if (this.#function === undefined) {
          ({ symbol, entry } = this.#declareGlobal(
            declarator.name,
            varType,
            declaration.storage,
            declarator.init !== undefined,
            declarator.nameRange,
          ));
        } else {
          symbol = this.#declareStaticLocal(declarator.name, varType, declarator.nameRange);
          entry = this.#statics[symbol.slot] as StaticVariable;
        }
        this.#symbols.set(declarator, symbol);
        if (declarator.init !== undefined) {
          const { finalType, plan } = yield* this.#checkInitializer(symbol.type, declarator.init);
          symbol.type = finalType;
          entry.type = finalType;
          this.#materializeStaticInit(plan, entry);
        }
      } else {
        // The scope of a local starts at the end of its declarator, before its initializer.
        const symbol = this.#declareLocal(declarator.name, varType, declarator.nameRange);
        this.#symbols.set(declarator, symbol);
        if (declarator.init !== undefined) {
          const { finalType, plan } = yield* this.#checkInitializer(varType, declarator.init);
          symbol.type = finalType;
          this.#initializers.set(declarator, plan);
        }
      }
    }
  }

  #materializeStaticInit(plan: InitPlan, entry: StaticVariable): void {
    if (plan.kind === 'scalar') {
      const target = unqualify(entry.type);
      const val = this.#evalStaticLeaf(plan.expr, target);
      entry.writes.push({ byteOffset: 0, type: target, value: val });
      return;
    }
    if (plan.kind === 'string') {
      const len = sizeOf(entry.type);
      const count = Math.min(plan.bytes.length, len);
      for (let i = 0; i < count; i++) {
        entry.writes.push({
          byteOffset: i,
          type: CHAR_TYPE,
          value: { kind: 'scalar', value: BigInt(plan.bytes[i] as number) },
        });
      }
      return;
    }
    for (const item of plan.entries) {
      const target = unqualify(item.type);
      const val = this.#evalStaticLeaf(item.expr, target);
      entry.writes.push({ byteOffset: item.byteOffset, type: target, value: val });
    }
  }

  #evalStaticLeaf(expr: Expression, target: Type): ConstantValue {
    const val = this.#evalConstant(expr, false);
    if (isPointer(target)) {
      if (val.kind === 'null' || val.kind === 'address') return val;
      if (val.value === 0n && this.#isNullConstant(expr)) return { kind: 'null' };
      throw error('type.not_constant', expr.range);
    }
    if (val.kind !== 'scalar') throw error('type.not_constant', expr.range);
    const converted = this.#convertConstant(val.value, this.#typeOf(expr), target, expr.range);
    return { kind: 'scalar', value: converted };
  }

  *#checkInitializer(
    targetType: Type,
    init: Initializer,
  ): Gen<{ finalType: Type; plan: InitPlan }> {
    if (targetType.kind !== 'array') {
      const expr = yield* this.#scalarInitExpr(init);
      const valType = this.#typeOf(expr);
      this.#checkAssignCompat(targetType, expr, valType, expr.range);
      return { finalType: targetType, plan: { kind: 'scalar', expr } };
    }

    // String literal (or single-element braced string literal) initializing a char array.
    const strExpr = this.#extractCharArrayString(targetType, init);
    if (strExpr !== undefined) {
      yield* this.#visit(strExpr.range);
      if (init.kind === 'list') yield* this.#visit(init.range);
      if (targetType.length !== undefined && BigInt(strExpr.bytes.length) > targetType.length) {
        throw error('type.invalid_initializer', strExpr.range);
      }
      const finalLen = targetType.length ?? BigInt(strExpr.bytes.length + 1);
      const finalType = arrayType(targetType.element, finalLen);
      return { finalType, plan: { kind: 'string', bytes: strExpr.bytes } };
    }

    if (init.kind !== 'list') {
      throw error('type.invalid_initializer', init.range);
    }
    const entries: LocalInitEntry[] = [];
    const { nextIndex, finalType } = yield* this.#consumeElidedArray(
      targetType,
      init,
      0,
      0,
      entries,
    );
    if (targetType.length !== undefined && nextIndex < init.items.length) {
      throw error('type.invalid_initializer', init.items[nextIndex]?.range as Range);
    }
    return { finalType, plan: { kind: 'aggregate', entries } };
  }

  #extractCharArrayString(
    targetType: Type & { kind: 'array' },
    init: Initializer,
  ): (Expression & { kind: 'string' }) | undefined {
    if (!isCharType(targetType.element)) return undefined;
    if (init.kind === 'string') return init;
    if (init.kind === 'list' && init.items.length === 1 && init.items[0]?.kind === 'string') {
      return init.items[0];
    }
    return undefined;
  }

  *#scalarInitExpr(init: Initializer): Gen<Expression> {
    if (init.kind !== 'list') {
      yield* this.#value(init);
      return init;
    }
    yield* this.#visit(init.range);
    const [item, extra] = init.items;
    if (item === undefined || extra !== undefined || item.kind === 'list') {
      throw error('type.invalid_initializer', init.range);
    }
    yield* this.#value(item);
    return item;
  }

  *#consumeAggregate(
    type: Type,
    list: Initializer & { kind: 'list' },
    startPos: number,
    byteOffset: number,
    entries: LocalInitEntry[],
  ): Gen<{ nextIndex: number; finalType: Type }> {
    yield* this.#visit(list.range);
    if (type.kind !== 'array') {
      const item = list.items[startPos];
      if (item === undefined) return { nextIndex: startPos, finalType: type };
      const expr = yield* this.#scalarInitExpr(item);
      this.#checkAssignCompat(type, expr, this.#typeOf(expr), expr.range);
      entries.push({ byteOffset, type, expr });
      return { nextIndex: startPos + 1, finalType: type };
    }

    const item = list.items[startPos];
    if (item === undefined) {
      return {
        nextIndex: startPos,
        finalType: type.length === undefined ? arrayType(type.element, 0n) : type,
      };
    }

    const strExpr = this.#extractCharArrayString(type, item);
    if (strExpr !== undefined) {
      yield* this.#visit(strExpr.range);
      if (item.kind === 'list') yield* this.#visit(item.range);
      if (type.length !== undefined && BigInt(strExpr.bytes.length) > type.length) {
        throw error('type.invalid_initializer', strExpr.range);
      }
      const finalLen = type.length ?? BigInt(strExpr.bytes.length + 1);
      const count = Math.min(strExpr.bytes.length, Number(finalLen));
      for (let i = 0; i < count; i++) {
        entries.push({
          byteOffset: byteOffset + i,
          type: type.element,
          expr: {
            kind: 'constant',
            value: BigInt(strExpr.bytes[i] as number),
            type: CHAR_TYPE,
            range: strExpr.range,
          },
        });
      }
      return { nextIndex: startPos + 1, finalType: arrayType(type.element, finalLen) };
    }

    if (item.kind === 'list') {
      const inner = yield* this.#consumeElidedArray(type, item, 0, byteOffset, entries);
      if (type.length !== undefined && inner.nextIndex < item.items.length) {
        throw error('type.invalid_initializer', item.items[inner.nextIndex]?.range as Range);
      }
      return { nextIndex: startPos + 1, finalType: inner.finalType };
    }

    return yield* this.#consumeElidedArray(type, list, startPos, byteOffset, entries);
  }

  *#consumeElidedArray(
    type: Type & { kind: 'array' },
    list: Initializer & { kind: 'list' },
    startPos: number,
    byteOffset: number,
    entries: LocalInitEntry[],
  ): Gen<{ nextIndex: number; finalType: Type }> {
    const elemSize = sizeOf(type.element);
    let pos = startPos;
    let count = 0n;
    if (type.length !== undefined) {
      for (let i = 0n; i < type.length && pos < list.items.length; i++) {
        const res = yield* this.#consumeAggregate(
          type.element,
          list,
          pos,
          byteOffset + Number(i) * elemSize,
          entries,
        );
        pos = res.nextIndex;
        count++;
      }
      return { nextIndex: pos, finalType: type };
    }
    while (pos < list.items.length) {
      const res = yield* this.#consumeAggregate(
        type.element,
        list,
        pos,
        byteOffset + Number(count) * elemSize,
        entries,
      );
      pos = res.nextIndex;
      count++;
    }
    return { nextIndex: pos, finalType: arrayType(type.element, count) };
  }

  *#definition(definition: FunctionDefinition): Gen<void> {
    yield* this.#visit(definition.range);
    const { declarator } = definition;
    const type = yield* this.#functionType(definition.type, definition.storage, declarator);
    const symbol = this.#declareFunction(
      declarator.name,
      type,
      definition.storage,
      declarator.nameRange,
    );
    if (symbol.definition !== undefined) {
      throw error('name.redefined', declarator.nameRange, { name: declarator.name });
    }
    symbol.definition = definition;
    symbol.library = undefined;
    if (!isVoid(type.returns) && !isComplete(type.returns)) {
      throw error('type.incomplete_type', declarator.nameRange, { type: formatType(type.returns) });
    }
    if (declarator.name === 'main') this.#mainHasArgs = type.params.length === 2;
    this.#function = symbol;
    this.#returns = type.returns;
    // Parameters and the body's outermost declarations share one scope.
    this.#scopes.push(new Map());
    const params =
      declarator.parts[0]?.kind === 'function' ? declarator.parts[0].params.params : [];
    for (const param of params) {
      yield* this.#visit(param.range);
      if (param.name === undefined) throw error('name.unnamed_parameter', param.range);
      const paramType = this.#resolvedTypes.get(param.type) as Type;
      if (!isComplete(paramType)) {
        throw error('type.incomplete_type', param.range, { type: formatType(paramType) });
      }
      this.#symbols.set(param, this.#declareLocal(param.name, paramType, param.range));
    }
    yield* this.#blockItems(definition.body);
    this.#scopes.pop();
    this.#function = undefined;
  }

  // Statements.

  *#blockItems(block: Block): Gen<void> {
    yield* this.#visit(block.range);
    for (const item of block.items) {
      if (item.kind === 'include') yield* this.#include(item);
      else if (item.kind === 'static_assert') yield* this.#staticAssert(item);
      else if (item.kind === 'declaration') yield* this.#declaration(item);
      else yield* this.#statement(item);
    }
  }

  *#statement(statement: Statement): Gen<void> {
    switch (statement.kind) {
      case 'block':
        this.#scopes.push(new Map());
        yield* this.#blockItems(statement);
        this.#scopes.pop();
        return;
      case 'expression':
        yield* this.#visit(statement.range);
        yield* this.#expression(statement.expression);
        return;
      case 'empty':
        yield* this.#visit(statement.range);
        return;
      case 'if':
        yield* this.#visit(statement.range);
        yield* this.#scalarCondition(statement.test);
        yield* this.#statement(statement.consequent);
        if (statement.alternative !== undefined) yield* this.#statement(statement.alternative);
        return;
      case 'while':
        yield* this.#visit(statement.range);
        yield* this.#scalarCondition(statement.test);
        yield* this.#loopBody(statement.body);
        return;
      case 'do':
        yield* this.#visit(statement.range);
        yield* this.#loopBody(statement.body);
        yield* this.#scalarCondition(statement.test);
        return;
      case 'for':
        yield* this.#visit(statement.range);
        this.#scopes.push(new Map());
        if (statement.init?.kind === 'declaration') yield* this.#declaration(statement.init, true);
        else if (statement.init !== undefined) yield* this.#expression(statement.init);
        if (statement.test !== undefined) yield* this.#scalarCondition(statement.test);
        if (statement.step !== undefined) yield* this.#expression(statement.step);
        yield* this.#loopBody(statement.body);
        this.#scopes.pop();
        return;
      case 'switch': {
        yield* this.#visit(statement.range);
        const testType = yield* this.#value(statement.test);
        if (!isInteger(testType)) {
          throw error('type.expected_integer', statement.test.range, {
            type: formatType(testType),
          });
        }
        this.#switches.push({
          promoted: integerPromote(testType),
          values: new Set(),
          hasDefault: false,
        });
        yield* this.#statement(statement.body);
        this.#switches.pop();
        return;
      }
      case 'case': {
        yield* this.#visit(statement.range);
        const context = this.#switches.at(-1);
        if (context === undefined) throw error('syntax.case_outside_switch', statement.label);
        const caseType = yield* this.#value(statement.value);
        if (!isInteger(caseType)) {
          throw error('type.expected_integer', statement.value.range, {
            type: formatType(caseType),
          });
        }
        const raw = this.#evalConstantInt(statement.value);
        const converted = convertValue(
          raw,
          caseType,
          context.promoted,
          statement.value.range,
        ) as bigint;
        if (context.values.has(converted)) {
          const display =
            converted >= BigInt(Number.MIN_SAFE_INTEGER) &&
            converted <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(converted)
              : String(converted);
          throw error('type.duplicate_case', statement.value.range, { value: display });
        }
        context.values.add(converted);
        this.#cases.set(statement, converted);
        yield* this.#statement(statement.body);
        return;
      }
      case 'default': {
        yield* this.#visit(statement.range);
        const context = this.#switches.at(-1);
        if (context === undefined) throw error('syntax.case_outside_switch', statement.label);
        if (context.hasDefault) throw error('syntax.duplicate_default', statement.label);
        context.hasDefault = true;
        yield* this.#statement(statement.body);
        return;
      }
      case 'break':
        yield* this.#visit(statement.range);
        if (this.#loops === 0 && this.#switches.length === 0) {
          throw error('syntax.break_outside_loop', statement.range);
        }
        return;
      case 'continue':
        yield* this.#visit(statement.range);
        if (this.#loops === 0) throw error('syntax.continue_outside_loop', statement.range);
        return;
      case 'return': {
        yield* this.#visit(statement.range);
        const name = (this.#function as FunctionSymbol).name;
        if (statement.value === undefined) {
          if (!isVoid(this.#returns)) {
            throw error('type.missing_return_value', statement.range, { function: name });
          }
          return;
        }
        if (isVoid(this.#returns)) {
          throw error('type.return_value_in_void', statement.value.range, { function: name });
        }
        const valType = yield* this.#value(statement.value);
        this.#checkAssignCompat(this.#returns, statement.value, valType, statement.value.range);
        return;
      }
    }
  }

  /** A loop body; a `case` in it still belongs to the `switch` around the loop. */
  *#loopBody(body: Statement): Gen<void> {
    this.#loops++;
    yield* this.#statement(body);
    this.#loops--;
  }

  *#scalarCondition(test: Expression): Gen<void> {
    const type = yield* this.#value(test);
    if (!isScalar(type)) {
      throw error('type.incompatible_types', test.range, {
        from: formatType(type),
        to: 'int',
      });
    }
  }

  // Expressions.

  #record(expression: Expression, type: Type): Type {
    const rvalue = unqualify(type);
    this.#types.set(expression, rvalue);
    return rvalue;
  }

  #typeOf(expression: Expression): Type {
    const type = this.#types.get(expression);
    if (type === undefined) throw new Error(`missing type for ${expression.kind}`);
    return type;
  }

  #rawTypeOf(expression: Expression): Type {
    return this.#rawTypes.get(expression) ?? this.#typeOf(expression);
  }

  /** An expression whose value is used: it must have non-void type. */
  *#value(expression: Expression): Gen<Type> {
    const type = yield* this.#expression(expression);
    if (isVoid(type)) throw error('type.void_value', expression.range);
    return type;
  }

  #isNullConstant(expression: Expression): boolean {
    const t = this.#typeOf(expression);
    if (!isInteger(t)) return false;
    try {
      return this.#evalConstantInt(expression) === 0n;
    } catch {
      return false;
    }
  }

  #checkAssignCompat(targetType: Type, expr: Expression, exprType: Type, range: Range): void {
    if (isPointer(targetType)) {
      if (!canAssignPointer(targetType, exprType, this.#isNullConstant(expr), this.#steps, range)) {
        throw error('type.incompatible_types', range, {
          from: formatType(exprType),
          to: formatType(targetType),
        });
      }
      return;
    }
    if (isArithmetic(targetType) && isArithmetic(exprType)) return;
    throw error('type.incompatible_types', range, {
      from: formatType(exprType),
      to: formatType(targetType),
    });
  }

  *#expression(expression: Expression): Gen<Type> {
    switch (expression.kind) {
      case 'constant':
        yield* this.#visit(expression.range);
        this.#rawTypes.set(expression, expression.type);
        return this.#record(expression, expression.type);
      case 'string': {
        yield* this.#visit(expression.range);
        const id = this.#stringLiterals.length;
        this.#stringLiterals.push(expression.bytes);
        this.#strings.set(expression, id);
        const raw = arrayType(CHAR_TYPE, BigInt(expression.bytes.length + 1));
        this.#rawTypes.set(expression, raw);
        return this.#record(expression, decay(raw));
      }
      case 'name': {
        yield* this.#visit(expression.range);
        const symbol = this.#lookup(expression.name, expression.range);
        // A function's name used as a value is a pointer to it (0.10).
        if (symbol.kind === 'function') throw unsupported('function_pointer', expression.range);
        this.#symbols.set(expression, symbol);
        this.#rawTypes.set(expression, symbol.type);
        return this.#record(expression, decay(symbol.type));
      }
      case 'address': {
        yield* this.#visit(expression.range);
        const targetType = yield* this.#lvalueType(expression.operand, true);
        const ptr = pointerType(targetType);
        this.#rawTypes.set(expression, ptr);
        return this.#record(expression, ptr);
      }
      case 'deref': {
        yield* this.#visit(expression.range);
        const opType = yield* this.#value(expression.operand);
        if (!isPointer(opType)) {
          throw error('type.not_pointer', expression.operand.range, {
            type: formatType(opType),
          });
        }
        if (isVoid(opType.target) || isOpaque(opType.target)) {
          throw error('type.incomplete_type', expression.range, {
            type: formatType(opType.target),
          });
        }
        this.#rawTypes.set(expression, opType.target);
        return this.#record(expression, decay(opType.target));
      }
      case 'subscript': {
        yield* this.#visit(expression.range);
        const leftType = yield* this.#value(expression.left);
        const rightType = yield* this.#value(expression.right);
        let ptrType: Type;
        let idxExpr: Expression;
        let idxType: Type;
        if (isPointer(leftType)) {
          ptrType = leftType;
          idxExpr = expression.right;
          idxType = rightType;
        } else if (isPointer(rightType)) {
          ptrType = rightType;
          idxExpr = expression.left;
          idxType = leftType;
        } else {
          throw error('type.not_pointer', expression.left.range, {
            type: formatType(leftType),
          });
        }
        if (!isInteger(idxType)) {
          throw error('type.expected_integer', idxExpr.range, { type: formatType(idxType) });
        }
        if (!isComplete((ptrType as Type & { kind: 'pointer' }).target)) {
          const target = (ptrType as Type & { kind: 'pointer' }).target;
          throw error('type.incomplete_type', expression.range, { type: formatType(target) });
        }
        const element = (ptrType as Type & { kind: 'pointer' }).target;
        this.#rawTypes.set(expression, element);
        return this.#record(expression, decay(element));
      }
      case 'unary': {
        yield* this.#visit(expression.range);
        const operandType = yield* this.#value(expression.operand);
        if (expression.operator === '!') return this.#record(expression, INT_TYPE);
        if (expression.operator === '~') {
          if (!isInteger(operandType)) {
            throw error('type.expected_integer', expression.operand.range, {
              type: formatType(operandType),
            });
          }
          return this.#record(expression, integerPromote(operandType));
        }
        if (!isArithmetic(operandType)) {
          throw error('type.invalid_operands', expression.range, {
            operator: expression.operator,
          });
        }
        return this.#record(expression, integerPromote(operandType));
      }
      case 'increment': {
        yield* this.#visit(expression.range);
        const targetType = yield* this.#modifiableLvalue(expression.operand);
        if (isPointer(targetType) && !isComplete(targetType.target)) {
          throw error('type.incomplete_type', expression.operand.range, {
            type: formatType(targetType.target),
          });
        }
        return this.#record(expression, targetType);
      }
      case 'binary': {
        yield* this.#visit(expression.range);
        const { operator } = expression;
        if (operator === ',') {
          yield* this.#expression(expression.left);
          const right = yield* this.#expression(expression.right);
          return this.#record(expression, right);
        }
        const leftType = yield* this.#value(expression.left);
        const rightType = yield* this.#value(expression.right);
        if (operator === '&&' || operator === '||') return this.#record(expression, INT_TYPE);
        if (BITWISE_OR_MOD_BINARY.has(operator)) {
          if (!isInteger(leftType)) {
            throw error('type.expected_integer', expression.left.range, {
              type: formatType(leftType),
            });
          }
          if (!isInteger(rightType)) {
            throw error('type.expected_integer', expression.right.range, {
              type: formatType(rightType),
            });
          }
          if (operator === '<<' || operator === '>>') {
            return this.#record(expression, integerPromote(leftType));
          }
          return this.#record(expression, usualArithmetic(leftType, rightType));
        }
        if (operator === '==' || operator === '!=') {
          if (isPointer(leftType) || isPointer(rightType)) {
            if (
              !canCompareEqualityPointers(
                leftType,
                this.#isNullConstant(expression.left),
                rightType,
                this.#isNullConstant(expression.right),
                this.#steps,
                expression.range,
              )
            ) {
              throw error('type.incompatible_types', expression.range, {
                from: formatType(leftType),
                to: formatType(rightType),
              });
            }
          }
          return this.#record(expression, INT_TYPE);
        }
        if (operator === '<' || operator === '<=' || operator === '>' || operator === '>=') {
          if (isPointer(leftType) || isPointer(rightType)) {
            if (!canCompareRelationalPointers(leftType, rightType, this.#steps, expression.range)) {
              throw error('type.incompatible_types', expression.range, {
                from: formatType(leftType),
                to: formatType(rightType),
              });
            }
          }
          return this.#record(expression, INT_TYPE);
        }
        if (operator === '+') {
          if (isPointer(leftType) && isInteger(rightType)) {
            if (!isComplete(leftType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(leftType.target),
              });
            }
            return this.#record(expression, leftType);
          }
          if (isInteger(leftType) && isPointer(rightType)) {
            if (!isComplete(rightType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(rightType.target),
              });
            }
            return this.#record(expression, rightType);
          }
          if (isArithmetic(leftType) && isArithmetic(rightType)) {
            return this.#record(expression, usualArithmetic(leftType, rightType));
          }
          throw error('type.invalid_operands', expression.range, { operator });
        }
        if (operator === '-') {
          if (isPointer(leftType) && isInteger(rightType)) {
            if (!isComplete(leftType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(leftType.target),
              });
            }
            return this.#record(expression, leftType);
          }
          if (isPointer(leftType) && isPointer(rightType)) {
            if (!isComplete(leftType.target) || !isComplete(rightType.target)) {
              const bad = !isComplete(leftType.target) ? leftType.target : rightType.target;
              throw error('type.incomplete_type', expression.range, { type: formatType(bad) });
            }
            if (!canSubtractPointers(leftType, rightType, this.#steps, expression.range)) {
              throw error('type.incompatible_types', expression.range, {
                from: formatType(leftType),
                to: formatType(rightType),
              });
            }
            return this.#record(expression, PTRDIFF_T_TYPE);
          }
          if (isArithmetic(leftType) && isArithmetic(rightType)) {
            return this.#record(expression, usualArithmetic(leftType, rightType));
          }
          throw error('type.invalid_operands', expression.range, { operator });
        }
        if (MUL_DIV.has(operator) && (!isArithmetic(leftType) || !isArithmetic(rightType))) {
          throw error('type.invalid_operands', expression.range, { operator });
        }
        return this.#record(expression, usualArithmetic(leftType, rightType));
      }
      case 'assign': {
        yield* this.#visit(expression.range);
        const targetType = yield* this.#modifiableLvalue(expression.target);
        const valueType = yield* this.#value(expression.value);
        const { operator } = expression;
        if (operator === '=') {
          this.#checkAssignCompat(targetType, expression.value, valueType, expression.range);
        } else if (operator === '+=' || operator === '-=') {
          if (isPointer(targetType)) {
            if (!isInteger(valueType)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!isComplete(targetType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(targetType.target),
              });
            }
          } else if (!isArithmetic(valueType)) {
            throw error('type.invalid_operands', expression.range, { operator });
          }
        } else if (BITWISE_OR_MOD_ASSIGN.has(operator)) {
          if (!isInteger(targetType)) {
            throw error('type.expected_integer', expression.target.range, {
              type: formatType(targetType),
            });
          }
          if (!isInteger(valueType)) {
            throw error('type.expected_integer', expression.value.range, {
              type: formatType(valueType),
            });
          }
        } else if (MUL_DIV_ASSIGN.has(operator)) {
          if (!isArithmetic(targetType) || !isArithmetic(valueType)) {
            throw error('type.invalid_operands', expression.range, { operator });
          }
        }
        return this.#record(expression, targetType);
      }
      case 'conditional': {
        yield* this.#visit(expression.range);
        yield* this.#scalarCondition(expression.test);
        const consequent = yield* this.#expression(expression.consequent);
        const alternative = yield* this.#expression(expression.alternative);
        if (isVoid(consequent) && isVoid(alternative)) return this.#record(expression, VOID_TYPE);
        if (isVoid(consequent)) throw error('type.void_value', expression.consequent.range);
        if (isVoid(alternative)) throw error('type.void_value', expression.alternative.range);
        if (isPointer(consequent) || isPointer(alternative)) {
          const result = commonPointerType(
            consequent,
            this.#isNullConstant(expression.consequent),
            alternative,
            this.#isNullConstant(expression.alternative),
            this.#steps,
            expression.range,
          );
          if (result === undefined) {
            throw error('type.incompatible_types', expression.range, {
              from: formatType(consequent),
              to: formatType(alternative),
            });
          }
          return this.#record(expression, result);
        }
        return this.#record(expression, usualArithmetic(consequent, alternative));
      }
      case 'cast': {
        yield* this.#visit(expression.range);
        const target = yield* this.#resolveTypeName(expression.type, true);
        if (isVoid(target)) {
          yield* this.#expression(expression.operand);
          return this.#record(expression, VOID_TYPE);
        }
        const from = yield* this.#value(expression.operand);
        const verdict = canCast(from, target, this.#isNullConstant(expression.operand));
        if (verdict === 'integer_to_pointer') {
          throw unsupported('integer_to_pointer', expression.range);
        }
        if (verdict === 'incompatible') {
          throw error('type.incompatible_types', expression.range, {
            from: formatType(from),
            to: formatType(target),
          });
        }
        return this.#record(expression, unqualify(target));
      }
      case 'sizeof': {
        yield* this.#visit(expression.range);
        if (expression.operand.kind === 'type_name') {
          const target = yield* this.#resolveTypeName(expression.operand, true);
          if (!isComplete(target)) {
            throw error('type.invalid_sizeof', expression.operand.range, { operator: 'sizeof' });
          }
        } else {
          // `sizeof` never evaluates its operand, so string literals inside it allocate no storage.
          const savedStrings = this.#stringLiterals.length;
          yield* this.#visitSizeofOperand(expression.operand);
          this.#stringLiterals.length = savedStrings;
        }
        return this.#record(expression, SIZE_T_TYPE);
      }
      case 'alignof': {
        yield* this.#visit(expression.range);
        const target = yield* this.#resolveTypeName(expression.type, true);
        if (!isComplete(target)) {
          throw error('type.invalid_sizeof', expression.type.range, { operator: '_Alignof' });
        }
        return this.#record(expression, SIZE_T_TYPE);
      }
      case 'call':
        return yield* this.#call(expression);
    }
  }

  *#visitSizeofOperand(operand: Expression): Gen<void> {
    if (operand.kind === 'string') {
      yield* this.#visit(operand.range);
      const raw = arrayType(CHAR_TYPE, BigInt(operand.bytes.length + 1));
      this.#rawTypes.set(operand, raw);
      this.#record(operand, decay(raw));
      return;
    }
    if (operand.kind === 'name') {
      yield* this.#visit(operand.range);
      const symbol = this.#lookup(operand.name, operand.range);
      if (symbol.kind === 'function' || !isComplete(symbol.type)) {
        throw error('type.invalid_sizeof', operand.range, { operator: 'sizeof' });
      }
      this.#symbols.set(operand, symbol);
      this.#rawTypes.set(operand, symbol.type);
      this.#record(operand, decay(symbol.type));
      return;
    }
    yield* this.#expression(operand);
    const raw = this.#rawTypeOf(operand);
    if (!isComplete(raw)) {
      throw error('type.invalid_sizeof', operand.range, { operator: 'sizeof' });
    }
  }

  /** Checks an lvalue (for `&operand`) and returns its unqualified/qualified object type. */
  *#lvalueType(expression: Expression, allowIncompleteVoid = false): Gen<Type> {
    switch (expression.kind) {
      case 'name': {
        yield* this.#visit(expression.range);
        const symbol = this.#lookup(expression.name, expression.range);
        if (symbol.kind === 'function') throw unsupported('function_pointer', expression.range);
        if (symbol.kind === 'variable' && symbol.builtin === 'stdin') {
          throw error('type.not_addressable', expression.range);
        }
        this.#symbols.set(expression, symbol);
        this.#rawTypes.set(expression, symbol.type);
        this.#record(expression, decay(symbol.type));
        return symbol.type;
      }
      case 'string': {
        yield* this.#expression(expression);
        return this.#rawTypeOf(expression);
      }
      case 'deref': {
        yield* this.#visit(expression.range);
        const opType = yield* this.#value(expression.operand);
        if (!isPointer(opType)) {
          throw error('type.not_pointer', expression.operand.range, { type: formatType(opType) });
        }
        if (!allowIncompleteVoid && isVoid(opType.target)) {
          throw error('type.incomplete_type', expression.range, {
            type: formatType(opType.target),
          });
        }
        this.#rawTypes.set(expression, opType.target);
        this.#record(expression, decay(opType.target));
        return opType.target;
      }
      case 'subscript': {
        yield* this.#expression(expression);
        return this.#rawTypeOf(expression);
      }
      default:
        yield* this.#expression(expression);
        throw error('type.not_addressable', expression.range);
    }
  }

  /** A modifiable lvalue: a non-array, non-const variable, dereference, or subscript. */
  *#modifiableLvalue(expression: Expression): Gen<Type> {
    if (
      expression.kind !== 'name' &&
      expression.kind !== 'deref' &&
      expression.kind !== 'subscript'
    ) {
      yield* this.#expression(expression);
      throw error('type.not_assignable', expression.range);
    }
    if (expression.kind === 'name') {
      yield* this.#visit(expression.range);
      const symbol = this.#lookup(expression.name, expression.range);
      if (symbol.kind !== 'variable' || symbol.builtin !== undefined) {
        throw error('type.not_assignable', expression.range);
      }
      this.#symbols.set(expression, symbol);
      this.#rawTypes.set(expression, symbol.type);
      this.#record(expression, decay(symbol.type));
      if (symbol.type.kind === 'array') throw error('type.not_assignable', expression.range);
      if (isConstType(symbol.type)) {
        throw error('type.const_assign', expression.range, { name: symbol.name });
      }
      return unqualify(symbol.type);
    }
    yield* this.#expression(expression);
    const raw = this.#rawTypeOf(expression);
    if (raw.kind === 'array') throw error('type.not_assignable', expression.range);
    if (isConstType(raw)) throw error('type.const_assign', expression.range, {});
    return unqualify(raw);
  }

  *#call(call: Expression & { kind: 'call' }): Gen<Type> {
    yield* this.#visit(call.range);
    const { callee } = call;
    if (callee.kind !== 'name') {
      yield* this.#expression(callee);
      throw error('type.not_callable', callee.range);
    }
    yield* this.#visit(callee.range);
    const symbol = this.#lookup(callee.name, callee.range, true);
    if (symbol.kind !== 'function') throw error('type.not_callable', callee.range);
    this.#symbols.set(callee, symbol);
    if (!this.#called.has(symbol)) this.#called.set(symbol, callee.range);
    const { params, variadic } = symbol.type;
    for (const [i, arg] of call.args.entries()) {
      if (i >= params.length && !variadic) {
        throw error('type.too_many_arguments', arg.range, { function: symbol.name });
      }
      const argType = yield* this.#value(arg);
      const param = params[i];
      if (param !== undefined) {
        const ok = isPointer(param)
          ? canAssignPointer(param, argType, this.#isNullConstant(arg), this.#steps, arg.range)
          : isArithmetic(param) && isArithmetic(argType);
        if (!ok) {
          throw error('type.argument_type', arg.range, {
            function: symbol.name,
            position: i + 1,
          });
        }
      }
    }
    if (call.args.length < params.length) {
      throw error('type.too_few_arguments', call.range, { function: symbol.name });
    }
    return this.#record(call, symbol.type.returns);
  }

  // Constant expressions (C11 6.6).

  #convertConstant(value: ScalarValue, from: Type, to: Type, range: Range): ScalarValue {
    try {
      return convertValue(value, from, to, range) as ScalarValue;
    } catch (caught) {
      if (caught instanceof DiagnosticError && caught.diagnostic.code === 'ub.float_conversion') {
        throw error('type.constant_overflow', range);
      }
      throw caught;
    }
  }

  #evalConstantInt(expression: Expression): bigint {
    const res = this.#evalConstant(expression, true);
    if (res.kind !== 'scalar' || typeof res.value !== 'bigint') {
      throw error('type.not_constant', expression.range);
    }
    return res.value;
  }

  #evalAddressBase(expression: Expression): ConstantValue {
    const notConstant = () => error('type.not_constant', expression.range);
    switch (expression.kind) {
      case 'string': {
        const slot = this.#strings.get(expression);
        if (slot === undefined) throw notConstant();
        return { kind: 'address', target: 'string', slot, offset: 0n };
      }
      case 'name': {
        const symbol = this.#symbols.get(expression);
        if (symbol?.kind !== 'variable' || symbol.storage !== 'static') throw notConstant();
        if (symbol.type.kind !== 'array') throw notConstant();
        return { kind: 'address', target: 'static', slot: symbol.slot, offset: 0n };
      }
      case 'subscript': {
        const [ptrExpr, idxExpr] = isPointer(this.#typeOf(expression.left))
          ? [expression.left, expression.right]
          : [expression.right, expression.left];
        const base = this.#evalConstant(ptrExpr, false);
        if (base.kind !== 'address') throw notConstant();
        const idx = this.#evalConstantInt(idxExpr);
        const elemSize = sizeOfBig((this.#typeOf(ptrExpr) as Type & { kind: 'pointer' }).target);
        return { ...base, offset: base.offset + idx * elemSize };
      }
      case 'deref':
        return this.#evalConstant(expression.operand, false);
      case 'cast': {
        const val = this.#evalConstant(expression.operand, false);
        if (val.kind === 'address' || val.kind === 'null') return val;
        if (val.value === 0n && this.#isNullConstant(expression.operand)) return { kind: 'null' };
        throw notConstant();
      }
      default:
        return this.#evalConstant(expression, false);
    }
  }

  /**
   * Evaluates a checked constant expression. When `integerOnly` is true (`case`, `_Static_assert`,
   * array lengths), C11 6.6p6 forbids floating operands except an immediate floating constant under a cast.
   */
  #evalConstant(expression: Expression, integerOnly: boolean): ConstantValue {
    const notConstant = () => error('type.not_constant', expression.range);
    const overflow = () => error('type.constant_overflow', expression.range);
    const checkedSigned = (value: bigint, type: Type): bigint => {
      const base = (type as Type & { kind: 'scalar' }).base as IntegerBaseType;
      if (value < minOf(base) || value > maxOf(base)) throw overflow();
      return value;
    };
    const scalar = (value: ScalarValue): ConstantValue => ({ kind: 'scalar', value });
    const asScalar = (val: ConstantValue): ScalarValue => {
      if (val.kind !== 'scalar') throw notConstant();
      return val.value;
    };

    switch (expression.kind) {
      case 'constant':
        if (integerOnly && isFloating(expression.type)) throw notConstant();
        return scalar(expression.value);
      case 'string': {
        if (integerOnly) throw notConstant();
        const slot = this.#strings.get(expression);
        if (slot === undefined) throw notConstant();
        return { kind: 'address', target: 'string', slot, offset: 0n };
      }
      case 'name': {
        if (integerOnly) throw notConstant();
        const symbol = this.#symbols.get(expression);
        if (
          symbol?.kind === 'variable' &&
          symbol.storage === 'static' &&
          symbol.type.kind === 'array'
        ) {
          return { kind: 'address', target: 'static', slot: symbol.slot, offset: 0n };
        }
        throw notConstant();
      }
      case 'address': {
        if (integerOnly) throw notConstant();
        if (expression.operand.kind === 'name') {
          const symbol = this.#symbols.get(expression.operand);
          if (symbol?.kind !== 'variable' || symbol.storage !== 'static') throw notConstant();
          return { kind: 'address', target: 'static', slot: symbol.slot, offset: 0n };
        }
        if (expression.operand.kind === 'string') {
          const slot = this.#strings.get(expression.operand);
          if (slot === undefined) throw notConstant();
          return { kind: 'address', target: 'string', slot, offset: 0n };
        }
        if (expression.operand.kind === 'subscript' || expression.operand.kind === 'deref') {
          return this.#evalAddressBase(expression.operand);
        }
        throw notConstant();
      }
      case 'sizeof': {
        const operandType =
          expression.operand.kind === 'type_name'
            ? (this.#resolvedTypes.get(expression.operand) as Type)
            : this.#rawTypeOf(expression.operand);
        return scalar(sizeOfBig(operandType));
      }
      case 'alignof': {
        const target = this.#resolvedTypes.get(expression.type) as Type;
        return scalar(BigInt(alignOf(target)));
      }
      case 'cast': {
        const to = unqualify(this.#resolvedTypes.get(expression.type) as Type);
        if (isPointer(to)) {
          if (integerOnly) throw notConstant();
          const val = this.#evalConstant(expression.operand, false);
          if (val.kind === 'null' || val.kind === 'address') return val;
          if (val.value === 0n && this.#isNullConstant(expression.operand)) return { kind: 'null' };
          throw notConstant();
        }
        if (!isArithmetic(to)) throw notConstant();
        if (integerOnly && !isInteger(to)) throw notConstant();
        const allowFloatLeaf =
          integerOnly &&
          expression.operand.kind === 'constant' &&
          isFloating(expression.operand.type);
        const val = asScalar(
          this.#evalConstant(expression.operand, integerOnly && !allowFloatLeaf),
        );
        const from =
          expression.operand.kind === 'constant'
            ? expression.operand.type
            : this.#typeOf(expression.operand);
        return scalar(this.#convertConstant(val, from, to, expression.range));
      }
      case 'unary': {
        const raw = this.#evalConstant(expression.operand, integerOnly);
        if (expression.operator === '!') {
          if (raw.kind === 'null') return scalar(1n);
          if (raw.kind === 'address') return scalar(0n);
          return scalar(
            (typeof raw.value === 'bigint' ? raw.value === 0n : raw.value === 0) ? 1n : 0n,
          );
        }
        const val = asScalar(raw);
        const opType = integerPromote(this.#typeOf(expression.operand));
        if (expression.operator === '+') {
          return scalar(isFloating(opType) ? (val as number) : (val as bigint));
        }
        if (expression.operator === '~') {
          const base = (opType as Type & { kind: 'scalar' }).base as IntegerBaseType;
          const bits = bitsOf(base);
          const inverted = ~(val as bigint);
          return scalar(
            isSigned(base) ? BigInt.asIntN(bits, inverted) : BigInt.asUintN(bits, inverted),
          );
        }
        // '-'
        if (isFloating(opType)) {
          const neg = -(val as number);
          return scalar(opType.base === 'float' ? Math.fround(neg) : neg);
        }
        const neg = -(val as bigint);
        const base = (opType as Type & { kind: 'scalar' }).base as IntegerBaseType;
        return scalar(
          isSigned(base) ? checkedSigned(neg, opType) : BigInt.asUintN(bitsOf(base), neg),
        );
      }
      case 'conditional': {
        const test = this.#evalConstant(expression.test, integerOnly);
        const truthy =
          test.kind === 'address'
            ? true
            : test.kind === 'null'
              ? false
              : typeof test.value === 'bigint'
                ? test.value !== 0n
                : test.value !== 0;
        const branch = truthy ? expression.consequent : expression.alternative;
        const res = this.#evalConstant(branch, integerOnly);
        const targetType = this.#typeOf(expression);
        if (isPointer(targetType)) {
          if (res.kind === 'null' || res.kind === 'address') return res;
          if (res.value === 0n && this.#isNullConstant(branch)) return { kind: 'null' };
          throw notConstant();
        }
        return scalar(
          this.#convertConstant(asScalar(res), this.#typeOf(branch), targetType, expression.range),
        );
      }
      case 'binary': {
        const { operator } = expression;
        if (operator === ',') throw notConstant();
        const rawLeft = this.#evalConstant(expression.left, integerOnly);
        const truthy = (v: ConstantValue) =>
          v.kind === 'address'
            ? true
            : v.kind === 'null'
              ? false
              : typeof v.value === 'bigint'
                ? v.value !== 0n
                : v.value !== 0;
        if (operator === '&&' && !truthy(rawLeft)) return scalar(0n);
        if (operator === '||' && truthy(rawLeft)) return scalar(1n);
        const rawRight = this.#evalConstant(expression.right, integerOnly);
        if (operator === '&&' || operator === '||') return scalar(truthy(rawRight) ? 1n : 0n);

        const leftType = this.#typeOf(expression.left);
        const rightType = this.#typeOf(expression.right);
        if (operator === '+' && (isPointer(leftType) || isPointer(rightType))) {
          if (integerOnly) throw notConstant();
          const [ptrVal, ptrType, intVal] = isPointer(leftType)
            ? [rawLeft, leftType, asScalar(rawRight) as bigint]
            : [rawRight, rightType, asScalar(rawLeft) as bigint];
          const elemSize = sizeOfBig((ptrType as Type & { kind: 'pointer' }).target);
          if (ptrVal.kind === 'null') {
            if (intVal === 0n) return ptrVal;
            throw notConstant();
          }
          if (ptrVal.kind !== 'address') throw notConstant();
          return { ...ptrVal, offset: ptrVal.offset + intVal * elemSize };
        }
        if (operator === '-' && isPointer(leftType) && isInteger(rightType)) {
          if (integerOnly) throw notConstant();
          const intVal = asScalar(rawRight) as bigint;
          const elemSize = sizeOfBig(leftType.target);
          if (rawLeft.kind === 'null') {
            if (intVal === 0n) return rawLeft;
            throw notConstant();
          }
          if (rawLeft.kind !== 'address') throw notConstant();
          return { ...rawLeft, offset: rawLeft.offset - intVal * elemSize };
        }
        if (
          (operator === '==' || operator === '!=') &&
          (isPointer(leftType) || isPointer(rightType))
        ) {
          if (rawLeft.kind === 'null' && rawRight.kind === 'null') {
            return scalar(operator === '==' ? 1n : 0n);
          }
          if (
            rawLeft.kind === 'address' &&
            rawRight.kind === 'address' &&
            rawLeft.target === rawRight.target &&
            rawLeft.slot === rawRight.slot
          ) {
            const eq = rawLeft.offset === rawRight.offset;
            return scalar(operator === '==' ? BigInt(Number(eq)) : BigInt(Number(!eq)));
          }
          if (
            (rawLeft.kind === 'null' && rawRight.kind === 'address') ||
            (rawRight.kind === 'null' && rawLeft.kind === 'address')
          ) {
            return scalar(operator === '==' ? 0n : 1n);
          }
          throw notConstant();
        }
        if (isPointer(leftType) || isPointer(rightType)) throw notConstant();

        const leftScalar = asScalar(rawLeft);
        const rightScalar = asScalar(rawRight);
        if (operator === '<<' || operator === '>>') {
          const opType = integerPromote(leftType);
          const base = (opType as Type & { kind: 'scalar' }).base as IntegerBaseType;
          const left = convertValue(leftScalar, leftType, opType, expression.range) as bigint;
          const right = rightScalar as bigint;
          const width = BigInt(bitsOf(base));
          if (right < 0n || right >= width) throw overflow();
          if (operator === '<<') {
            if (isSigned(base)) {
              if (left < 0n) throw overflow();
              const shifted = left << right;
              if (shifted > maxOf(base)) throw overflow();
              return scalar(shifted);
            }
            return scalar(BigInt.asUintN(bitsOf(base), left << right));
          }
          return scalar(left >> right);
        }
        const opType = usualArithmetic(leftType, rightType);
        const left = this.#convertConstant(leftScalar, leftType, opType, expression.range);
        const right = this.#convertConstant(rightScalar, rightType, opType, expression.range);
        if (['==', '!=', '<', '>', '<=', '>='].includes(operator)) {
          switch (operator) {
            case '==':
              return scalar(BigInt(Number(left === right)));
            case '!=':
              return scalar(BigInt(Number(left !== right)));
            case '<':
              return scalar(BigInt(Number(left < right)));
            case '>':
              return scalar(BigInt(Number(left > right)));
            case '<=':
              return scalar(BigInt(Number(left <= right)));
            case '>=':
              return scalar(BigInt(Number(left >= right)));
          }
        }
        if (isFloating(opType)) {
          const l = left as number;
          const r = right as number;
          let res: number;
          switch (operator) {
            case '+':
              res = l + r;
              break;
            case '-':
              res = l - r;
              break;
            case '*':
              res = l * r;
              break;
            case '/':
              res = l / r;
              break;
            default:
              throw notConstant();
          }
          return scalar(opType.base === 'float' ? Math.fround(res) : res);
        }
        const l = left as bigint;
        const r = right as bigint;
        const base = (opType as Type & { kind: 'scalar' }).base as IntegerBaseType;
        const bits = bitsOf(base);
        const signed = isSigned(base);
        const wrapOrCheck = (v: bigint): bigint =>
          signed ? checkedSigned(v, opType) : BigInt.asUintN(bits, v);
        switch (operator) {
          case '+':
            return scalar(wrapOrCheck(l + r));
          case '-':
            return scalar(wrapOrCheck(l - r));
          case '*':
            return scalar(wrapOrCheck(l * r));
          case '/':
          case '%': {
            if (r === 0n) throw notConstant();
            const quotient = wrapOrCheck(l / r);
            return scalar(operator === '/' ? quotient : wrapOrCheck(l % r));
          }
          case '&':
            return scalar(wrapOrCheck(l & r));
          case '|':
            return scalar(wrapOrCheck(l | r));
          case '^':
            return scalar(wrapOrCheck(l ^ r));
          default:
            throw notConstant();
        }
      }
      default:
        throw notConstant();
    }
  }
}

/**
 * Evaluates an integer constant expression using an existing expression-type map (used by
 * bytecode compilation for `switch` labels, without charging steps).
 */
export function constantValue(expression: Expression, _types?: Map<Expression, Type>): bigint {
  // Kept for unit compatibility; the checker stores converted switch case values in `Program.cases`.
  if (expression.kind === 'constant' && typeof expression.value === 'bigint') {
    return expression.value;
  }
  throw new Error('constantValue called without checked Program.cases');
}
