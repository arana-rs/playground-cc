// The checker: names, types and the other constraints of the C that 0.2 accepts, before the run
// (design/language.md#checks). Like the parser, it is a generator that pauses between slices and
// charges one step per syntax node checked.
import type {
  Block,
  Declaration,
  Declarator,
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
  alignOf,
  bitsOf,
  convertValue,
  formatType,
  HEADER_TYPES,
  INT_TYPE,
  type IntegerBaseType,
  integerPromote,
  isArithmetic,
  isFloating,
  isInteger,
  isSigned,
  isVoid,
  maxOf,
  minOf,
  type ScalarValue,
  sameType,
  sizeOf,
  type Type,
  UNSIGNED_LONG_TYPE,
  unqualify,
  usualArithmetic,
  VOID_TYPE,
  zeroValue,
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
  range: Range;
}

export interface StaticVariable {
  slot: number;
  name: string;
  type: Type;
  init: ScalarValue;
}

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
  symbols: Map<object, Symbol>;
  types: Map<Expression, Type>;
  statics: StaticVariable[];
  cases: Map<Statement, bigint>;
}

const BITWISE_OR_MOD_BINARY = new Set(['%', '&', '|', '^', '<<', '>>']);
const BITWISE_OR_MOD_ASSIGN = new Set(['%=', '&=', '|=', '^=', '<<=', '>>=']);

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

function sameParameter(a: LibraryParameter, b: LibraryParameter): boolean {
  if (a === 'string' || b === 'string') return a === b;
  return sameType(a, b, false);
}

function sameFunctionType(a: FunctionType, b: FunctionType): boolean {
  return (
    sameType(a.returns, b.returns, false) &&
    a.variadic === b.variadic &&
    a.params.length === b.params.length &&
    a.params.every((param, i) => sameParameter(param, b.params[i] as LibraryParameter))
  );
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
  readonly #globals = new Map<string, { symbol: VariableSymbol; initialized: boolean }>();
  readonly #statics: StaticVariable[] = [];
  /** Functions in the order of their first call, with where that call is. */
  readonly #called = new Map<FunctionSymbol, Range>();
  readonly #symbols = new Map<object, Symbol>();
  readonly #types = new Map<Expression, Type>();
  readonly #cases = new Map<Statement, bigint>();
  readonly #switches: SwitchContext[] = [];
  #function: FunctionSymbol | undefined;
  #returns: Type = INT_TYPE;
  #loops = 0;
  #staticData = 0;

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
    // What a linker would find: each function called must be defined or be the library's.
    for (const [fn, call] of this.#called) {
      if (fn.definition !== undefined || fn.library !== undefined) continue;
      const library = SUBSET_FUNCTIONS.get(fn.name);
      if (library !== undefined && sameFunctionType(fn.type, library)) fn.library = library;
      else if (isUnsupportedFunction(fn.name)) {
        throw error('unsupported.function', call, { name: fn.name });
      } else throw error('name.undefined_function', call, { name: fn.name });
    }
    const main = this.#functions.get('main');
    if (main?.definition === undefined) throw error('name.missing_main', undefined);
    if (this.#staticData > this.#limits.staticData) {
      throw error('limit.static_data', undefined, { limit: this.#limits.staticData });
    }
    return {
      unit: this.#unit,
      main,
      symbols: this.#symbols,
      types: this.#types,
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
      this.#steps.charge(1 + type.params.length, range);
      if (storage === 'static' && symbol.storage !== 'static') {
        throw error('syntax.invalid_storage_class', range);
      }
      if (!sameFunctionType(symbol.type, type))
        throw error('type.conflicting_types', range, { name });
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
    const entry: StaticVariable = { slot, name, type, init: zeroValue(type) };
    this.#statics.push(entry);
    this.#staticData += sizeOf(type);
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
    if (existingInScope !== undefined && existingInScope.kind !== 'variable') {
      throw error('name.redefined', range, { name });
    }
    const existing = this.#globals.get(name);
    if (existing !== undefined) {
      const existingEntry = this.#statics[existing.symbol.slot] as StaticVariable;
      if (!sameType(existing.symbol.type, type, true)) {
        throw error('type.conflicting_types', range, { name });
      }
      const prevStatic = this.#globalStorage.get(name);
      if (prevStatic !== storage) {
        throw error('syntax.invalid_storage_class', range);
      }
      if (hasInit && existing.initialized) {
        throw error('name.redefined', range, { name });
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
    this.#globals.set(name, { symbol, initialized: hasInit });
    this.#globalStorage.set(name, storage);
    this.#scope.set(name, symbol);
    return { symbol, entry };
  }

  readonly #globalStorage = new Map<string, 'static' | undefined>();

  // Declarations.

  *#include(include: Include): Gen<void> {
    yield* this.#visit(include.range);
    const types = HEADER_TYPES.get(include.header);
    if (types !== undefined) {
      for (const [name, base] of Object.entries(types)) {
        if (!this.#scope.has(name)) {
          this.#scope.set(name, { kind: 'typedef', name, type: { base, alias: name } });
        }
      }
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
    const value = this.#evalConstant(assert.test, true);
    if (value === 0n) {
      throw error('type.static_assert', assert.range, { message: decodeBytes(assert.message) });
    }
  }

  /** The type a function declarator gives, checked. */
  #functionType(
    type: TypeName,
    storage: 'static' | undefined,
    declarator: Declarator,
  ): FunctionType {
    const [parameters, extra] = declarator.functions;
    if (parameters === undefined) throw new Error('not a function declarator');
    if (extra !== undefined) {
      throw error('type.function_returning_function', declarator.range, { name: declarator.name });
    }
    const names = new Set<string>();
    for (const param of parameters.params) {
      if (isVoid(param.type.type)) throw error('type.invalid_void_parameter', param.range);
      if (param.name === undefined) continue;
      if (names.has(param.name)) throw error('name.redefined', param.range, { name: param.name });
      names.add(param.name);
    }
    if (declarator.name === 'main') {
      if (storage === 'static') throw error('syntax.invalid_storage_class', declarator.nameRange);
      if (
        type.type.base !== 'int' ||
        type.type.const === true ||
        parameters.params.length > 0 ||
        parameters.variadic
      ) {
        throw error('type.invalid_main', span(type.range, declarator.range));
      }
    }
    return {
      returns: unqualify(type.type),
      params: parameters.params.map((param) => unqualify(param.type.type)),
      variadic: parameters.variadic,
    };
  }

  *#declaration(declaration: Declaration, inFor = false): Gen<void> {
    yield* this.#visit(declaration.range);
    const varType = declaration.type.type;
    for (const declarator of declaration.declarators) {
      yield* this.#visit(declarator.range);
      if (declarator.functions.length > 0) {
        if (inFor) throw error('syntax.for_declaration', declarator.range);
        if (this.#function !== undefined && declaration.storage === 'static') {
          throw error('syntax.invalid_storage_class', declarator.range);
        }
        if (declarator.init !== undefined) {
          throw error('type.invalid_initializer', declarator.init.range);
        }
        const type = this.#functionType(declaration.type, declaration.storage, declarator);
        this.#declareFunction(declarator.name, type, declaration.storage, declarator.nameRange);
        continue;
      }
      if (isVoid(varType)) {
        throw error('type.void_object', declarator.nameRange, { name: declarator.name });
      }
      const isStatic = this.#function === undefined || declaration.storage === 'static';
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
          const expr = yield* this.#initializer(declarator.init);
          const initVal = this.#evalConstant(expr, false);
          entry.init = this.#convertConstant(initVal, this.#typeOf(expr), varType, expr.range);
        }
      } else {
        // The scope of a local starts at the end of its declarator, before its initializer.
        const symbol = this.#declareLocal(declarator.name, varType, declarator.nameRange);
        this.#symbols.set(declarator, symbol);
        if (declarator.init !== undefined) yield* this.#initializer(declarator.init);
      }
    }
  }

  /** A scalar's initializer: an expression, maybe in one pair of braces. Returns the expression. */
  *#initializer(init: Initializer): Gen<Expression> {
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

  *#definition(definition: FunctionDefinition): Gen<void> {
    yield* this.#visit(definition.range);
    const { declarator } = definition;
    const type = this.#functionType(definition.type, definition.storage, declarator);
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
    this.#function = symbol;
    this.#returns = type.returns;
    // Parameters and the body's outermost declarations share one scope.
    this.#scopes.push(new Map());
    for (const param of declarator.functions[0]?.params ?? []) {
      yield* this.#visit(param.range);
      if (param.name === undefined) throw error('name.unnamed_parameter', param.range);
      this.#symbols.set(param, this.#declareLocal(param.name, param.type.type, param.range));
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
        yield* this.#value(statement.test);
        yield* this.#statement(statement.consequent);
        if (statement.alternative !== undefined) yield* this.#statement(statement.alternative);
        return;
      case 'while':
        yield* this.#visit(statement.range);
        yield* this.#value(statement.test);
        yield* this.#loopBody(statement.body);
        return;
      case 'do':
        yield* this.#visit(statement.range);
        yield* this.#loopBody(statement.body);
        yield* this.#value(statement.test);
        return;
      case 'for':
        yield* this.#visit(statement.range);
        this.#scopes.push(new Map());
        if (statement.init?.kind === 'declaration') yield* this.#declaration(statement.init, true);
        else if (statement.init !== undefined) yield* this.#expression(statement.init);
        if (statement.test !== undefined) yield* this.#value(statement.test);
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
        const raw = this.#evalConstant(statement.value, true) as bigint;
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
        yield* this.#value(statement.value);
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

  /** An expression whose value is used: it must have arithmetic (non-void) type. */
  *#value(expression: Expression): Gen<Type> {
    const type = yield* this.#expression(expression);
    if (isVoid(type)) throw error('type.void_value', expression.range);
    return type;
  }

  *#expression(expression: Expression): Gen<Type> {
    switch (expression.kind) {
      case 'constant':
        yield* this.#visit(expression.range);
        return this.#record(expression, expression.type);
      case 'string':
        // Anywhere but as a library function's argument, a string literal is an array (0.3).
        throw unsupported('array', expression.range);
      case 'name': {
        yield* this.#visit(expression.range);
        const symbol = this.#lookup(expression.name, expression.range);
        // A function's name used as a value is a pointer to it (0.10).
        if (symbol.kind === 'function') throw unsupported('function_pointer', expression.range);
        this.#symbols.set(expression, symbol);
        return this.#record(expression, symbol.type);
      }
      case 'unary': {
        yield* this.#visit(expression.range);
        const operandType = yield* this.#value(expression.operand);
        if (expression.operator === '!') return this.#record(expression, INT_TYPE);
        if (expression.operator === '~' && !isInteger(operandType)) {
          throw error('type.expected_integer', expression.operand.range, {
            type: formatType(operandType),
          });
        }
        return this.#record(expression, integerPromote(operandType));
      }
      case 'increment': {
        yield* this.#visit(expression.range);
        const target = yield* this.#lvalue(expression.operand);
        return this.#record(expression, target.type);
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
        if (['==', '!=', '<', '>', '<=', '>='].includes(operator)) {
          return this.#record(expression, INT_TYPE);
        }
        return this.#record(expression, usualArithmetic(leftType, rightType));
      }
      case 'assign': {
        yield* this.#visit(expression.range);
        const target = yield* this.#lvalue(expression.target);
        const valueType = yield* this.#value(expression.value);
        if (BITWISE_OR_MOD_ASSIGN.has(expression.operator)) {
          if (!isInteger(target.type)) {
            throw error('type.expected_integer', expression.target.range, {
              type: formatType(target.type),
            });
          }
          if (!isInteger(valueType)) {
            throw error('type.expected_integer', expression.value.range, {
              type: formatType(valueType),
            });
          }
        }
        return this.#record(expression, target.type);
      }
      case 'conditional': {
        yield* this.#visit(expression.range);
        yield* this.#value(expression.test);
        const consequent = yield* this.#expression(expression.consequent);
        const alternative = yield* this.#expression(expression.alternative);
        if (isVoid(consequent) && isVoid(alternative)) return this.#record(expression, VOID_TYPE);
        if (isVoid(consequent)) throw error('type.void_value', expression.consequent.range);
        if (isVoid(alternative)) throw error('type.void_value', expression.alternative.range);
        return this.#record(expression, usualArithmetic(consequent, alternative));
      }
      case 'cast': {
        yield* this.#visit(expression.range);
        const target = expression.type.type;
        if (isVoid(target)) {
          yield* this.#expression(expression.operand);
          return this.#record(expression, VOID_TYPE);
        }
        yield* this.#value(expression.operand);
        return this.#record(expression, target);
      }
      case 'sizeof': {
        yield* this.#visit(expression.range);
        if (expression.operand.kind === 'type_name') {
          if (isVoid(expression.operand.type)) {
            throw error('type.invalid_sizeof', expression.operand.range, { operator: 'sizeof' });
          }
        } else {
          if (expression.operand.kind === 'name') {
            yield* this.#visit(expression.operand.range);
            const symbol = this.#lookup(expression.operand.name, expression.operand.range);
            if (symbol.kind === 'function') {
              throw error('type.invalid_sizeof', expression.operand.range, { operator: 'sizeof' });
            }
            this.#symbols.set(expression.operand, symbol);
            this.#record(expression.operand, symbol.type);
          } else {
            const type = yield* this.#expression(expression.operand);
            if (isVoid(type)) {
              throw error('type.invalid_sizeof', expression.operand.range, { operator: 'sizeof' });
            }
          }
        }
        return this.#record(expression, UNSIGNED_LONG_TYPE);
      }
      case 'alignof': {
        yield* this.#visit(expression.range);
        if (isVoid(expression.type.type)) {
          throw error('type.invalid_sizeof', expression.type.range, { operator: '_Alignof' });
        }
        return this.#record(expression, UNSIGNED_LONG_TYPE);
      }
      case 'call':
        return yield* this.#call(expression);
    }
  }

  /** A modifiable lvalue: a non-const variable. */
  *#lvalue(expression: Expression): Gen<VariableSymbol> {
    if (expression.kind !== 'name') {
      yield* this.#expression(expression);
      throw error('type.not_assignable', expression.range);
    }
    yield* this.#visit(expression.range);
    const symbol = this.#lookup(expression.name, expression.range);
    if (symbol.kind !== 'variable') throw error('type.not_assignable', expression.range);
    if (symbol.type.const)
      throw error('type.const_assign', expression.range, { name: symbol.name });
    this.#symbols.set(expression, symbol);
    this.#record(expression, symbol.type);
    return symbol;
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
      yield* this.#argument(arg, params[i], symbol, i + 1);
    }
    if (call.args.length < params.length) {
      throw error('type.too_few_arguments', call.range, { function: symbol.name });
    }
    return this.#record(call, symbol.type.returns);
  }

  /**
   * One argument; `param` is undefined past a variadic function's parameters. A string literal
   * is accepted only as a library function's argument (design/language.md#supported-by-phase).
   */
  *#argument(
    arg: Expression,
    param: LibraryParameter | undefined,
    fn: FunctionSymbol,
    position: number,
  ): Gen<void> {
    const mismatch = () => error('type.argument_type', arg.range, { function: fn.name, position });
    if (arg.kind === 'string') {
      if (fn.library === undefined) throw unsupported('array', arg.range);
      if (param !== undefined && param !== 'string') throw mismatch();
      yield* this.#visit(arg.range);
      this.#staticData += arg.bytes.length + 1;
      return;
    }
    yield* this.#value(arg);
    if (param === 'string') {
      // `0` is a null pointer constant there: a pointer, a construct of 0.3.
      if (arg.kind === 'constant' && isInteger(arg.type) && arg.value === 0n) {
        throw unsupported('pointer', arg.range);
      }
      throw mismatch();
    }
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

  /**
   * Evaluates a checked constant expression. When `integerOnly` is true (`case`, `_Static_assert`),
   * C11 6.6p6 forbids floating operands except an immediate floating constant under a cast.
   */
  #evalConstant(expression: Expression, integerOnly: boolean): ScalarValue {
    const notConstant = () => error('type.not_constant', expression.range);
    const overflow = () => error('type.constant_overflow', expression.range);
    const checkedSigned = (value: bigint, type: Type): bigint => {
      const base = type.base as IntegerBaseType;
      if (value < minOf(base) || value > maxOf(base)) throw overflow();
      return value;
    };

    switch (expression.kind) {
      case 'constant':
        if (integerOnly && isFloating(expression.type)) throw notConstant();
        return expression.value;
      case 'sizeof': {
        const operandType =
          expression.operand.kind === 'type_name'
            ? expression.operand.type
            : this.#typeOf(expression.operand);
        return BigInt(sizeOf(operandType));
      }
      case 'alignof':
        return BigInt(alignOf(expression.type.type));
      case 'cast': {
        const to = unqualify(expression.type.type);
        if (!isArithmetic(to)) throw notConstant();
        if (integerOnly && !isInteger(to)) throw notConstant();
        const allowFloatLeaf =
          integerOnly &&
          expression.operand.kind === 'constant' &&
          isFloating(expression.operand.type);
        const val = this.#evalConstant(expression.operand, integerOnly && !allowFloatLeaf);
        const from =
          expression.operand.kind === 'constant'
            ? expression.operand.type
            : this.#typeOf(expression.operand);
        return this.#convertConstant(val, from, to, expression.range);
      }
      case 'unary': {
        const val = this.#evalConstant(expression.operand, integerOnly);
        const opType = integerPromote(this.#typeOf(expression.operand));
        if (expression.operator === '!') {
          return (typeof val === 'bigint' ? val === 0n : val === 0) ? 1n : 0n;
        }
        if (expression.operator === '+') {
          return isFloating(opType) ? (val as number) : (val as bigint);
        }
        if (expression.operator === '~') {
          const base = opType.base as IntegerBaseType;
          const bits = bitsOf(base);
          const inverted = ~(val as bigint);
          return isSigned(base) ? BigInt.asIntN(bits, inverted) : BigInt.asUintN(bits, inverted);
        }
        // '-'
        if (isFloating(opType)) {
          const neg = -(val as number);
          return opType.base === 'float' ? Math.fround(neg) : neg;
        }
        const neg = -(val as bigint);
        const base = opType.base as IntegerBaseType;
        return isSigned(base) ? checkedSigned(neg, opType) : BigInt.asUintN(bitsOf(base), neg);
      }
      case 'conditional': {
        const test = this.#evalConstant(expression.test, integerOnly);
        const truthy = typeof test === 'bigint' ? test !== 0n : test !== 0;
        const branch = truthy ? expression.consequent : expression.alternative;
        const val = this.#evalConstant(branch, integerOnly);
        return this.#convertConstant(
          val,
          this.#typeOf(branch),
          this.#typeOf(expression),
          expression.range,
        );
      }
      case 'binary': {
        const { operator } = expression;
        if (operator === ',') throw notConstant();
        const rawLeft = this.#evalConstant(expression.left, integerOnly);
        const leftTruthy = typeof rawLeft === 'bigint' ? rawLeft !== 0n : rawLeft !== 0;
        if (operator === '&&' && !leftTruthy) return 0n;
        if (operator === '||' && leftTruthy) return 1n;
        const rawRight = this.#evalConstant(expression.right, integerOnly);
        if (operator === '&&' || operator === '||') {
          const rightTruthy = typeof rawRight === 'bigint' ? rawRight !== 0n : rawRight !== 0;
          return rightTruthy ? 1n : 0n;
        }
        const leftType = this.#typeOf(expression.left);
        const rightType = this.#typeOf(expression.right);
        if (operator === '<<' || operator === '>>') {
          const opType = integerPromote(leftType);
          const base = opType.base as IntegerBaseType;
          const left = convertValue(rawLeft, leftType, opType, expression.range) as bigint;
          const right = rawRight as bigint;
          const width = BigInt(bitsOf(base));
          if (right < 0n || right >= width) throw overflow();
          if (operator === '<<') {
            if (isSigned(base)) {
              if (left < 0n) throw overflow();
              const shifted = left << right;
              if (shifted > maxOf(base)) throw overflow();
              return shifted;
            }
            return BigInt.asUintN(bitsOf(base), left << right);
          }
          return left >> right;
        }
        const opType = usualArithmetic(leftType, rightType);
        const left = this.#convertConstant(rawLeft, leftType, opType, expression.range);
        const right = this.#convertConstant(rawRight, rightType, opType, expression.range);
        if (['==', '!=', '<', '>', '<=', '>='].includes(operator)) {
          switch (operator) {
            case '==':
              return BigInt(Number(left === right));
            case '!=':
              return BigInt(Number(left !== right));
            case '<':
              return BigInt(Number(left < right));
            case '>':
              return BigInt(Number(left > right));
            case '<=':
              return BigInt(Number(left <= right));
            case '>=':
              return BigInt(Number(left >= right));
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
          return opType.base === 'float' ? Math.fround(res) : res;
        }
        const l = left as bigint;
        const r = right as bigint;
        const base = opType.base as IntegerBaseType;
        const bits = bitsOf(base);
        const signed = isSigned(base);
        const wrapOrCheck = (v: bigint): bigint =>
          signed ? checkedSigned(v, opType) : BigInt.asUintN(bits, v);
        switch (operator) {
          case '+':
            return wrapOrCheck(l + r);
          case '-':
            return wrapOrCheck(l - r);
          case '*':
            return wrapOrCheck(l * r);
          case '/':
          case '%': {
            if (r === 0n) throw notConstant();
            const quotient = wrapOrCheck(l / r);
            return operator === '/' ? quotient : wrapOrCheck(l % r);
          }
          case '&':
            return wrapOrCheck(l & r);
          case '|':
            return wrapOrCheck(l | r);
          case '^':
            return wrapOrCheck(l ^ r);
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
