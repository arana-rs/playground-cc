// The checker: names, types and the other constraints of the C that 0.5 accepts, before the run
// (design/language.md#checks). Like the parser, it is a generator that pauses between slices and
// charges one step per syntax node checked.
import type {
  BaseSpecifier,
  Block,
  Declaration,
  Declarator,
  DeclaratorPart,
  Expression,
  FunctionDefinition,
  Include,
  Initializer,
  Parameters,
  Statement,
  StaticAssert,
  TranslationUnit,
  TypeName,
} from './ast';
import { type DiagnosticCode, DiagnosticError, type Position, type Range } from './diagnostic';
import {
  HEADER_FUNCTIONS,
  isUnsupportedFunction,
  type LibraryFunction,
  SUBSET_FUNCTIONS,
} from './library';
import type { Limits } from './limits';
import { span } from './parser';
import type { Steps } from './steps';
import {
  type ArrayType,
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
  containsConst,
  convertValue,
  decay,
  type EnumDef,
  enumType,
  FILE_PTR_TYPE,
  type FunctionType,
  formatType,
  functionType,
  HEADER_TYPES,
  INT_TYPE,
  type IntegerBaseType,
  integerBase,
  integerPromote,
  isAggregate,
  isArithmetic,
  isCharType,
  isComplete,
  isFloating,
  isFunction,
  isFunctionPointer,
  isInteger,
  isOpaque,
  isPointer,
  isRecord,
  isScalar,
  isSigned,
  isVoid,
  type MemberInfo,
  maxOf,
  minOf,
  PTRDIFF_T_TYPE,
  pointerType,
  qualifyConst,
  type RecordDef,
  type RecordType,
  recordType,
  type ScalarValue,
  SIZE_T_TYPE,
  sameType,
  scalarType,
  sizeOf,
  sizeOfBig,
  type Type,
  typeDepth,
  unqualify,
  usualArithmetic,
  VOID_TYPE,
  withAlias,
} from './types';

// Local check so `isConstType` can stay focused on runtime read-only storage vs compile-time const.
function hasDirectConst(type: Type): boolean {
  return Boolean(type.const);
}

type Gen<T> = Generator<void, T, void>;

export type { FunctionType } from './types';

function toFunctionType(lib: LibraryFunction): FunctionType {
  return functionType(lib.returns, lib.params, lib.variadic);
}

export interface VariableSymbol {
  kind: 'variable';
  name: string;
  type: Type;
  storage: 'local' | 'static';
  linkage?: 'external' | 'internal';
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
    }
  | { readonly kind: 'function'; readonly fn: FunctionSymbol };

export type StaticInitWrite =
  | {
      readonly kind: 'scalar';
      readonly byteOffset: number;
      readonly type: Type;
      readonly value: ConstantValue;
    }
  | { readonly kind: 'bytes'; readonly byteOffset: number; readonly bytes: Uint8Array }
  | { readonly kind: 'zero'; readonly byteOffset: number; readonly size: number };

export interface StaticVariable {
  slot: number;
  name: string;
  type: Type;
  writes: StaticInitWrite[];
  linkage?: 'external' | 'internal';
  file?: string;
  range?: Range;
  fn?: FunctionSymbol;
}

export type AggregateInitOp =
  | {
      readonly kind: 'value';
      readonly byteOffset: number;
      readonly type: Type;
      readonly expr: Expression;
    }
  | {
      readonly kind: 'bytes';
      readonly byteOffset: number;
      readonly bytes: Uint8Array;
      readonly padSize: number;
    }
  | { readonly kind: 'zero'; readonly byteOffset: number; readonly size: number };

export type InitPlan =
  | { readonly kind: 'value'; readonly expr: Expression }
  | { readonly kind: 'string'; readonly bytes: Uint8Array }
  | { readonly kind: 'aggregate'; readonly ops: AggregateInitOp[] };

export interface FunctionSymbol {
  kind: 'function';
  name: string;
  type: FunctionType;
  storage?: 'static';
  file?: string;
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

export interface EnumConstantSymbol {
  kind: 'enum_constant';
  name: string;
  value: bigint;
  range: Range;
}

export type Symbol = VariableSymbol | FunctionSymbol | TypedefSymbol | EnumConstantSymbol;

export type TagDef = RecordDef | (EnumDef & { readonly kind: 'enum' });

export interface OrdinaryBinding {
  readonly name: string;
  readonly symbol: Symbol;
  /** Source position after which this binding is visible in its lexical scope. */
  readonly declaredAfter: Position;
}

export interface TagBinding {
  readonly name: string;
  readonly def: TagDef;
  /** Source position after which this tag binding is visible in its lexical scope. */
  readonly declaredAfter: Position;
}

export interface LexicalScope {
  readonly id: number;
  readonly parentId: number | undefined;
  readonly range: Range;
  readonly fn?: FunctionSymbol;
  readonly ordinary: readonly OrdinaryBinding[];
  readonly tags: readonly TagBinding[];
}

interface MutableLexicalScope {
  readonly id: number;
  readonly parentId: number | undefined;
  range: Range;
  fn?: FunctionSymbol;
  readonly ordinary: OrdinaryBinding[];
  readonly tags: TagBinding[];
}

interface SwitchContext {
  promoted: Type;
  values: Set<bigint>;
  hasDefault: boolean;
}

export interface StringLiteral {
  readonly bytes: Uint8Array;
  readonly range: Range;
}

/** A checked program: names, expression types, static storage, members, and `case`/`offsetof` values. */
export interface Program {
  unit: TranslationUnit;
  units: readonly TranslationUnit[];
  main: FunctionSymbol;
  mainHasArgs: boolean;
  symbols: Map<object, Symbol>;
  types: Map<Expression, Type>;
  rawTypes: Map<Expression, Type>;
  resolvedTypes: Map<TypeName, Type>;
  initializers: Map<Declarator, InitPlan>;
  strings: Map<Expression, number>;
  stringLiterals: StringLiteral[];
  statics: StaticVariable[];
  cases: Map<Statement, bigint>;
  members: Map<Expression, MemberInfo>;
  offsetofs: Map<Expression, bigint>;
  functions: ReadonlyMap<string, FunctionSymbol>;
  allFunctions: readonly FunctionSymbol[];
  codeFunctions: readonly FunctionSymbol[];
  scopes: readonly LexicalScope[];
  hasOffsetof: boolean;
  hasOffsetofByFile: ReadonlyMap<string, boolean>;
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

interface ExternalVarEntry {
  slot: number;
  type: Type;
  defined: boolean;
  definedRange?: Range;
  firstUse?: Range;
}

interface TuGlobalEntry {
  symbol: VariableSymbol;
  linkage: 'external' | 'internal';
  initialized: boolean;
  tentative: boolean;
  defRange: Range;
}

interface TuFuncEntry {
  symbol: FunctionSymbol;
  linkage: 'external' | 'internal';
  canonical: FunctionSymbol;
}

export class Checker {
  /** The step count at which the checker pauses until the next slice. */
  pauseAt = 0;
  readonly #units: TranslationUnit[];
  readonly #checkedUnits: TranslationUnit[] = [];
  readonly #steps: Steps;
  readonly #limits: Readonly<Limits>;
  readonly #scopes: Map<string, Symbol>[] = [];
  readonly #tagScopes: Map<string, TagDef>[] = [];
  readonly #lexicalScopes: (MutableLexicalScope | undefined)[] = [];
  readonly #allScopes: MutableLexicalScope[] = [];
  readonly #externalVars = new Map<string, ExternalVarEntry>();
  readonly #externalFuncs = new Map<string, FunctionSymbol>();
  readonly #canonicalFn = new WeakMap<FunctionSymbol, FunctionSymbol>();
  readonly #allFunctions: FunctionSymbol[] = [];
  readonly #allStaticSymbols: VariableSymbol[] = [];
  readonly #tuGlobals = new Map<string, TuGlobalEntry>();
  readonly #tuFunctions = new Map<string, TuFuncEntry>();
  readonly #tuLinkage = new Map<string, 'external' | 'internal'>();
  readonly #tuExternVarTypes = new Map<string, { type: Type; range: Range }>();
  readonly #tuExternFuncTypes = new Map<string, { type: FunctionType; range: Range }>();
  readonly #allExternVarDecls: { name: string; type: Type; range: Range }[] = [];
  readonly #allExternFuncDecls: { name: string; type: FunctionType; range: Range }[] = [];
  readonly #statics: StaticVariable[] = [];
  /** Functions in the order of their first call, with where that call is. */
  readonly #called = new Map<FunctionSymbol, Range>();
  readonly #symbols = new Map<object, Symbol>();
  readonly #types = new Map<Expression, Type>();
  readonly #rawTypes = new Map<Expression, Type>();
  readonly #resolvedTypes = new Map<TypeName, Type>();
  readonly #initializers = new Map<Declarator, InitPlan>();
  readonly #strings = new Map<Expression, number>();
  readonly #stringLiterals: StringLiteral[] = [];
  readonly #cases = new Map<Statement, bigint>();
  readonly #members = new Map<Expression, MemberInfo>();
  readonly #offsetofs = new Map<Expression, bigint>();
  readonly #switches: SwitchContext[] = [];
  #currentFile = '';
  #nextTagId = 1;
  #function: FunctionSymbol | undefined;
  #returns: Type = INT_TYPE;
  #mainHasArgs = false;
  #hasOffsetof = false;
  readonly #hasOffsetofByFile = new Map<string, boolean>();
  #loops = 0;
  #unevaluatedDepth = 0;

  constructor(
    unitOrUnits: TranslationUnit | readonly TranslationUnit[],
    steps: Steps,
    limits: Readonly<Limits>,
  ) {
    this.#units = Array.isArray(unitOrUnits) ? [...unitOrUnits] : [unitOrUnits];
    this.#steps = steps;
    this.#limits = limits;
  }

  *check(): Gen<Program> {
    for (const unit of this.#units) {
      yield* this.checkUnit(unit);
    }
    return this.link();
  }

  *checkUnit(unit: TranslationUnit): Gen<void> {
    this.#currentFile = unit.file;
    this.#scopes.length = 0;
    this.#tagScopes.length = 0;
    this.#lexicalScopes.length = 0;
    this.#tuGlobals.clear();
    this.#tuFunctions.clear();
    this.#tuLinkage.clear();
    this.#tuExternVarTypes.clear();
    this.#tuExternFuncTypes.clear();
    this.#switches.length = 0;
    this.#function = undefined;
    this.#returns = INT_TYPE;
    this.#loops = 0;
    this.#unevaluatedDepth = 0;

    this.#pushScope(unit.range);
    for (const item of unit.items) {
      if (item.kind === 'include') yield* this.#include(item);
      else if (item.kind === 'static_assert') yield* this.#staticAssert(item);
      else if (item.kind === 'declaration') yield* this.#declaration(item);
      else yield* this.#definition(item);
    }

    // Finalize tentative definitions and incomplete arrays within this translation unit.
    for (const [name, global] of this.#tuGlobals) {
      if (!global.initialized && !global.tentative) continue;
      if (!isComplete(global.symbol.type)) {
        if (global.linkage === 'internal' || global.symbol.type.kind !== 'array') {
          throw error('type.incomplete_type', global.defRange, {
            type: formatType(global.symbol.type),
          });
        }
        const completed = arrayType(global.symbol.type.element, 1n);
        global.symbol.type = completed;
        const ext = this.#externalVars.get(name) as ExternalVarEntry;
        const combined = compositeType(ext.type, completed, this.#steps, global.defRange, true);
        if (combined === undefined) {
          throw error('type.conflicting_types', global.defRange, { name });
        }
        ext.type = combined;
        (this.#statics[ext.slot] as StaticVariable).type = combined;
        this.#tuExternVarTypes.set(name, { type: completed, range: global.defRange });
      }
      if (global.linkage === 'external') {
        const ext = this.#externalVars.get(name) as ExternalVarEntry;
        if (ext.defined) {
          throw error('name.redefined', global.defRange, { name });
        }
        ext.defined = true;
        ext.definedRange = global.defRange;
        const entry = this.#statics[ext.slot] as StaticVariable;
        entry.range = global.defRange;
        entry.file = this.#currentFile;
      }
    }

    for (const [name, entry] of this.#tuExternVarTypes) {
      this.#allExternVarDecls.push({ name, type: entry.type, range: entry.range });
    }
    for (const [name, entry] of this.#tuExternFuncTypes) {
      this.#allExternFuncDecls.push({ name, type: entry.type, range: entry.range });
    }
    this.#popScope();
    this.#checkedUnits.push(unit);
  }

  link(): Program {
    // Re-verify cross-TU compatibility now that every TU's structs, unions, and enums are complete.
    const mergedVarTypes = new Map<string, Type>();
    for (const decl of this.#allExternVarDecls) {
      const prev = mergedVarTypes.get(decl.name);
      if (prev === undefined) {
        mergedVarTypes.set(decl.name, decl.type);
        continue;
      }
      const combined = compositeType(prev, decl.type, this.#steps, decl.range, true);
      if (combined === undefined) {
        throw error('type.conflicting_types', decl.range, { name: decl.name });
      }
      mergedVarTypes.set(decl.name, combined);
    }
    for (const [name, merged] of mergedVarTypes) {
      const ext = this.#externalVars.get(name);
      if (ext !== undefined) {
        ext.type = merged;
        (this.#statics[ext.slot] as StaticVariable).type = merged;
      }
    }

    const mergedFuncTypes = new Map<string, FunctionType>();
    for (const decl of this.#allExternFuncDecls) {
      const prev = mergedFuncTypes.get(decl.name);
      if (prev === undefined) {
        mergedFuncTypes.set(decl.name, decl.type);
        continue;
      }
      if (!this.#sameFunctionType(prev, decl.type, decl.range, true)) {
        throw error('type.conflicting_types', decl.range, { name: decl.name });
      }
      const combined = this.#compositeFunctionType(prev, decl.type, decl.range, true);
      if (combined !== undefined) mergedFuncTypes.set(decl.name, combined);
    }
    for (const [name, merged] of mergedFuncTypes) {
      const fn = this.#externalFuncs.get(name);
      if (fn !== undefined && fn.definition === undefined) {
        fn.type = merged;
      }
    }

    // Check external variables for function collisions and undefined uses, and prune unused externs.
    const unusedSlots = new Set<number>();
    for (const [name, ext] of this.#externalVars) {
      const fn = this.#externalFuncs.get(name);
      if (
        fn !== undefined &&
        (fn.definition !== undefined || this.#called.has(fn) || fn.library === undefined)
      ) {
        if (ext.defined && fn.definition !== undefined) {
          throw error('name.redefined', ext.definedRange ?? fn.definition.declarator.nameRange, {
            name,
          });
        }
        throw error(
          'type.conflicting_types',
          ext.firstUse ?? ext.definedRange ?? this.#statics[ext.slot]?.range ?? fn.range,
          { name },
        );
      }
      if (!ext.defined) {
        if (ext.firstUse !== undefined) {
          throw error('name.undefined_variable', ext.firstUse, { name });
        }
        unusedSlots.add(ext.slot);
      }
    }

    if (unusedSlots.size > 0) {
      const slotMap = new Map<number, number>();
      const kept: StaticVariable[] = [];
      for (const entry of this.#statics) {
        if (unusedSlots.has(entry.slot)) continue;
        const newSlot = kept.length;
        slotMap.set(entry.slot, newSlot);
        entry.slot = newSlot;
        kept.push(entry);
      }
      for (const symbol of this.#allStaticSymbols) {
        const mapped = slotMap.get(symbol.slot);
        // -2 is reserved for stdin and -1 for argv in Interpreter.staticBlock.
        symbol.slot = mapped !== undefined ? mapped : -3;
      }
      for (const entry of kept) {
        for (let i = 0; i < entry.writes.length; i++) {
          const write = entry.writes[i] as StaticInitWrite;
          if (
            write.kind === 'scalar' &&
            write.value.kind === 'address' &&
            write.value.target === 'static'
          ) {
            const mapped = slotMap.get(write.value.slot);
            if (mapped !== undefined) {
              entry.writes[i] = { ...write, value: { ...write.value, slot: mapped } };
            }
          }
        }
      }
      this.#statics.length = 0;
      this.#statics.push(...kept);
    }

    // What a linker would find: each function called must be defined or be the library's.
    for (const [fn, call] of this.#called) {
      if (fn.definition !== undefined || fn.library !== undefined) continue;
      if (fn.storage === 'static') {
        throw error('name.undefined_function', call, { name: fn.name });
      }
      const library = SUBSET_FUNCTIONS.get(fn.name);
      if (
        library !== undefined &&
        this.#sameFunctionType(fn.type, toFunctionType(library), call, true)
      ) {
        fn.library = library;
      } else if (isUnsupportedFunction(fn.name)) {
        throw error('unsupported.function', call, { name: fn.name });
      } else throw error('name.undefined_function', call, { name: fn.name });
    }

    const main = this.#externalFuncs.get('main');
    if (main?.definition === undefined) throw error('name.missing_main', undefined);

    let totalStatic = 0n;
    for (const entry of this.#statics) totalStatic += sizeOfBig(entry.type);
    for (const entry of this.#stringLiterals) totalStatic += BigInt(entry.bytes.length + 1);
    if (totalStatic > BigInt(this.#limits.staticData)) {
      throw error('limit.static_data', undefined, { limit: this.#limits.staticData });
    }

    const functions = new Map<string, FunctionSymbol>(this.#externalFuncs);
    for (const fn of this.#allFunctions) {
      if (!functions.has(fn.name)) functions.set(fn.name, fn);
    }

    const codeFunctions: FunctionSymbol[] = [];
    const seenCode = new Set<FunctionSymbol>();
    for (const fn of this.#allFunctions) {
      if (!seenCode.has(fn)) {
        seenCode.add(fn);
        codeFunctions.push(fn);
      }
    }
    const libOrder = new Map<string, number>();
    let libIndex = 0;
    for (const name of SUBSET_FUNCTIONS.keys()) libOrder.set(name, libIndex++);
    const calledLibs: FunctionSymbol[] = [];
    for (const fn of this.#called.keys()) {
      if (fn.definition === undefined && fn.library !== undefined && !fn.library.variadic) {
        if (!seenCode.has(fn)) {
          seenCode.add(fn);
          calledLibs.push(fn);
        }
      }
    }
    calledLibs.sort(
      (a, b) =>
        (libOrder.get(a.library?.name ?? '') ?? 0) - (libOrder.get(b.library?.name ?? '') ?? 0),
    );
    codeFunctions.push(...calledLibs);

    return {
      unit: this.#checkedUnits[0] as TranslationUnit,
      units: this.#checkedUnits,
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
      members: this.#members,
      offsetofs: this.#offsetofs,
      functions,
      allFunctions: this.#allFunctions,
      codeFunctions,
      scopes: this.#allScopes,
      hasOffsetof: this.#hasOffsetof,
      hasOffsetofByFile: this.#hasOffsetofByFile,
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

  get #tagScope(): Map<string, TagDef> {
    return this.#tagScopes[this.#tagScopes.length - 1] as Map<string, TagDef>;
  }

  #pushScope(range: Range, record = true): void {
    this.#scopes.push(new Map());
    this.#tagScopes.push(new Map());
    if (!record) {
      this.#lexicalScopes.push(undefined);
      return;
    }
    const parent = this.#findParentScope();
    const lexical: MutableLexicalScope = {
      id: this.#allScopes.length,
      parentId: parent?.id,
      range,
      ordinary: [],
      tags: [],
    };
    this.#lexicalScopes.push(lexical);
    this.#allScopes.push(lexical);
  }

  #findParentScope(): MutableLexicalScope | undefined {
    for (let i = this.#lexicalScopes.length - 1; i >= 0; i--) {
      const scope = this.#lexicalScopes[i];
      if (scope !== undefined) return scope;
    }
    return undefined;
  }

  #popScope(): void {
    this.#scopes.pop();
    this.#tagScopes.pop();
    this.#lexicalScopes.pop();
  }

  #setOrdinary(name: string, symbol: Symbol, declaredAfter: Position): void {
    this.#scope.set(name, symbol);
    const lexical = this.#lexicalScopes[this.#lexicalScopes.length - 1];
    if (lexical === undefined) return;
    if (!lexical.ordinary.some((entry) => entry.name === name)) {
      lexical.ordinary.push({ name, symbol, declaredAfter });
    }
  }

  #setTag(name: string, def: TagDef, declaredAfter: Position): void {
    this.#tagScope.set(name, def);
    const lexical = this.#lexicalScopes[this.#lexicalScopes.length - 1];
    if (lexical === undefined) return;
    if (!lexical.tags.some((entry) => entry.name === name)) {
      lexical.tags.push({ name, def, declaredAfter });
    }
  }

  #lookupTag(name: string): TagDef | undefined {
    for (let i = this.#tagScopes.length - 1; i >= 0; i--) {
      const def = this.#tagScopes[i]?.get(name);
      if (def !== undefined) return def;
    }
    return undefined;
  }

  #lookupTypedef(name: string, range: Range): Type {
    for (let i = this.#scopes.length - 1; i >= 0; i--) {
      const symbol = this.#scopes[i]?.get(name);
      if (symbol !== undefined) {
        if (symbol.kind !== 'typedef') throw error('name.undeclared', range, { name });
        return symbol.type;
      }
    }
    throw error('name.undeclared', range, { name });
  }

  #sameFunctionType(a: FunctionType, b: FunctionType, range: Range, crossTU = false): boolean {
    return compatibleTypes(a, b, false, this.#steps, range, crossTU);
  }

  #compositeFunctionType(
    a: FunctionType,
    b: FunctionType,
    range: Range,
    crossTU = false,
  ): FunctionType | undefined {
    const merged = compositeType(a, b, this.#steps, range, crossTU);
    return merged !== undefined && isFunction(merged) ? merged : undefined;
  }

  #recordFunctionUse(symbol: FunctionSymbol, range: Range): FunctionSymbol {
    const canonical = this.#canonicalFn.get(symbol) ?? symbol;
    if (this.#unevaluatedDepth === 0 && !this.#called.has(canonical)) {
      this.#called.set(canonical, range);
    }
    return canonical;
  }

  #lookupVisible(name: string): Symbol | undefined {
    for (let i = this.#scopes.length - 1; i >= 0; i--) {
      const symbol = this.#scopes[i]?.get(name);
      if (symbol !== undefined) return symbol;
    }
    return undefined;
  }

  #recordExternalVarUse(symbol: VariableSymbol, range: Range): void {
    if (this.#unevaluatedDepth > 0 || symbol.linkage !== 'external') return;
    const ext = this.#externalVars.get(symbol.name);
    if (ext !== undefined && ext.firstUse === undefined) ext.firstUse = range;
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
    storage: 'static' | 'extern' | undefined,
    range: Range,
    inBlock = false,
  ): FunctionSymbol {
    if (name === 'main' && storage === 'static') {
      throw error('syntax.invalid_storage_class', range);
    }
    const existingInScope = this.#scope.get(name);
    if (existingInScope !== undefined && existingInScope.kind !== 'function') {
      throw error('name.redefined', range, { name });
    }
    const tuFunc = this.#tuFunctions.get(name);
    const prevLinkage = this.#tuLinkage.get(name);
    let linkage: 'external' | 'internal';
    if (inBlock) {
      const visible = this.#lookupVisible(name);
      if (visible !== undefined && visible.kind === 'function' && visible.storage === 'static') {
        linkage = 'internal';
      } else if (
        visible !== undefined &&
        visible.kind === 'variable' &&
        visible.linkage !== undefined
      ) {
        throw error('name.redefined', range, { name });
      } else {
        if (prevLinkage === 'internal') {
          throw error('syntax.invalid_storage_class', range);
        }
        linkage = 'external';
      }
    } else if (storage === 'static') {
      if (prevLinkage === 'external') {
        throw error('syntax.invalid_storage_class', range);
      }
      linkage = 'internal';
    } else if (tuFunc?.linkage === 'internal') {
      linkage = 'internal';
    } else {
      if (prevLinkage === 'internal' && tuFunc === undefined) {
        throw error('name.redefined', range, { name });
      }
      linkage = 'external';
    }

    if (linkage === 'internal') {
      if (tuFunc !== undefined) {
        if (!this.#sameFunctionType(tuFunc.symbol.type, type, range, false)) {
          throw error('type.conflicting_types', range, { name });
        }
        tuFunc.symbol.type =
          this.#compositeFunctionType(tuFunc.symbol.type, type, range, false) ?? type;
        this.#setOrdinary(name, tuFunc.symbol, range.start);
        return tuFunc.symbol;
      }
      const fn: FunctionSymbol = {
        kind: 'function',
        name,
        type,
        storage: 'static',
        file: this.#currentFile,
        range,
        locals: [],
      };
      this.#tuFunctions.set(name, { symbol: fn, linkage: 'internal', canonical: fn });
      this.#tuLinkage.set(name, 'internal');
      this.#setOrdinary(name, fn, range.start);
      return fn;
    }

    if (this.#tuExternVarTypes.has(name)) {
      throw error('name.redefined', range, { name });
    }
    const prevTuType = this.#tuExternFuncTypes.get(name);
    if (prevTuType !== undefined && !this.#sameFunctionType(prevTuType.type, type, range, false)) {
      throw error('type.conflicting_types', range, { name });
    }
    let canonical = this.#externalFuncs.get(name);
    if (canonical === undefined) {
      canonical = {
        kind: 'function',
        name,
        type,
        file: this.#currentFile,
        range,
        locals: [],
      };
      this.#externalFuncs.set(name, canonical);
    } else {
      if (!this.#sameFunctionType(canonical.type, type, range, true)) {
        throw error('type.conflicting_types', range, { name });
      }
      if (canonical.definition === undefined) {
        canonical.type =
          this.#compositeFunctionType(canonical.type, type, range, true) ?? canonical.type;
      }
    }

    let tuSymbol: FunctionSymbol;
    if (tuFunc !== undefined) {
      tuFunc.symbol.type =
        this.#compositeFunctionType(tuFunc.symbol.type, type, range, false) ?? type;
      tuSymbol = tuFunc.symbol;
    } else {
      const tuType =
        prevTuType !== undefined
          ? (this.#compositeFunctionType(prevTuType.type, type, range, false) ?? type)
          : type;
      tuSymbol = {
        kind: 'function',
        name,
        type: tuType,
        file: this.#currentFile,
        range,
        locals: [],
      };
      this.#canonicalFn.set(tuSymbol, canonical);
      if (!inBlock) {
        this.#tuFunctions.set(name, { symbol: tuSymbol, linkage: 'external', canonical });
      }
    }
    this.#tuLinkage.set(name, 'external');
    this.#tuExternFuncTypes.set(name, { type: tuSymbol.type, range });
    this.#setOrdinary(name, tuSymbol, range.start);
    return tuSymbol;
  }

  #declareLocal(
    name: string,
    type: Type,
    range: Range,
    declaredAfter: Position = range.end,
  ): VariableSymbol {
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
    this.#setOrdinary(name, symbol, declaredAfter);
    return symbol;
  }

  #allocateStatic(
    name: string,
    type: Type,
    range?: Range,
    fn?: FunctionSymbol,
    linkage?: 'external' | 'internal',
    file?: string,
  ): StaticVariable {
    const slot = this.#statics.length;
    const entry: StaticVariable = {
      slot,
      name,
      type,
      writes: [],
      ...(linkage !== undefined && { linkage }),
      ...(file !== undefined && { file }),
      ...(range !== undefined && { range }),
      ...(fn !== undefined && { fn }),
    };
    this.#statics.push(entry);
    return entry;
  }

  #declareStaticLocal(name: string, type: Type, range: Range): VariableSymbol {
    if (this.#scope.has(name)) throw error('name.redefined', range, { name });
    const entry = this.#allocateStatic(
      name,
      type,
      range,
      this.#function,
      undefined,
      this.#currentFile,
    );
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type,
      storage: 'static',
      slot: entry.slot,
      range,
    };
    this.#allStaticSymbols.push(symbol);
    this.#setOrdinary(name, symbol, range.end);
    return symbol;
  }

  #declareBlockExtern(name: string, type: Type, range: Range): VariableSymbol {
    const existingInScope = this.#scope.get(name);
    if (
      existingInScope !== undefined &&
      (existingInScope.kind !== 'variable' ||
        existingInScope.linkage === undefined ||
        existingInScope.builtin !== undefined)
    ) {
      throw error('name.redefined', range, { name });
    }
    const visible = this.#lookupVisible(name);
    if (visible !== undefined && visible.kind === 'variable' && visible.linkage === 'internal') {
      if (!compatibleTypes(visible.type, type, true, this.#steps, range, false)) {
        throw error('type.conflicting_types', range, { name });
      }
      const combined = compositeType(visible.type, type, this.#steps, range, false) ?? type;
      visible.type = combined;
      (this.#statics[visible.slot] as StaticVariable).type = combined;
      if (existingInScope !== undefined && existingInScope.kind === 'variable') {
        existingInScope.type = combined;
        return existingInScope;
      }
      const symbol: VariableSymbol = {
        kind: 'variable',
        name,
        type: combined,
        storage: 'static',
        linkage: 'internal',
        slot: visible.slot,
        range,
      };
      this.#allStaticSymbols.push(symbol);
      this.#setOrdinary(name, symbol, range.start);
      return symbol;
    }
    if (visible !== undefined && visible.kind === 'function') {
      throw error('name.redefined', range, { name });
    }

    const prevLinkage = this.#tuLinkage.get(name);
    if (prevLinkage === 'internal') {
      throw error('syntax.invalid_storage_class', range);
    }
    if (this.#tuFunctions.get(name)?.linkage === 'external' || this.#tuExternFuncTypes.has(name)) {
      throw error('name.redefined', range, { name });
    }
    const prevTuType = this.#tuExternVarTypes.get(name);
    if (
      prevTuType !== undefined &&
      !compatibleTypes(prevTuType.type, type, true, this.#steps, range, false)
    ) {
      throw error('type.conflicting_types', range, { name });
    }

    let ext = this.#externalVars.get(name);
    if (ext === undefined) {
      const entry = this.#allocateStatic(
        name,
        type,
        range,
        undefined,
        'external',
        this.#currentFile,
      );
      ext = { slot: entry.slot, type, defined: false };
      this.#externalVars.set(name, ext);
    } else {
      const combinedExt = compositeType(ext.type, type, this.#steps, range, true);
      if (combinedExt === undefined) {
        throw error('type.conflicting_types', range, { name });
      }
      ext.type = combinedExt;
      (this.#statics[ext.slot] as StaticVariable).type = combinedExt;
    }

    const tuType =
      prevTuType !== undefined
        ? (compositeType(prevTuType.type, type, this.#steps, range, false) ?? type)
        : type;
    this.#tuLinkage.set(name, 'external');
    this.#tuExternVarTypes.set(name, { type: tuType, range });
    if (existingInScope !== undefined && existingInScope.kind === 'variable') {
      existingInScope.type = tuType;
      return existingInScope;
    }
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type: tuType,
      storage: 'static',
      linkage: 'external',
      slot: ext.slot,
      range,
    };
    this.#allStaticSymbols.push(symbol);
    this.#setOrdinary(name, symbol, range.start);
    return symbol;
  }

  #declareGlobal(
    name: string,
    type: Type,
    storage: 'static' | 'extern' | undefined,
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
    const tuExisting = this.#tuGlobals.get(name);
    const prevLinkage = this.#tuLinkage.get(name);
    let linkage: 'external' | 'internal';
    if (storage === 'static') {
      if (prevLinkage === 'external') {
        throw error('syntax.invalid_storage_class', range);
      }
      linkage = 'internal';
    } else if (storage === 'extern') {
      linkage =
        tuExisting !== undefined
          ? tuExisting.linkage
          : prevLinkage === 'internal'
            ? 'internal'
            : 'external';
    } else {
      if (prevLinkage === 'internal') {
        throw error('syntax.invalid_storage_class', range);
      }
      linkage = 'external';
    }

    if (tuExisting !== undefined) {
      const existingEntry = this.#statics[tuExisting.symbol.slot] as StaticVariable;
      if (!compatibleTypes(tuExisting.symbol.type, type, true, this.#steps, range, false)) {
        throw error('type.conflicting_types', range, { name });
      }
      if (hasInit && tuExisting.initialized) {
        throw error('name.redefined', range, { name });
      }
      if (linkage === 'external' && hasInit) {
        const ext = this.#externalVars.get(name) as ExternalVarEntry;
        if (ext.defined) {
          throw error('name.redefined', range, { name });
        }
      }
      const combinedTu = compositeType(tuExisting.symbol.type, type, this.#steps, range, false);
      if (combinedTu !== undefined) {
        tuExisting.symbol.type = combinedTu;
      }
      if (linkage === 'external') {
        const ext = this.#externalVars.get(name) as ExternalVarEntry;
        const combinedExt = compositeType(ext.type, type, this.#steps, range, true);
        if (combinedExt === undefined) {
          throw error('type.conflicting_types', range, { name });
        }
        ext.type = combinedExt;
        existingEntry.type = combinedExt;
        if (hasInit) {
          existingEntry.range = range;
          existingEntry.file = this.#currentFile;
        }
        this.#tuExternVarTypes.set(name, { type: tuExisting.symbol.type, range });
      } else {
        existingEntry.type = tuExisting.symbol.type;
      }
      if (hasInit) {
        tuExisting.initialized = true;
        tuExisting.defRange = range;
      } else if (storage !== 'extern') {
        if (!tuExisting.tentative && !tuExisting.initialized) tuExisting.defRange = range;
        tuExisting.tentative = true;
      }
      return { symbol: tuExisting.symbol, entry: existingEntry };
    }

    if (linkage === 'internal') {
      const entry = this.#allocateStatic(
        name,
        type,
        range,
        undefined,
        'internal',
        this.#currentFile,
      );
      const symbol: VariableSymbol = {
        kind: 'variable',
        name,
        type,
        storage: 'static',
        linkage: 'internal',
        slot: entry.slot,
        range,
      };
      this.#allStaticSymbols.push(symbol);
      this.#tuGlobals.set(name, {
        symbol,
        linkage: 'internal',
        initialized: hasInit,
        tentative: storage !== 'extern' && !hasInit,
        defRange: range,
      });
      this.#tuLinkage.set(name, 'internal');
      this.#setOrdinary(name, symbol, range.start);
      return { symbol, entry };
    }

    if (this.#tuExternFuncTypes.has(name)) {
      throw error('name.redefined', range, { name });
    }
    const sameTuType = this.#tuExternVarTypes.get(name);
    if (
      sameTuType !== undefined &&
      !compatibleTypes(sameTuType.type, type, true, this.#steps, range, false)
    ) {
      throw error('type.conflicting_types', range, { name });
    }
    let ext = this.#externalVars.get(name);
    let entry: StaticVariable;
    if (ext === undefined) {
      entry = this.#allocateStatic(name, type, range, undefined, 'external', this.#currentFile);
      ext = { slot: entry.slot, type, defined: false };
      this.#externalVars.set(name, ext);
    } else {
      const combinedExt = compositeType(ext.type, type, this.#steps, range, true);
      if (combinedExt === undefined) {
        throw error('type.conflicting_types', range, { name });
      }
      if (hasInit && ext.defined) {
        throw error('name.redefined', range, { name });
      }
      entry = this.#statics[ext.slot] as StaticVariable;
      ext.type = combinedExt;
      entry.type = combinedExt;
      if (hasInit) {
        entry.range = range;
        entry.file = this.#currentFile;
      }
    }

    const tuType =
      sameTuType !== undefined
        ? (compositeType(sameTuType.type, type, this.#steps, range, false) ?? type)
        : type;
    const symbol: VariableSymbol = {
      kind: 'variable',
      name,
      type: tuType,
      storage: 'static',
      linkage: 'external',
      slot: ext.slot,
      range,
    };
    this.#allStaticSymbols.push(symbol);
    this.#tuGlobals.set(name, {
      symbol,
      linkage: 'external',
      initialized: hasInit,
      tentative: storage !== 'extern' && !hasInit,
      defRange: range,
    });
    this.#tuLinkage.set(name, 'external');
    this.#tuExternVarTypes.set(name, { type: tuType, range });
    this.#setOrdinary(name, symbol, range.start);
    return { symbol, entry };
  }

  // Type resolution from declarator parts.

  *#resolveBaseSpecifier(specifier: BaseSpecifier, standaloneTagDecl: boolean): Gen<Type> {
    switch (specifier.kind) {
      case 'scalar':
        return scalarType(specifier.base, { ...(specifier.const && { const: true }) });
      case 'typedef_ref': {
        const resolved = this.#lookupTypedef(specifier.name, specifier.range);
        return specifier.const ? qualifyConst(resolved) : resolved;
      }
      case 'record': {
        const { recordKind, tag, tagRange, items } = specifier;
        let def: RecordDef | undefined;
        if (items !== undefined) {
          if (tag !== undefined) {
            const existing = this.#tagScope.get(tag);
            if (existing !== undefined) {
              if (existing.kind !== recordKind) {
                throw error('type.conflicting_types', tagRange ?? specifier.range, { name: tag });
              }
              if (existing.complete) {
                throw error('name.redefined', tagRange ?? specifier.range, { name: tag });
              }
              def = existing;
            }
          }
          if (def === undefined) {
            def = {
              id: this.#nextTagId++,
              kind: recordKind,
              ...(tag !== undefined && { tag }),
              complete: false,
              members: [],
              size: 0n,
              align: 1,
              hasConstMember: false,
            };
            if (tag !== undefined) this.#setTag(tag, def, tagRange?.end ?? specifier.range.start);
          }

          const members: MemberInfo[] = [];
          const memberNames = new Set<string>();
          let offset = 0n;
          let unionSize = 0n;
          let maxAlign = 1;
          let hasConstMember = false;

          let lastMemberDeclIndex = -1;
          for (let i = 0; i < items.length; i++) {
            if (items[i]?.kind === 'member_decl') lastMemberDeclIndex = i;
          }

          for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
            const item = items[itemIndex];
            if (item === undefined) continue;
            if (item.kind === 'static_assert') {
              yield* this.#staticAssert(item);
              continue;
            }
            yield* this.#visit(item.range);
            const memberBase = yield* this.#resolveBaseSpecifier(item.type.specifier, false);
            this.#resolvedTypes.set(item.type, memberBase);
            for (let dIndex = 0; dIndex < item.declarators.length; dIndex++) {
              const decl = item.declarators[dIndex];
              if (decl === undefined) continue;
              yield* this.#visit(decl.range);
              if (memberNames.has(decl.name)) {
                throw error('name.redefined', decl.nameRange, { name: decl.name });
              }
              memberNames.add(decl.name);
              if (decl.parts[0]?.kind === 'function') {
                throw error('type.function_member', decl.nameRange, { name: decl.name });
              }
              const rawMemberType = yield* this.#resolveParts(
                memberBase,
                decl.parts,
                false,
                decl.range,
                false,
              );
              const isFlexibleCandidate =
                recordKind === 'struct' &&
                rawMemberType.kind === 'array' &&
                rawMemberType.length === undefined;
              if (isFlexibleCandidate) {
                const isLastMember =
                  itemIndex === lastMemberDeclIndex &&
                  dIndex === item.declarators.length - 1 &&
                  members.length > 0;
                if (isLastMember) throw unsupported('flexible_array_member', decl.range);
                throw error('type.incomplete_type', decl.nameRange, {
                  type: formatType(rawMemberType),
                });
              }
              if (isVoid(rawMemberType) || !isComplete(rawMemberType)) {
                if (rawMemberType.kind === 'function') {
                  throw error('type.function_member', decl.nameRange, { name: decl.name });
                }
                throw error('type.incomplete_type', decl.nameRange, {
                  type: formatType(rawMemberType),
                });
              }
              // C11 6.7.3p9: `const` on an array member declaration qualifies its element type.
              let memberType = rawMemberType;
              if (rawMemberType.kind === 'array' && hasDirectConst(memberBase)) {
                memberType = qualifyConst(unqualify(rawMemberType));
              }
              const memberSize = sizeOfBig(memberType);
              const memberAlign = alignOf(memberType);
              if (memberAlign > maxAlign) maxAlign = memberAlign;
              if (recordKind === 'struct') {
                const alignBig = BigInt(memberAlign);
                const rem = offset % alignBig;
                if (rem !== 0n) offset += alignBig - rem;
                if (offset + memberSize > maxOf('long')) {
                  throw error('type.constant_overflow', decl.range);
                }
                members.push({ name: decl.name, type: memberType, offset });
                offset += memberSize;
              } else {
                members.push({ name: decl.name, type: memberType, offset: 0n });
                if (memberSize > unionSize) unionSize = memberSize;
              }
              hasConstMember = hasConstMember || containsConst(memberType);
            }
          }

          const rawSize = recordKind === 'struct' ? offset : unionSize;
          const alignBig = BigInt(maxAlign);
          const rem = rawSize % alignBig;
          const paddedSize = rem === 0n ? rawSize : rawSize + (alignBig - rem);
          if (paddedSize > maxOf('long')) {
            throw error('type.constant_overflow', specifier.range);
          }
          def.members = members;
          def.size = paddedSize;
          def.align = maxAlign;
          def.hasConstMember = hasConstMember;
          def.complete = true;
        } else {
          const name = tag as string;
          const existing = standaloneTagDecl ? this.#tagScope.get(name) : this.#lookupTag(name);
          if (existing !== undefined) {
            if (existing.kind !== recordKind) {
              throw error('type.conflicting_types', tagRange ?? specifier.range, { name });
            }
            def = existing;
          } else {
            def = {
              id: this.#nextTagId++,
              kind: recordKind,
              tag: name,
              complete: false,
              members: [],
              size: 0n,
              align: 1,
              hasConstMember: false,
            };
            this.#setTag(name, def, tagRange?.end ?? specifier.range.start);
          }
        }
        return recordType(def, { ...(specifier.const && { const: true }) });
      }
      case 'enum': {
        const { tag, tagRange, enumerators } = specifier;
        let def: (EnumDef & { readonly kind: 'enum' }) | undefined;
        if (enumerators !== undefined) {
          if (tag !== undefined) {
            const existing = this.#tagScope.get(tag);
            if (existing !== undefined) {
              if (existing.kind !== 'enum') {
                throw error('type.conflicting_types', tagRange ?? specifier.range, { name: tag });
              }
              if (existing.complete) {
                throw error('name.redefined', tagRange ?? specifier.range, { name: tag });
              }
              def = existing;
            }
          }
          if (def === undefined) {
            def = {
              id: this.#nextTagId++,
              kind: 'enum',
              ...(tag !== undefined && { tag }),
              complete: false,
              underlying: 'int',
              enumerators: [],
            };
            if (tag !== undefined) this.#setTag(tag, def, tagRange?.end ?? specifier.range.start);
          }
          let nextVal = 0n;
          let hasNegative = false;
          for (const enumerator of enumerators) {
            yield* this.#visit(enumerator.range);
            if (enumerator.value !== undefined) {
              const valType = yield* this.#value(enumerator.value);
              if (!isInteger(valType)) {
                throw error('type.expected_integer', enumerator.value.range, {
                  type: formatType(valType),
                });
              }
              nextVal = this.#evalConstantInt(enumerator.value);
            }
            if (nextVal < minOf('int') || nextVal > maxOf('int')) {
              throw error('type.constant_overflow', enumerator.range);
            }
            if (nextVal < 0n) hasNegative = true;
            if (this.#scope.has(enumerator.name)) {
              throw error('name.redefined', enumerator.nameRange, { name: enumerator.name });
            }
            const sym: EnumConstantSymbol = {
              kind: 'enum_constant',
              name: enumerator.name,
              value: nextVal,
              range: enumerator.nameRange,
            };
            this.#setOrdinary(enumerator.name, sym, enumerator.nameRange.end);
            this.#symbols.set(enumerator, sym);
            def.enumerators.push({ name: enumerator.name, value: nextVal });
            nextVal += 1n;
          }
          def.underlying = hasNegative ? 'int' : 'unsigned int';
          def.complete = true;
        } else {
          const name = tag as string;
          const existing = standaloneTagDecl ? this.#tagScope.get(name) : this.#lookupTag(name);
          if (existing !== undefined && existing.kind !== 'enum') {
            throw error('type.conflicting_types', tagRange ?? specifier.range, { name });
          }
          if (existing === undefined || !existing.complete) {
            throw error('type.incomplete_type', specifier.range, { type: `enum ${name}` });
          }
          def = existing;
        }
        return enumType(def, { ...(specifier.const && { const: true }) });
      }
    }
  }

  *#resolveParts(
    base: Type,
    parts: readonly DeclaratorPart[],
    allowVla: boolean,
    range: Range,
    rejectIncompleteElement = true,
  ): Gen<Type> {
    let cur = base;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i] as DeclaratorPart;
      this.#steps.charge(1, part.range);
      if (part.kind === 'pointer') {
        cur = pointerType(cur, { ...(part.const && { const: true }) });
      } else if (part.kind === 'array') {
        if (rejectIncompleteElement && (isVoid(cur) || !isComplete(cur))) {
          throw error('type.invalid_array_element', part.range, { type: formatType(cur) });
        }
        if (part.size === undefined && cur.kind === 'array' && cur.length === undefined) {
          throw error('type.invalid_array_element', part.range, { type: formatType(cur) });
        }
        let len: bigint | undefined;
        if (part.size !== undefined) {
          if (isVoid(cur) || !isComplete(cur)) {
            throw error('type.invalid_array_element', part.range, { type: formatType(cur) });
          }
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
        if (part.params.variadic) {
          throw unsupported('variadic_function', part.range);
        }
        if (cur.kind === 'array') {
          throw error('type.function_returning_array', range, { name: '' });
        }
        if (cur.kind === 'function') {
          throw error('type.function_returning_function', range, { name: '' });
        }
        const { params } = yield* this.#resolveParamTypes(part.params, false);
        cur = functionType(unqualify(cur), params, false);
      }
      if (typeDepth(cur) > this.#limits.nesting) {
        throw error('limit.nesting', part.range, { limit: this.#limits.nesting });
      }
    }
    return cur;
  }

  *#resolveParamTypes(
    parameters: Parameters,
    keepParamScope: boolean,
  ): Gen<{ params: Type[]; names: Set<string> }> {
    this.#pushScope(parameters.range, keepParamScope);
    const params: Type[] = [];
    const names = new Set<string>();
    for (const param of parameters.params) {
      const paramBase = yield* this.#resolveBaseSpecifier(param.type.specifier, false);
      if (isVoid(paramBase) && param.type.parts.length === 0) {
        if (!keepParamScope) this.#popScope();
        throw error('type.invalid_void_parameter', param.range);
      }
      const rawParamType = yield* this.#resolveParts(
        paramBase,
        param.type.parts,
        true,
        param.type.range,
      );
      if (isVoid(rawParamType)) {
        if (!keepParamScope) this.#popScope();
        throw error('type.invalid_void_parameter', param.range);
      }
      const localParamType =
        rawParamType.kind === 'array'
          ? pointerType(rawParamType.element)
          : rawParamType.kind === 'function'
            ? pointerType(rawParamType)
            : rawParamType;
      this.#resolvedTypes.set(param.type, localParamType);
      params.push(adjustParam(rawParamType));
      if (param.name === undefined) continue;
      if (names.has(param.name)) {
        if (!keepParamScope) this.#popScope();
        throw error('name.redefined', param.range, { name: param.name });
      }
      names.add(param.name);
    }
    if (!keepParamScope) this.#popScope();
    return { params, names };
  }

  *#resolveTypeName(typeName: TypeName, allowVla = true): Gen<Type> {
    const base = yield* this.#resolveBaseSpecifier(typeName.specifier, false);
    const resolved = yield* this.#resolveParts(base, typeName.parts, allowVla, typeName.range);
    this.#resolvedTypes.set(typeName, resolved);
    return resolved;
  }

  // Declarations.

  *#include(include: Include): Gen<void> {
    yield* this.#visit(include.range);
    if (include.header === 'stddef.h') {
      this.#hasOffsetof = true;
      this.#hasOffsetofByFile.set(this.#currentFile, true);
    }
    const types = HEADER_TYPES.get(include.header);
    if (types !== undefined) {
      for (const [name, type] of Object.entries(types)) {
        if (!this.#scope.has(name)) {
          this.#setOrdinary(name, { kind: 'typedef', name, type }, include.range.end);
        }
      }
    }
    if (include.header === 'stdio.h' && !this.#scope.has('stdin')) {
      this.#setOrdinary(
        'stdin',
        {
          kind: 'variable',
          name: 'stdin',
          type: FILE_PTR_TYPE,
          storage: 'static',
          slot: -2,
          builtin: 'stdin',
          range: include.range,
        },
        include.range.end,
      );
    }
    for (const library of HEADER_FUNCTIONS.get(include.header) ?? []) {
      const symbol = this.#declareFunction(
        library.name,
        toFunctionType(library),
        undefined,
        include.range,
        false,
      );
      const canonical = this.#canonicalFn.get(symbol) ?? symbol;
      // A function the program defines is its own, whatever its name.
      if (canonical.definition === undefined) canonical.library = library;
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

  #validateMainType(
    name: string,
    type: FunctionType,
    storage: 'static' | 'extern' | undefined,
    nameRange: Range,
    fullRange: Range,
  ): void {
    if (name !== 'main') return;
    if (storage === 'static') throw error('syntax.invalid_storage_class', nameRange);
    const validZero = type.params.length === 0;
    const validTwo =
      type.params.length === 2 &&
      sameType(type.params[0] as Type, INT_TYPE, false) &&
      sameType(type.params[1] as Type, pointerType(CHAR_PTR_TYPE), false);
    if (
      type.returns.kind !== 'scalar' ||
      type.returns.base !== 'int' ||
      type.returns.const === true ||
      type.variadic ||
      (!validZero && !validTwo)
    ) {
      throw error('type.invalid_main', fullRange);
    }
  }

  /** The type a function declarator gives, checked. When `keepParamScope` is true, pushes the function's scope and leaves it open for `#definition`. */
  *#functionType(
    type: TypeName,
    baseReturn: Type,
    storage: 'static' | 'extern' | undefined,
    declarator: Declarator,
    keepParamScope = false,
  ): Gen<FunctionType> {
    const [first, ...rest] = declarator.parts;
    if (first?.kind !== 'function') throw new Error('not a function declarator');
    const parameters = first.params;
    const returnType = yield* this.#resolveParts(baseReturn, rest, false, declarator.range);
    if (returnType.kind === 'array') {
      throw error('type.function_returning_array', declarator.range, { name: declarator.name });
    }
    if (returnType.kind === 'function') {
      throw error('type.function_returning_function', declarator.range, { name: declarator.name });
    }
    const { params } = yield* this.#resolveParamTypes(parameters, keepParamScope);
    const fnType = functionType(unqualify(returnType), params, parameters.variadic);
    this.#validateMainType(
      declarator.name,
      fnType,
      storage,
      declarator.nameRange,
      span(type.range, declarator.range),
    );
    return fnType;
  }

  #declareTypedef(name: string, type: Type, range: Range): void {
    const existing = this.#scope.get(name);
    if (existing !== undefined) {
      if (existing.kind !== 'typedef') throw error('name.redefined', range, { name });
      if (!sameType(existing.type, type, true, this.#steps, range)) {
        throw error('type.conflicting_types', range, { name });
      }
      return;
    }
    this.#setOrdinary(name, { kind: 'typedef', name, type }, range.end);
  }

  *#declaration(declaration: Declaration, inFor = false): Gen<void> {
    yield* this.#visit(declaration.range);
    const standalone = declaration.declarators.length === 0;
    const baseType = yield* this.#resolveBaseSpecifier(declaration.type.specifier, standalone);
    this.#resolvedTypes.set(declaration.type, baseType);
    if (standalone) return;

    if (declaration.storage === 'typedef') {
      for (const declarator of declaration.declarators) {
        yield* this.#visit(declarator.range);
        if (declarator.init !== undefined) {
          throw error('type.invalid_initializer', declarator.init.range);
        }
        const resolved = yield* this.#resolveParts(
          baseType,
          declarator.parts,
          false,
          declarator.range,
        );
        // C11 6.7.3p9: `const` on an array typedef base applies to the element.
        let aliasTarget = resolved;
        if (resolved.kind === 'array' && hasDirectConst(baseType)) {
          aliasTarget = qualifyConst(unqualify(resolved));
        }
        this.#declareTypedef(
          declarator.name,
          withAlias(aliasTarget, declarator.name),
          declarator.nameRange,
        );
      }
      return;
    }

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
        const type = yield* this.#functionType(
          declaration.type,
          baseType,
          declaration.storage,
          declarator,
        );
        this.#declareFunction(
          declarator.name,
          type,
          declaration.storage,
          declarator.nameRange,
          this.#function !== undefined,
        );
        continue;
      }
      if (
        this.#function !== undefined &&
        declaration.storage === 'extern' &&
        declarator.init !== undefined
      ) {
        throw error('syntax.invalid_storage_class', declarator.range);
      }
      const isStatic =
        this.#function === undefined ||
        declaration.storage === 'static' ||
        declaration.storage === 'extern';
      const rawVarType = yield* this.#resolveParts(
        baseType,
        declarator.parts,
        !isStatic,
        declarator.range,
      );
      if (rawVarType.kind === 'function') {
        if (inFor) throw error('syntax.for_declaration', declarator.range);
        if (this.#function !== undefined && declaration.storage === 'static') {
          throw error('syntax.invalid_storage_class', declarator.range);
        }
        if (declarator.init !== undefined) {
          throw error('type.invalid_initializer', declarator.init.range);
        }
        this.#validateMainType(
          declarator.name,
          rawVarType,
          declaration.storage,
          declarator.nameRange,
          span(declaration.type.range, declarator.range),
        );
        this.#declareFunction(
          declarator.name,
          rawVarType,
          declaration.storage,
          declarator.nameRange,
          this.#function !== undefined,
        );
        continue;
      }
      if (isVoid(rawVarType)) {
        throw error('type.void_object', declarator.nameRange, { name: declarator.name });
      }
      // C11 6.7.3p9: `const` on an array declaration qualifies its element type.
      let varType: Type = rawVarType;
      if (rawVarType.kind === 'array' && hasDirectConst(baseType)) {
        varType = qualifyConst(unqualify(rawVarType));
      }

      const isExternDeclOnly = declaration.storage === 'extern' && declarator.init === undefined;
      if (
        !isComplete(varType) &&
        !isExternDeclOnly &&
        (declarator.init !== undefined ? varType.kind !== 'array' : this.#function !== undefined)
      ) {
        throw error('type.incomplete_type', declarator.nameRange, { type: formatType(varType) });
      }

      if (isStatic) {
        if (this.#function === undefined) {
          const { symbol, entry } = this.#declareGlobal(
            declarator.name,
            varType,
            declaration.storage,
            declarator.init !== undefined,
            declarator.nameRange,
          );
          this.#symbols.set(declarator, symbol);
          if (declarator.init !== undefined) {
            const { finalType, plan } = yield* this.#checkInitializer(symbol.type, declarator.init);
            symbol.type = finalType;
            if (symbol.linkage === 'external') {
              const prevTuType = this.#tuExternVarTypes.get(declarator.name);
              if (
                prevTuType !== undefined &&
                !compatibleTypes(
                  prevTuType.type,
                  finalType,
                  true,
                  this.#steps,
                  declarator.nameRange,
                  false,
                )
              ) {
                throw error('type.conflicting_types', declarator.nameRange, {
                  name: declarator.name,
                });
              }
              const ext = this.#externalVars.get(declarator.name) as ExternalVarEntry;
              const combined = compositeType(
                ext.type,
                finalType,
                this.#steps,
                declarator.nameRange,
                true,
              );
              if (combined === undefined) {
                throw error('type.conflicting_types', declarator.nameRange, {
                  name: declarator.name,
                });
              }
              ext.type = combined;
              entry.type = combined;
              entry.range = declarator.nameRange;
              entry.file = this.#currentFile;
              this.#tuExternVarTypes.set(declarator.name, {
                type:
                  prevTuType !== undefined
                    ? (compositeType(
                        prevTuType.type,
                        finalType,
                        this.#steps,
                        declarator.nameRange,
                        false,
                      ) ?? finalType)
                    : finalType,
                range: declarator.nameRange,
              });
            } else {
              entry.type = finalType;
            }
            this.#materializeStaticInit(plan, entry);
          }
        } else if (declaration.storage === 'extern') {
          const symbol = this.#declareBlockExtern(declarator.name, varType, declarator.nameRange);
          this.#symbols.set(declarator, symbol);
        } else {
          const symbol = this.#declareStaticLocal(declarator.name, varType, declarator.nameRange);
          const entry = this.#statics[symbol.slot] as StaticVariable;
          this.#symbols.set(declarator, symbol);
          if (declarator.init !== undefined) {
            const { finalType, plan } = yield* this.#checkInitializer(symbol.type, declarator.init);
            symbol.type = finalType;
            entry.type = finalType;
            this.#materializeStaticInit(plan, entry);
          }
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
    if (plan.kind === 'value') {
      if (isRecord(entry.type)) throw error('type.not_constant', plan.expr.range);
      const target = unqualify(entry.type);
      const val = this.#evalStaticLeaf(plan.expr, target);
      entry.writes.push({ kind: 'scalar', byteOffset: 0, type: target, value: val });
      return;
    }
    if (plan.kind === 'string') {
      const len = sizeOf(entry.type);
      const count = Math.min(plan.bytes.length, len);
      entry.writes.push({
        kind: 'bytes',
        byteOffset: 0,
        bytes: plan.bytes.slice(0, count),
      });
      return;
    }
    for (const op of plan.ops) {
      if (op.kind === 'zero') {
        entry.writes.push({ kind: 'zero', byteOffset: op.byteOffset, size: op.size });
      } else if (op.kind === 'bytes') {
        const count = Math.min(op.bytes.length, op.padSize);
        entry.writes.push({
          kind: 'bytes',
          byteOffset: op.byteOffset,
          bytes: op.bytes.slice(0, count),
        });
        if (op.padSize > count) {
          entry.writes.push({
            kind: 'zero',
            byteOffset: op.byteOffset + count,
            size: op.padSize - count,
          });
        }
      } else {
        if (isRecord(op.type)) throw error('type.not_constant', op.expr.range);
        const target = unqualify(op.type);
        const val = this.#evalStaticLeaf(op.expr, target);
        entry.writes.push({ kind: 'scalar', byteOffset: op.byteOffset, type: target, value: val });
      }
    }
  }

  #evalStaticLeaf(expr: Expression, target: Type): ConstantValue {
    const val = this.#evalConstant(expr, false);
    if (isPointer(target)) {
      if (val.kind === 'null' || val.kind === 'address' || val.kind === 'function') return val;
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
    if (!isAggregate(targetType)) {
      const expr = yield* this.#scalarInitExpr(init);
      const valType = this.#typeOf(expr);
      this.#checkAssignCompat(targetType, expr, valType, expr.range);
      return { finalType: targetType, plan: { kind: 'value', expr } };
    }

    if (targetType.kind === 'array') {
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
      if (init.kind !== 'list') throw error('type.invalid_initializer', init.range);
      return yield* this.#checkAggregateList(targetType, init);
    }

    // `struct` / `union` target.
    if (init.kind !== 'list') {
      const exprType = yield* this.#value(init);
      this.#checkAssignCompat(targetType, init, exprType, init.range);
      return { finalType: targetType, plan: { kind: 'value', expr: init } };
    }
    return yield* this.#checkAggregateList(targetType, init);
  }

  *#checkAggregateList(
    rootType: Type & { kind: 'array' | 'struct' | 'union' },
    list: Initializer & { kind: 'list' },
  ): Gen<{ finalType: Type; plan: InitPlan }> {
    const ops: AggregateInitOp[] = [];
    const { finalType } = yield* this.#checkBracedList(rootType, list, ops);
    return { finalType, plan: { kind: 'aggregate', ops } };
  }

  *#checkBracedList(
    rootType: Type & { kind: 'array' | 'struct' | 'union' },
    list: Initializer & { kind: 'list' },
    ops: AggregateInitOp[],
  ): Gen<{ finalType: Type }> {
    yield* this.#visit(list.range);

    let precheckedFirst: { expr: Expression; type: Type } | undefined;
    if (isRecord(rootType) && list.items.length === 1) {
      const only = list.items[0];
      if (only !== undefined && only.designators === undefined && only.value.kind !== 'list') {
        const valType = yield* this.#value(only.value);
        if (sameType(rootType, valType, false, this.#steps, only.value.range)) {
          ops.push({ kind: 'value', byteOffset: 0, type: rootType, expr: only.value });
          return { finalType: rootType };
        }
        precheckedFirst = { expr: only.value, type: valType };
      }
    }

    const evalValueOnce = function* (this: Checker, expr: Expression): Gen<Type> {
      if (precheckedFirst !== undefined && expr === precheckedFirst.expr) {
        const cached = precheckedFirst.type;
        precheckedFirst = undefined;
        return cached;
      }
      return yield* this.#value(expr);
    }.bind(this);

    interface CursorFrame {
      readonly type: ArrayType | RecordType;
      readonly baseOffset: number;
      pos: number;
      maxArrayLen?: number;
    }

    const unionActive = new Map<number, number>();
    const touched: [number, number][] = [];
    const overlapsTouched = (start: number, size: number): boolean => {
      const end = start + size;
      return touched.some(([a, b]) => a < end && start < b);
    };
    const markTouched = (start: number, size: number): void => {
      if (size > 0) touched.push([start, start + size]);
    };

    const isFinished = (frame: CursorFrame): boolean => {
      if (frame.type.kind === 'array') {
        return frame.type.length !== undefined && BigInt(frame.pos) >= frame.type.length;
      }
      if (frame.type.kind === 'union') return frame.pos >= 1;
      return frame.pos >= frame.type.def.members.length;
    };

    const slotInfo = (frame: CursorFrame, index: number): { type: Type; offset: number } => {
      if (frame.type.kind === 'array') {
        return {
          type: frame.type.element,
          offset: frame.baseOffset + index * sizeOf(frame.type.element),
        };
      }
      const member = frame.type.def.members[index];
      if (member === undefined) throw new Error('missing record member');
      return { type: member.type, offset: frame.baseOffset + Number(member.offset) };
    };

    const stack: CursorFrame[] = [{ type: rootType, baseOffset: 0, pos: 0 }];

    const popFinished = () => {
      while (stack.length > 1 && isFinished(stack[stack.length - 1] as CursorFrame)) {
        stack.pop();
        const parent = stack[stack.length - 1] as CursorFrame;
        parent.pos++;
      }
    };

    const noteArrayAccess = (frame: CursorFrame, index: number) => {
      if (frame.type.kind === 'array' && frame.type.length === undefined) {
        frame.maxArrayLen = Math.max(frame.maxArrayLen ?? 0, index + 1);
      }
    };

    const applyUnionSwitch = (frame: CursorFrame, memberIndex: number) => {
      if (frame.type.kind !== 'union') return;
      const prev = unionActive.get(frame.baseOffset);
      if (prev !== undefined && prev !== memberIndex) {
        ops.push({ kind: 'zero', byteOffset: frame.baseOffset, size: sizeOf(frame.type) });
      }
      unionActive.set(frame.baseOffset, memberIndex);
    };

    const checkListItem = function* (
      this: Checker,
      targetType: Type,
      targetOffset: number,
      valueInit: Initializer,
      targetFrame: CursorFrame,
      slotIdx: number,
    ): Gen<void> {
      noteArrayAccess(targetFrame, slotIdx);
      applyUnionSwitch(targetFrame, slotIdx);

      // 1) String literal initializing a char array member/element.
      if (targetType.kind === 'array') {
        const strExpr = this.#extractCharArrayString(targetType, valueInit);
        if (strExpr !== undefined) {
          yield* this.#visit(strExpr.range);
          if (valueInit.kind === 'list') yield* this.#visit(valueInit.range);
          if (targetType.length !== undefined && BigInt(strExpr.bytes.length) > targetType.length) {
            throw error('type.invalid_initializer', strExpr.range);
          }
          const finalLen =
            targetType.length !== undefined ? Number(targetType.length) : strExpr.bytes.length + 1;
          ops.push({
            kind: 'bytes',
            byteOffset: targetOffset,
            bytes: strExpr.bytes,
            padSize: finalLen,
          });
          markTouched(targetOffset, finalLen);
          targetFrame.pos = slotIdx + 1;
          popFinished();
          return;
        }
      }

      // 2) Braced sub-initializer `{ ... }` for an aggregate member/element.
      if (valueInit.kind === 'list' && isAggregate(targetType)) {
        const subSize = sizeOf(targetType);
        if (targetType.kind === 'array' && targetType.length === undefined) {
          throw error('type.incomplete_type', valueInit.range, { type: formatType(targetType) });
        }
        if (overlapsTouched(targetOffset, subSize)) {
          ops.push({ kind: 'zero', byteOffset: targetOffset, size: subSize });
        }
        const subOps: AggregateInitOp[] = [];
        yield* this.#checkBracedList(targetType, valueInit, subOps);
        for (const op of subOps) {
          ops.push({ ...op, byteOffset: op.byteOffset + targetOffset });
        }
        markTouched(targetOffset, subSize);
        targetFrame.pos = slotIdx + 1;
        popFinished();
        return;
      }

      // 3) Single non-list expression initializing a compatible struct/union or brace-elided nested aggregate.
      if (isAggregate(targetType) && valueInit.kind !== 'list') {
        let curType: Type = targetType;
        let curOffset = targetOffset;
        let curFrame: CursorFrame = targetFrame;
        let curIdx = slotIdx;
        let descended = false;
        let evaluatedType: Type | undefined;
        while (isAggregate(curType)) {
          if (curType.kind === 'array') {
            const strExpr = this.#extractCharArrayString(curType, valueInit);
            if (strExpr !== undefined) {
              yield* this.#visit(strExpr.range);
              if (curType.length !== undefined && BigInt(strExpr.bytes.length) > curType.length) {
                throw error('type.invalid_initializer', strExpr.range);
              }
              const padSize =
                curType.length !== undefined ? Number(curType.length) : strExpr.bytes.length + 1;
              ops.push({ kind: 'bytes', byteOffset: curOffset, bytes: strExpr.bytes, padSize });
              markTouched(curOffset, padSize);
              if (descended) curFrame.pos = 1;
              else targetFrame.pos = slotIdx + 1;
              popFinished();
              return;
            }
          }
          if (isRecord(curType)) {
            evaluatedType ??= yield* evalValueOnce(valueInit);
            if (sameType(curType, evaluatedType, false, this.#steps, valueInit.range)) {
              ops.push({ kind: 'value', byteOffset: curOffset, type: curType, expr: valueInit });
              markTouched(curOffset, sizeOf(curType));
              if (descended) curFrame.pos = 1;
              else targetFrame.pos = slotIdx + 1;
              popFinished();
              return;
            }
          }
          const subFrame: CursorFrame = { type: curType, baseOffset: curOffset, pos: 0 };
          stack.push(subFrame);
          descended = true;
          noteArrayAccess(subFrame, 0);
          applyUnionSwitch(subFrame, 0);
          const next = slotInfo(subFrame, 0);
          curType = next.type;
          curOffset = next.offset;
          curFrame = subFrame;
          curIdx = 0;
        }
        const leafType = evaluatedType ?? (yield* evalValueOnce(valueInit));
        this.#checkAssignCompat(curType, valueInit, leafType, valueInit.range);
        ops.push({ kind: 'value', byteOffset: curOffset, type: curType, expr: valueInit });
        markTouched(curOffset, sizeOf(curType));
        curFrame.pos = curIdx + 1;
        popFinished();
        return;
      }

      // 4) Scalar / pointer / enum leaf (also handles `{ expr }` around a single scalar).
      const expr = yield* this.#scalarInitExpr(valueInit, evalValueOnce);
      this.#checkAssignCompat(targetType, expr, this.#typeOf(expr), expr.range);
      ops.push({ kind: 'value', byteOffset: targetOffset, type: targetType, expr });
      markTouched(targetOffset, sizeOf(targetType));
      targetFrame.pos = slotIdx + 1;
      popFinished();
    }.bind(this);

    for (const item of list.items) {
      yield* this.#visit(item.range);
      if (item.designators !== undefined) {
        stack.length = 1;
        let curFrame = stack[0] as CursorFrame;
        for (let di = 0; di < item.designators.length; di++) {
          const desig = item.designators[di];
          if (desig === undefined) continue;
          let idx: number;
          if (desig.kind === 'field') {
            if (!isRecord(curFrame.type)) {
              throw error('type.invalid_initializer', desig.range);
            }
            idx = curFrame.type.def.members.findIndex((m) => m.name === desig.name);
            if (idx === -1) {
              throw error('type.unknown_member', desig.range, {
                member: desig.name,
                type: formatType(curFrame.type),
              });
            }
            applyUnionSwitch(curFrame, idx);
          } else {
            if (curFrame.type.kind !== 'array') {
              throw error('type.invalid_initializer', desig.range);
            }
            const idxType = yield* this.#value(desig.index);
            if (!isInteger(idxType)) {
              throw error('type.expected_integer', desig.index.range, {
                type: formatType(idxType),
              });
            }
            const rawIdx = this.#evalConstantInt(desig.index);
            if (rawIdx < 0n) throw error('type.invalid_array_size', desig.index.range);
            if (curFrame.type.length !== undefined && rawIdx >= curFrame.type.length) {
              throw error('type.invalid_initializer', desig.range);
            }
            if (rawIdx > maxOf('int')) throw error('type.constant_overflow', desig.index.range);
            idx = Number(rawIdx);
            const byteCheck = rawIdx * sizeOfBig(curFrame.type.element);
            if (byteCheck > maxOf('long')) throw error('type.constant_overflow', desig.index.range);
            noteArrayAccess(curFrame, idx);
          }
          curFrame.pos = idx;
          const slot = slotInfo(curFrame, idx);
          if (di + 1 < item.designators.length) {
            if (!isAggregate(slot.type)) {
              throw error('type.invalid_initializer', item.designators[di + 1]?.range as Range);
            }
            const childFrame: CursorFrame = { type: slot.type, baseOffset: slot.offset, pos: 0 };
            stack.push(childFrame);
            curFrame = childFrame;
          } else {
            yield* checkListItem(slot.type, slot.offset, item.value, curFrame, idx);
          }
        }
        continue;
      }

      popFinished();
      const top = stack[stack.length - 1] as CursorFrame;
      if (isFinished(top)) {
        throw error('type.invalid_initializer', item.range);
      }
      const slot = slotInfo(top, top.pos);
      yield* checkListItem(slot.type, slot.offset, item.value, top, top.pos);
    }

    const root = stack[0] as CursorFrame;
    if (rootType.kind === 'array' && rootType.length === undefined) {
      return { finalType: arrayType(rootType.element, BigInt(root.maxArrayLen ?? 0)) };
    }
    return { finalType: rootType };
  }

  #extractCharArrayString(
    targetType: Type & { kind: 'array' },
    init: Initializer,
  ): (Expression & { kind: 'string' }) | undefined {
    if (!isCharType(targetType.element)) return undefined;
    if (init.kind === 'string') return init;
    if (
      init.kind === 'list' &&
      init.items.length === 1 &&
      init.items[0]?.designators === undefined &&
      init.items[0]?.value.kind === 'string'
    ) {
      return init.items[0].value;
    }
    return undefined;
  }

  *#scalarInitExpr(
    init: Initializer,
    evalValue?: (expr: Expression) => Gen<Type>,
  ): Gen<Expression> {
    const checkVal = evalValue ?? ((expr: Expression) => this.#value(expr));
    if (init.kind !== 'list') {
      yield* checkVal(init);
      return init;
    }
    yield* this.#visit(init.range);
    const [item, extra] = init.items;
    if (
      item === undefined ||
      extra !== undefined ||
      item.designators !== undefined ||
      item.value.kind === 'list'
    ) {
      throw error('type.invalid_initializer', init.range);
    }
    yield* checkVal(item.value);
    return item.value;
  }

  *#definition(definition: FunctionDefinition): Gen<void> {
    yield* this.#visit(definition.range);
    const { declarator } = definition;
    const baseReturn = yield* this.#resolveBaseSpecifier(definition.type.specifier, false);
    this.#resolvedTypes.set(definition.type, baseReturn);
    const type = yield* this.#functionType(
      definition.type,
      baseReturn,
      definition.storage,
      declarator,
      true,
    );
    // Function definitions are always at file scope; declare `symbol` into file scope (`#scopes[0]`).
    const innerScope = this.#scopes.pop() as Map<string, Symbol>;
    const innerTags = this.#tagScopes.pop() as Map<string, TagDef>;
    const innerLexical = this.#lexicalScopes.pop();
    const tuSymbol = this.#declareFunction(
      declarator.name,
      type,
      definition.storage,
      declarator.nameRange,
      false,
    );
    const symbol = this.#canonicalFn.get(tuSymbol) ?? tuSymbol;
    if (symbol.definition !== undefined) {
      throw error('name.redefined', declarator.nameRange, { name: declarator.name });
    }
    symbol.definition = definition;
    symbol.library = undefined;
    symbol.type = type;
    symbol.file = this.#currentFile;
    this.#allFunctions.push(symbol);
    if (!isVoid(type.returns) && !isComplete(type.returns)) {
      throw error('type.incomplete_type', declarator.nameRange, { type: formatType(type.returns) });
    }
    if (declarator.name === 'main') this.#mainHasArgs = type.params.length === 2;
    this.#function = symbol;
    this.#returns = type.returns;
    // Restore the parameter scope, which is shared with the body's outermost declarations.
    if (innerLexical !== undefined) {
      innerLexical.fn = symbol;
      innerLexical.range = definition.body.range;
    }
    this.#scopes.push(innerScope);
    this.#tagScopes.push(innerTags);
    this.#lexicalScopes.push(innerLexical);
    const params =
      declarator.parts[0]?.kind === 'function' ? declarator.parts[0].params.params : [];
    for (const param of params) {
      yield* this.#visit(param.range);
      if (param.name === undefined) throw error('name.unnamed_parameter', param.range);
      const paramType = this.#resolvedTypes.get(param.type) as Type;
      if (!isComplete(paramType)) {
        throw error('type.incomplete_type', param.range, { type: formatType(paramType) });
      }
      this.#symbols.set(
        param,
        this.#declareLocal(param.name, paramType, param.range, definition.body.range.start),
      );
    }
    yield* this.#blockItems(definition.body);
    this.#popScope();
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
        this.#pushScope(statement.range);
        yield* this.#blockItems(statement);
        this.#popScope();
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
        this.#pushScope(statement.range);
        if (statement.init?.kind === 'declaration') yield* this.#declaration(statement.init, true);
        else if (statement.init !== undefined) yield* this.#expression(statement.init);
        if (statement.test !== undefined) yield* this.#scalarCondition(statement.test);
        if (statement.step !== undefined) yield* this.#expression(statement.step);
        yield* this.#loopBody(statement.body);
        this.#popScope();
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
    if (isInteger(t)) {
      try {
        return this.#evalConstantInt(expression) === 0n;
      } catch {
        return false;
      }
    }
    if (
      expression.kind === 'cast' &&
      isPointer(t) &&
      !t.const &&
      isVoid(t.target) &&
      !t.target.const &&
      isInteger(this.#typeOf(expression.operand))
    ) {
      try {
        return this.#evalConstantInt(expression.operand) === 0n;
      } catch {
        return false;
      }
    }
    return false;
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
    if (isRecord(targetType)) {
      if (sameType(targetType, exprType, false, this.#steps, range)) return;
      throw error('type.incompatible_types', range, {
        from: formatType(exprType),
        to: formatType(targetType),
      });
    }
    if (isArithmetic(targetType) && isArithmetic(exprType)) return;
    throw error('type.incompatible_types', range, {
      from: formatType(exprType),
      to: formatType(targetType),
    });
  }

  #isLvalue(expression: Expression): boolean {
    switch (expression.kind) {
      case 'name': {
        const symbol = this.#symbols.get(expression);
        return symbol?.kind === 'variable' && symbol.builtin !== 'stdin';
      }
      case 'string':
      case 'deref':
      case 'subscript':
        return true;
      case 'member':
        return expression.arrow || this.#isLvalue(expression.object);
      default:
        return false;
    }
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
        this.#stringLiterals.push({ bytes: expression.bytes, range: expression.range });
        this.#strings.set(expression, id);
        const raw = arrayType(CHAR_TYPE, BigInt(expression.bytes.length + 1));
        this.#rawTypes.set(expression, raw);
        return this.#record(expression, decay(raw));
      }
      case 'name': {
        yield* this.#visit(expression.range);
        const symbol = this.#lookup(expression.name, expression.range);
        if (symbol.kind === 'function') {
          if (symbol.type.variadic) {
            throw unsupported('variadic_function', expression.range);
          }
          const canonical = this.#recordFunctionUse(symbol, expression.range);
          this.#symbols.set(expression, canonical);
          this.#rawTypes.set(expression, symbol.type);
          return this.#record(expression, decay(symbol.type));
        }
        this.#symbols.set(expression, symbol);
        if (symbol.kind === 'enum_constant') {
          this.#rawTypes.set(expression, INT_TYPE);
          return this.#record(expression, INT_TYPE);
        }
        if (symbol.kind !== 'variable') throw new Error('unexpected symbol kind');
        if (!isComplete(symbol.type) && symbol.type.kind !== 'array') {
          throw error('type.incomplete_type', expression.range, { type: formatType(symbol.type) });
        }
        this.#recordExternalVarUse(symbol, expression.range);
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
        if (isFunctionPointer(ptrType)) {
          throw error('type.invalid_operands', expression.range, { operator: '[]' });
        }
        if (!isComplete((ptrType as Type & { kind: 'pointer' }).target)) {
          const target = (ptrType as Type & { kind: 'pointer' }).target;
          throw error('type.incomplete_type', expression.range, { type: formatType(target) });
        }
        const element = (ptrType as Type & { kind: 'pointer' }).target;
        this.#rawTypes.set(expression, element);
        return this.#record(expression, decay(element));
      }
      case 'member': {
        yield* this.#visit(expression.range);
        let recType: Type;
        if (expression.arrow) {
          const objType = yield* this.#value(expression.object);
          if (!isPointer(objType) || !isRecord(objType.target)) {
            throw error('type.not_struct', expression.object.range, {
              type: formatType(objType),
            });
          }
          if (!objType.target.def.complete) {
            throw error('type.incomplete_type', expression.range, {
              type: formatType(objType.target),
            });
          }
          recType = objType.target;
        } else {
          yield* this.#value(expression.object);
          const raw = this.#rawTypeOf(expression.object);
          if (!isRecord(raw)) {
            throw error('type.not_struct', expression.object.range, { type: formatType(raw) });
          }
          if (!raw.def.complete) {
            throw error('type.incomplete_type', expression.range, { type: formatType(raw) });
          }
          recType = raw;
        }
        if (!isRecord(recType)) throw new Error('expected record');
        const member = recType.def.members.find((m) => m.name === expression.member);
        if (member === undefined) {
          throw error('type.unknown_member', expression.memberRange, {
            member: expression.member,
            type: formatType(unqualify(recType)),
          });
        }
        this.#members.set(expression, member);
        const effective = hasDirectConst(recType) ? qualifyConst(member.type) : member.type;
        this.#rawTypes.set(expression, effective);
        return this.#record(expression, decay(effective));
      }
      case 'unary': {
        yield* this.#visit(expression.range);
        const operandType = yield* this.#value(expression.operand);
        if (expression.operator === '!') {
          if (!isScalar(operandType)) {
            throw error('type.invalid_operands', expression.range, { operator: '!' });
          }
          return this.#record(expression, INT_TYPE);
        }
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
        if (!isScalar(targetType)) {
          throw error('type.invalid_operands', expression.range, {
            operator: expression.operator,
          });
        }
        if (isPointer(targetType) && !isComplete(targetType.target)) {
          if (isFunction(targetType.target)) {
            throw error('type.invalid_operands', expression.range, {
              operator: expression.operator,
            });
          }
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
        if (operator === '&&' || operator === '||') {
          if (!isScalar(leftType) || !isScalar(rightType)) {
            throw error('type.invalid_operands', expression.range, { operator });
          }
          return this.#record(expression, INT_TYPE);
        }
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
          } else if (!isArithmetic(leftType) || !isArithmetic(rightType)) {
            throw error('type.invalid_operands', expression.range, { operator });
          }
          return this.#record(expression, INT_TYPE);
        }
        if (operator === '<' || operator === '<=' || operator === '>' || operator === '>=') {
          if (isPointer(leftType) || isPointer(rightType)) {
            if (isFunctionPointer(leftType) || isFunctionPointer(rightType)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!canCompareRelationalPointers(leftType, rightType, this.#steps, expression.range)) {
              throw error('type.incompatible_types', expression.range, {
                from: formatType(leftType),
                to: formatType(rightType),
              });
            }
          } else if (!isArithmetic(leftType) || !isArithmetic(rightType)) {
            throw error('type.invalid_operands', expression.range, { operator });
          }
          return this.#record(expression, INT_TYPE);
        }
        if (operator === '+') {
          if (isPointer(leftType) && isInteger(rightType)) {
            if (isFunction(leftType.target)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!isComplete(leftType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(leftType.target),
              });
            }
            return this.#record(expression, leftType);
          }
          if (isInteger(leftType) && isPointer(rightType)) {
            if (isFunction(rightType.target)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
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
            if (isFunction(leftType.target)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!isComplete(leftType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(leftType.target),
              });
            }
            return this.#record(expression, leftType);
          }
          if (isPointer(leftType) && isPointer(rightType)) {
            if (isFunction(leftType.target) || isFunction(rightType.target)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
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
            if (isFunction(targetType.target)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!isInteger(valueType)) {
              throw error('type.invalid_operands', expression.range, { operator });
            }
            if (!isComplete(targetType.target)) {
              throw error('type.incomplete_type', expression.range, {
                type: formatType(targetType.target),
              });
            }
          } else if (!isArithmetic(targetType) || !isArithmetic(valueType)) {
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
        if (isRecord(consequent) || isRecord(alternative)) {
          if (!sameType(consequent, alternative, false, this.#steps, expression.range)) {
            throw error('type.incompatible_types', expression.range, {
              from: formatType(consequent),
              to: formatType(alternative),
            });
          }
          return this.#record(expression, unqualify(consequent));
        }
        if (!isArithmetic(consequent) || !isArithmetic(alternative)) {
          throw error('type.incompatible_types', expression.range, {
            from: formatType(consequent),
            to: formatType(alternative),
          });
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
          this.#unevaluatedDepth++;
          try {
            yield* this.#visitSizeofOperand(expression.operand);
          } finally {
            this.#unevaluatedDepth--;
            this.#stringLiterals.length = savedStrings;
          }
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
      case 'history':
      case 'scoped':
      case 'slice':
        throw new Error(`unexpected debugger expression in checker: ${expression.kind}`);
      case 'offsetof': {
        yield* this.#visit(expression.range);
        const target = yield* this.#resolveTypeName(expression.type, true);
        if (!isRecord(target)) {
          throw error('type.not_struct', expression.type.range, { type: formatType(target) });
        }
        if (!target.def.complete) {
          throw error('type.incomplete_type', expression.type.range, { type: formatType(target) });
        }
        let cur: Type = target;
        let totalOffset = 0n;
        for (const part of expression.designator) {
          if (part.kind === 'field') {
            if (!isRecord(cur)) {
              throw error('type.not_struct', part.range, { type: formatType(cur) });
            }
            const member: MemberInfo | undefined = cur.def.members.find(
              (m) => m.name === part.name,
            );
            if (member === undefined) {
              throw error('type.unknown_member', part.range, {
                member: part.name,
                type: formatType(unqualify(cur)),
              });
            }
            totalOffset += member.offset;
            cur = member.type;
          } else {
            if (cur.kind !== 'array') {
              throw error('type.not_pointer', part.range, { type: formatType(cur) });
            }
            const idxType = yield* this.#value(part.index);
            if (!isInteger(idxType)) {
              throw error('type.expected_integer', part.index.range, { type: formatType(idxType) });
            }
            const idx = this.#evalConstantInt(part.index);
            if (idx < 0n) throw error('type.invalid_array_size', part.index.range);
            const delta = idx * sizeOfBig(cur.element);
            if (totalOffset + delta > maxOf('unsigned long')) {
              throw error('type.constant_overflow', part.range);
            }
            totalOffset += delta;
            cur = cur.element;
          }
        }
        this.#offsetofs.set(expression, totalOffset);
        return this.#record(expression, SIZE_T_TYPE);
      }
      case 'assert_fail':
        yield* this.#visit(expression.range);
        return this.#record(expression, VOID_TYPE);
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
      if (symbol.kind === 'function') {
        throw error('type.invalid_sizeof', operand.range, { operator: 'sizeof' });
      }
      if (symbol.kind === 'enum_constant') {
        this.#symbols.set(operand, symbol);
        this.#rawTypes.set(operand, INT_TYPE);
        this.#record(operand, INT_TYPE);
        return;
      }
      if (symbol.kind !== 'variable' || !isComplete(symbol.type)) {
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
        if (symbol.kind === 'function') {
          if (symbol.type.variadic) {
            throw unsupported('variadic_function', expression.range);
          }
          const canonical = this.#recordFunctionUse(symbol, expression.range);
          this.#symbols.set(expression, canonical);
          this.#rawTypes.set(expression, symbol.type);
          this.#record(expression, decay(symbol.type));
          return symbol.type;
        }
        if (symbol.kind !== 'variable' || symbol.builtin === 'stdin') {
          throw error('type.not_addressable', expression.range);
        }
        this.#recordExternalVarUse(symbol, expression.range);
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
      case 'member': {
        yield* this.#expression(expression);
        if (!this.#isLvalue(expression)) {
          throw error('type.not_addressable', expression.range);
        }
        return this.#rawTypeOf(expression);
      }
      default:
        yield* this.#expression(expression);
        throw error('type.not_addressable', expression.range);
    }
  }

  /** A modifiable lvalue: a non-array, non-const variable, dereference, subscript, or member. */
  *#modifiableLvalue(expression: Expression): Gen<Type> {
    if (
      expression.kind !== 'name' &&
      expression.kind !== 'deref' &&
      expression.kind !== 'subscript' &&
      expression.kind !== 'member'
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
      if (!isComplete(symbol.type) && symbol.type.kind !== 'array') {
        throw error('type.incomplete_type', expression.range, { type: formatType(symbol.type) });
      }
      this.#recordExternalVarUse(symbol, expression.range);
      this.#symbols.set(expression, symbol);
      this.#rawTypes.set(expression, symbol.type);
      this.#record(expression, decay(symbol.type));
      if (symbol.type.kind === 'array') throw error('type.not_assignable', expression.range);
      if (containsConst(symbol.type)) {
        throw error(
          'type.const_assign',
          expression.range,
          hasDirectConst(symbol.type) ? { name: symbol.name } : {},
        );
      }
      return unqualify(symbol.type);
    }
    yield* this.#expression(expression);
    if (!this.#isLvalue(expression)) throw error('type.not_assignable', expression.range);
    const raw = this.#rawTypeOf(expression);
    if (raw.kind === 'array' || raw.kind === 'function') {
      throw error('type.not_assignable', expression.range);
    }
    if (containsConst(raw)) throw error('type.const_assign', expression.range, {});
    return unqualify(raw);
  }

  *#call(call: Expression & { kind: 'call' }): Gen<Type> {
    yield* this.#visit(call.range);
    const { callee } = call;
    let fnType: FunctionType;
    let callLabel: string;
    if (callee.kind === 'name') {
      yield* this.#visit(callee.range);
      const symbol = this.#lookup(callee.name, callee.range, true);
      if (symbol.kind === 'function') {
        const canonical = this.#recordFunctionUse(symbol, callee.range);
        this.#symbols.set(callee, canonical);
        fnType = symbol.type;
        callLabel = symbol.name;
      } else {
        if (
          symbol.kind === 'variable' &&
          !isComplete(symbol.type) &&
          symbol.type.kind !== 'array'
        ) {
          throw error('type.incomplete_type', callee.range, { type: formatType(symbol.type) });
        }
        this.#symbols.set(callee, symbol);
        if (symbol.kind === 'variable') this.#recordExternalVarUse(symbol, callee.range);
        const rawCalleeType = symbol.kind === 'variable' ? symbol.type : INT_TYPE;
        this.#rawTypes.set(callee, rawCalleeType);
        const calleeType = this.#record(callee, decay(rawCalleeType));
        if (!isFunctionPointer(calleeType)) {
          throw error('type.not_callable', callee.range);
        }
        fnType = calleeType.target;
        callLabel = callee.name;
      }
    } else {
      const calleeType = yield* this.#value(callee);
      if (!isFunctionPointer(calleeType)) {
        throw error('type.not_callable', callee.range);
      }
      fnType = calleeType.target;
      callLabel = formatType(calleeType);
    }
    if (!isVoid(fnType.returns) && !isComplete(fnType.returns)) {
      throw error('type.incomplete_type', call.range, { type: formatType(fnType.returns) });
    }
    const { params, variadic } = fnType;
    for (const [i, arg] of call.args.entries()) {
      if (i >= params.length && !variadic) {
        throw error('type.too_many_arguments', arg.range, { function: callLabel });
      }
      const argType = yield* this.#value(arg);
      const param = params[i];
      if (param !== undefined) {
        const ok = isPointer(param)
          ? canAssignPointer(param, argType, this.#isNullConstant(arg), this.#steps, arg.range)
          : isRecord(param)
            ? sameType(param, argType, false, this.#steps, arg.range)
            : isArithmetic(param) && isArithmetic(argType);
        if (!ok) {
          throw error('type.argument_type', arg.range, {
            function: callLabel,
            position: i + 1,
          });
        }
      }
    }
    if (call.args.length < params.length) {
      throw error('type.too_few_arguments', call.range, { function: callLabel });
    }
    return this.#record(call, fnType.returns);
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
        if (symbol?.kind === 'function') return { kind: 'function', fn: symbol };
        if (symbol?.kind !== 'variable' || symbol.storage !== 'static') throw notConstant();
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
      case 'member': {
        const info = this.#members.get(expression);
        if (info === undefined) throw notConstant();
        const base = expression.arrow
          ? this.#evalConstant(expression.object, false)
          : this.#evalAddressBase(expression.object);
        if (base.kind !== 'address') throw notConstant();
        return { ...base, offset: base.offset + info.offset };
      }
      case 'deref':
        return this.#evalConstant(expression.operand, false);
      case 'cast': {
        const val = this.#evalConstant(expression.operand, false);
        if (val.kind === 'address' || val.kind === 'null' || val.kind === 'function') return val;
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
    const intBaseOf = (type: Type): IntegerBaseType => {
      if (!isInteger(type)) throw notConstant();
      return integerBase(type);
    };
    const checkedSigned = (value: bigint, type: Type): bigint => {
      const base = intBaseOf(type);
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
        const symbol = this.#symbols.get(expression);
        if (symbol?.kind === 'enum_constant') return scalar(symbol.value);
        if (integerOnly) throw notConstant();
        if (symbol?.kind === 'function') return { kind: 'function', fn: symbol };
        if (
          symbol?.kind === 'variable' &&
          symbol.storage === 'static' &&
          symbol.type.kind === 'array'
        ) {
          return { kind: 'address', target: 'static', slot: symbol.slot, offset: 0n };
        }
        throw notConstant();
      }
      case 'deref': {
        if (integerOnly) throw notConstant();
        if (isFunction(this.#rawTypeOf(expression))) {
          return this.#evalConstant(expression.operand, false);
        }
        throw notConstant();
      }
      case 'member': {
        if (integerOnly) throw notConstant();
        if (this.#rawTypeOf(expression).kind === 'array') {
          return this.#evalAddressBase(expression);
        }
        throw notConstant();
      }
      case 'address': {
        if (integerOnly) throw notConstant();
        if (expression.operand.kind === 'name') {
          const symbol = this.#symbols.get(expression.operand);
          if (symbol?.kind === 'function') return { kind: 'function', fn: symbol };
          if (symbol?.kind !== 'variable' || symbol.storage !== 'static') throw notConstant();
          return { kind: 'address', target: 'static', slot: symbol.slot, offset: 0n };
        }
        if (expression.operand.kind === 'string') {
          const slot = this.#strings.get(expression.operand);
          if (slot === undefined) throw notConstant();
          return { kind: 'address', target: 'string', slot, offset: 0n };
        }
        if (
          expression.operand.kind === 'subscript' ||
          expression.operand.kind === 'deref' ||
          expression.operand.kind === 'member'
        ) {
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
      case 'history':
      case 'scoped':
      case 'slice':
        throw new Error(`unexpected debugger expression in constant eval: ${expression.kind}`);
      case 'offsetof': {
        const val = this.#offsetofs.get(expression);
        if (val === undefined) throw notConstant();
        return scalar(val);
      }
      case 'assert_fail':
        throw notConstant();
      case 'cast': {
        const to = unqualify(this.#resolvedTypes.get(expression.type) as Type);
        if (isPointer(to)) {
          if (integerOnly) throw notConstant();
          const val = this.#evalConstant(expression.operand, false);
          if (val.kind === 'null' || val.kind === 'address' || val.kind === 'function') return val;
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
          if (raw.kind === 'address' || raw.kind === 'function') return scalar(0n);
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
          const base = intBaseOf(opType);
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
        const base = intBaseOf(opType);
        return scalar(
          isSigned(base) ? checkedSigned(neg, opType) : BigInt.asUintN(bitsOf(base), neg),
        );
      }
      case 'conditional': {
        const test = this.#evalConstant(expression.test, integerOnly);
        const truthy =
          test.kind === 'address' || test.kind === 'function'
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
          if (res.kind === 'null' || res.kind === 'address' || res.kind === 'function') return res;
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
          v.kind === 'address' || v.kind === 'function'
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
          const leftNull =
            rawLeft.kind === 'null' ||
            (rawLeft.kind === 'scalar' &&
              rawLeft.value === 0n &&
              this.#isNullConstant(expression.left));
          const rightNull =
            rawRight.kind === 'null' ||
            (rawRight.kind === 'scalar' &&
              rawRight.value === 0n &&
              this.#isNullConstant(expression.right));
          if (leftNull && rightNull) {
            return scalar(operator === '==' ? 1n : 0n);
          }
          if (rawLeft.kind === 'function' && rawRight.kind === 'function') {
            const eq = rawLeft.fn === rawRight.fn;
            return scalar(operator === '==' ? BigInt(Number(eq)) : BigInt(Number(!eq)));
          }
          if (
            (leftNull && rawRight.kind === 'function') ||
            (rightNull && rawLeft.kind === 'function')
          ) {
            return scalar(operator === '==' ? 0n : 1n);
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
            (leftNull && rawRight.kind === 'address') ||
            (rightNull && rawLeft.kind === 'address')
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
          const base = intBaseOf(opType);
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
        const base = intBaseOf(opType);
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
