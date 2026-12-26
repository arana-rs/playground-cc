// Read-only, zero-step-cost C11 + gdb expression analyzer and evaluator over a paused frame
// (design/debugger.md#commands, design/memory.md).
import type {
  BaseSpecifier,
  BinaryOperator,
  Expression,
  MemberDesignatorPart,
  TypeName,
} from '../ast';
import type {
  Symbol as CheckerSymbol,
  EnumConstantSymbol,
  FunctionSymbol,
  LexicalScope,
  Program,
  TagDef,
  VariableSymbol,
} from '../checker';
import { DiagnosticError, type Position, type Range } from '../diagnostic';
import type { DebugFrameView, Interpreter } from '../interpreter';
import { Lexer } from '../lexer';
import type { Limits } from '../limits';
import {
  type Block,
  isPointerValue,
  isProvenanceByteValue,
  isUnwrittenValue,
  NULL_POINTER,
  type PointerValue,
  type RawCell,
  type RuntimeValue,
} from '../memory';
import { Parser } from '../parser';
import { type MacroDef, Preprocessor } from '../preprocessor';
import { SourceFile } from '../source';
import { Steps } from '../steps';
import { TokenStream } from '../tokens';
import {
  adjustParam,
  alignOf,
  arrayType,
  bitsOf,
  canAssignPointer,
  canCast,
  canCompareEqualityPointers,
  canCompareRelationalPointers,
  canSubtractPointers,
  commonPointerType,
  compatibleTypes,
  containsConst,
  convertValue,
  decay,
  enumType,
  type FunctionType,
  formatType,
  functionType,
  INT_TYPE,
  integerBase,
  integerPromote,
  isArithmetic,
  isComplete,
  isConstType,
  isEnum,
  isFloating,
  isFunction,
  isInteger,
  isPointer,
  isRecord,
  isScalar,
  isSigned,
  isVoid,
  isVoidPointer,
  maxOf,
  minOf,
  PTRDIFF_T_TYPE,
  pointerType,
  qualifyConst,
  recordType,
  type ScalarValue,
  SIZE_T_TYPE,
  scalarType,
  sizeOf,
  sizeOfBig,
  type Type,
  typeDepth,
  unqualify,
  unwrapOuterAlias,
  usualArithmetic,
  VOID_TYPE,
} from '../types';
import { createEphemeralBlock, cutText, debugMemoryErrorToDebugError } from './format';
import type { DebugError, PtypeBody, PtypeEnumerator, PtypeMember } from './types';

export interface HistoryEntry {
  readonly index: number;
  readonly type: Type;
  readonly truncated: boolean;
  readonly unwritten?: boolean;
  readonly value?: RuntimeValue;
  /** Stored only for completely printed aggregates within `printedElements`. */
  readonly cells?: readonly RawCell[];
}

export interface DebugLValue {
  readonly block: Block;
  readonly offset: bigint;
  readonly type: Type;
  readonly isConst: boolean;
  readonly kind: 'local' | 'global' | 'heap' | 'string' | 'history';
  readonly name?: string;
}

export interface EvalResult {
  readonly type: Type;
  readonly isNullConstant?: boolean;
  readonly lvalue?: DebugLValue;
  readonly value?: RuntimeValue;
  readonly unwritten?: boolean;
  readonly isSlice?: {
    readonly block: Block;
    readonly offset: bigint;
    readonly elementType: Type;
    readonly count: bigint;
  };
  readonly functionSymbol?: FunctionSymbol;
}

export type EvalOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DebugError };

export interface DebugEvalContext {
  readonly program: Program;
  readonly interpreter?: Interpreter;
  readonly frameIndex: number;
  readonly tuFile?: string;
  readonly history: readonly HistoryEntry[];
  readonly macros: ReadonlyMap<string, MacroDef>;
  readonly limits: Readonly<Limits>;
}

class DebugEvalException extends Error {
  constructor(readonly debugError: DebugError) {
    super(debugError.code);
  }
}

function fail(
  code: DebugError['code'],
  args: Readonly<Record<string, string | number>> = {},
  diagnostic?: DebugError['diagnostic'],
): never {
  throw new DebugEvalException({
    code,
    args,
    ...(diagnostic !== undefined && { diagnostic }),
  });
}

function fromDiagnosticError(err: DiagnosticError, textLimit: number): DebugError {
  const { diagnostic } = err;
  const cutArgs = Object.fromEntries(
    Object.entries(diagnostic.args).map(([k, v]) => [
      k,
      typeof v === 'string' ? cutText(v, textLimit) : v,
    ]),
  );
  const cleaned = { ...diagnostic, args: cutArgs };
  switch (diagnostic.code) {
    case 'limit.nesting':
      return { code: 'nesting_limit', args: cutArgs, diagnostic: cleaned };
    case 'ub.division_by_zero':
      return { code: 'division_by_zero', args: cutArgs, diagnostic: cleaned };
    case 'ub.signed_overflow':
      return { code: 'overflow', args: cutArgs, diagnostic: cleaned };
    case 'ub.invalid_shift':
      return { code: 'shift_invalid', args: cutArgs, diagnostic: cleaned };
    case 'ub.float_conversion':
      return { code: 'float_to_int', args: cutArgs, diagnostic: cleaned };
    case 'ub.invalid_pointer':
      return { code: 'memory_invalid_pointer', args: cutArgs, diagnostic: cleaned };
    case 'ub.null_dereference':
      return { code: 'memory_null_dereference', args: cutArgs, diagnostic: cleaned };
    case 'ub.use_after_free':
      return { code: 'memory_use_after_free', args: cutArgs, diagnostic: cleaned };
    case 'ub.dangling_pointer':
      return { code: 'memory_dangling_pointer', args: cutArgs, diagnostic: cleaned };
    case 'ub.out_of_bounds':
      return { code: 'memory_out_of_bounds', args: cutArgs, diagnostic: cleaned };
    case 'ub.string_literal_write':
      return { code: 'string_literal_write', args: cutArgs, diagnostic: cleaned };
    case 'ub.const_write':
      return { code: 'const_write', args: cutArgs, diagnostic: cleaned };
    default:
      if (diagnostic.code.startsWith('syntax.')) {
        return { code: 'syntax_error', args: cutArgs, diagnostic: cleaned };
      }
      return { code: 'type_error', args: cutArgs, diagnostic: cleaned };
  }
}

function comparePos(a: Position, b: Position): number {
  return a.line - b.line || a.column - b.column;
}

function positionInRange(pos: Position, range: Range): boolean {
  return comparePos(pos, range.start) >= 0 && comparePos(pos, range.end) < 0;
}

function getSelectedFrame(ctx: DebugEvalContext): DebugFrameView | undefined {
  if (ctx.interpreter === undefined) return undefined;
  const frames = ctx.interpreter.debugFrames();
  return frames[ctx.frameIndex];
}

function getStopPosition(ctx: DebugEvalContext): { file?: string; pos?: Position } {
  if (ctx.interpreter === undefined) return {};
  const range = ctx.interpreter.currentStopLocation(ctx.frameIndex);
  if (range === undefined) return {};
  return { file: range.file, pos: range.start };
}

function getTuFile(ctx: DebugEvalContext): string | undefined {
  return (
    getSelectedFrame(ctx)?.fn.file ??
    ctx.tuFile ??
    ctx.program.main.file ??
    ctx.program.units[0]?.file
  );
}

function completeStaticVariable(program: Program, sym: VariableSymbol): VariableSymbol {
  if (sym.storage !== 'static' || sym.slot < 0 || isComplete(sym.type)) return sym;
  const entry = program.statics[sym.slot];
  if (entry !== undefined && isComplete(entry.type)) {
    return { ...sym, type: entry.type };
  }
  return sym;
}

function isFileScopeRef(program: Program, scope: string, quoted?: boolean): boolean {
  return (
    Boolean(quoted) ||
    scope.includes('.') ||
    program.scopes.some((s) => s.parentId === undefined && s.range.file === scope)
  );
}

function resolveFileScopeSymbol(
  program: Program,
  file: string,
  name: string,
  textLimit: number,
): CheckerSymbol {
  const root = program.scopes.find((s) => s.parentId === undefined && s.range.file === file);
  if (root === undefined) {
    fail('no_source_line', { file: cutText(file, textLimit) });
  }
  const entry = root.ordinary.find((e) => e.name === name);
  if (entry === undefined) {
    fail('unknown_symbol', { name: cutText(`${file}::${name}`, textLimit) });
  }
  return entry.symbol.kind === 'variable'
    ? completeStaticVariable(program, entry.symbol)
    : entry.symbol;
}

function canonicalFunctionSymbol(program: Program, sym: FunctionSymbol): FunctionSymbol {
  if (sym.storage !== 'static') {
    return program.functions.get(sym.name) ?? sym;
  }
  return sym;
}

function resolveScopedFunction(
  program: Program,
  name: string,
  tuFile: string | undefined,
  textLimit: number,
): FunctionSymbol {
  const defined = program.allFunctions.filter(
    (fn) => fn.name === name && fn.definition !== undefined,
  );
  if (defined.length === 0) {
    fail('unknown_function', { name: cutText(name, textLimit) });
  }
  const ext = defined.find((fn) => fn.storage !== 'static');
  if (ext !== undefined) return ext;
  if (tuFile !== undefined) {
    const local = defined.find((fn) => fn.file === tuFile);
    if (local !== undefined) return local;
  }
  if (defined.length === 1) return defined[0] as FunctionSymbol;
  fail('ambiguous_function', {
    name: cutText(name, textLimit),
    files: cutText(defined.map((fn) => fn.file ?? '').join(', '), textLimit),
  });
}

function findActiveScopeChain(
  program: Program,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): readonly LexicalScope[] {
  const root =
    (tuFile !== undefined
      ? program.scopes.find((s) => s.parentId === undefined && s.range.file === tuFile)
      : undefined) ?? program.scopes[0];
  if (root === undefined) return [];
  if (pos === undefined) {
    if (frame !== undefined) {
      const fnScope = program.scopes.find((s) => s.fn === frame.fn);
      if (fnScope !== undefined) {
        const chain: LexicalScope[] = [];
        let cur: LexicalScope | undefined = fnScope;
        while (cur !== undefined) {
          chain.push(cur);
          cur = cur.parentId !== undefined ? program.scopes[cur.parentId] : undefined;
        }
        return chain;
      }
    }
    return [root];
  }

  let best: LexicalScope | undefined;
  let bestDepth = 0;
  for (const scope of program.scopes) {
    if (scope.parentId === undefined) continue;
    if (frame !== undefined && !scopeBelongsToFunction(program, scope, frame.fn)) continue;
    if (file !== undefined && scope.range.file !== file) continue;
    if (!positionInRange(pos, scope.range)) continue;
    let depth = 0;
    let cur: LexicalScope | undefined = scope;
    while (cur?.parentId !== undefined) {
      depth++;
      cur = program.scopes[cur.parentId];
    }
    if (depth >= bestDepth) {
      bestDepth = depth;
      best = scope;
    }
  }

  if (best === undefined) {
    best =
      (frame !== undefined ? program.scopes.find((s) => s.fn === frame.fn) : undefined) ?? root;
  }

  const chain: LexicalScope[] = [];
  let cur: LexicalScope | undefined = best;
  while (cur !== undefined) {
    chain.push(cur);
    cur = cur.parentId !== undefined ? program.scopes[cur.parentId] : undefined;
  }
  return chain; // innermost first
}

function buildTypedefs(
  program: Program,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): ReadonlyMap<string, boolean> {
  const chain = findActiveScopeChain(program, tuFile, file, pos, frame);
  const map = new Map<string, boolean>();
  for (let i = chain.length - 1; i >= 0; i--) {
    const scope = chain[i] as LexicalScope;
    const checkPos =
      scope.parentId !== undefined &&
      pos !== undefined &&
      (file === undefined || scope.range.file === file);
    for (const entry of scope.ordinary) {
      if (checkPos && comparePos(pos, entry.declaredAfter) < 0) continue;
      map.set(entry.name, entry.symbol.kind === 'typedef');
    }
  }
  return map;
}

function lookupOrdinary(
  program: Program,
  name: string,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): CheckerSymbol | undefined {
  const chain = findActiveScopeChain(program, tuFile, file, pos, frame);
  for (const scope of chain) {
    const checkPos =
      scope.parentId !== undefined &&
      pos !== undefined &&
      (file === undefined || scope.range.file === file);
    for (const entry of scope.ordinary) {
      if (entry.name !== name) continue;
      if (checkPos && comparePos(pos, entry.declaredAfter) < 0) continue;
      return entry.symbol.kind === 'variable'
        ? completeStaticVariable(program, entry.symbol)
        : entry.symbol;
    }
  }
  // Fall back to external globals and external functions across translation units.
  for (const entry of program.statics) {
    if (entry.linkage === 'external' && entry.name === name) {
      return {
        kind: 'variable',
        name: entry.name,
        type: entry.type,
        storage: 'static',
        linkage: 'external',
        slot: entry.slot,
        range: entry.range ?? dummyRange(),
      };
    }
  }
  const fn = program.functions.get(name);
  if (fn !== undefined && fn.storage !== 'static') return fn;
  return undefined;
}

function lookupTag(
  program: Program,
  kind: 'struct' | 'union' | 'enum',
  tag: string,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): TagDef | undefined {
  const chain = findActiveScopeChain(program, tuFile, file, pos, frame);
  for (const scope of chain) {
    const checkPos =
      scope.parentId !== undefined &&
      pos !== undefined &&
      (file === undefined || scope.range.file === file);
    for (const entry of scope.tags) {
      if (entry.name !== tag || entry.def.kind !== kind) continue;
      if (checkPos && comparePos(pos, entry.declaredAfter) < 0) continue;
      return entry.def;
    }
  }
  return undefined;
}

function scopeBelongsToFunction(
  program: Program,
  scope: LexicalScope,
  fn: FunctionSymbol,
): boolean {
  let cur: LexicalScope | undefined = scope;
  while (cur !== undefined) {
    if (cur.fn !== undefined) return cur.fn === fn;
    cur = cur.parentId !== undefined ? program.scopes[cur.parentId] : undefined;
  }
  return false;
}

function createDebugParser(
  text: string,
  macros: ReadonlyMap<string, MacroDef>,
  nesting: number,
  maxSteps: number,
): Parser {
  const file = new SourceFile('<debugger>', text);
  const steps = new Steps(maxSteps);
  const lexer = new Lexer(file, steps, { debug: true });
  const pp = new Preprocessor(lexer, steps, { initialMacros: macros, nesting });
  const tokens = new TokenStream(pp, steps);
  return new Parser(tokens, steps, nesting, { debug: true });
}

function parseDebugExpression(
  text: string,
  ctx: DebugEvalContext,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): Expression {
  const typedefs = buildTypedefs(ctx.program, tuFile, file, pos, frame);
  const parser = createDebugParser(text, ctx.macros, ctx.limits.nesting, ctx.limits.steps);
  const hasOffsetof =
    tuFile !== undefined
      ? (ctx.program.hasOffsetofByFile.get(tuFile) ?? false)
      : ctx.program.hasOffsetof;
  return parser.parseExpression(typedefs, hasOffsetof);
}

function parseDebugTypeName(
  text: string,
  ctx: DebugEvalContext,
  tuFile?: string,
  file?: string,
  pos?: Position,
  frame?: DebugFrameView,
): TypeName {
  const typedefs = buildTypedefs(ctx.program, tuFile, file, pos, frame);
  const parser = createDebugParser(text, ctx.macros, ctx.limits.nesting, ctx.limits.steps);
  const hasOffsetof =
    tuFile !== undefined
      ? (ctx.program.hasOffsetofByFile.get(tuFile) ?? false)
      : ctx.program.hasOffsetof;
  return parser.parseTypeName(typedefs, hasOffsetof);
}

function makePointerToBlock(block: Block, offset = 0n): PointerValue {
  return { kind: 'pointer', block, offset, address: block.address + offset };
}

function comparisonOp(operator: BinaryOperator): boolean {
  return ['==', '!=', '<', '>', '<=', '>='].includes(operator);
}

class Evaluator {
  readonly #ctx: DebugEvalContext;
  readonly #tuFile?: string;
  readonly #file?: string;
  readonly #pos?: Position;
  readonly #frame?: DebugFrameView;
  #depth = 0;

  constructor(
    ctx: DebugEvalContext,
    tuFile?: string,
    file?: string,
    pos?: Position,
    frame?: DebugFrameView,
  ) {
    this.#ctx = ctx;
    if (tuFile !== undefined) this.#tuFile = tuFile;
    if (file !== undefined) this.#file = file;
    if (pos !== undefined) this.#pos = pos;
    if (frame !== undefined) this.#frame = frame;
  }

  #enter(): void {
    this.#depth++;
    if (this.#depth > this.#ctx.limits.nesting) {
      fail('nesting_limit', { limit: this.#ctx.limits.nesting });
    }
  }

  #leave(): void {
    this.#depth--;
  }

  resolveTypeName(typeName: TypeName): Type {
    this.#enter();
    try {
      const base = this.#resolveBaseSpecifier(typeName.specifier);
      let cur = base;
      for (let i = typeName.parts.length - 1; i >= 0; i--) {
        const part = typeName.parts[i] as (typeof typeName.parts)[number];
        if (part.kind === 'pointer') {
          cur = pointerType(cur, { ...(part.const && { const: true }) });
        } else if (part.kind === 'array') {
          if (isVoid(cur) || !isComplete(cur)) {
            fail('type_error', { type: cutText(formatType(cur), this.#ctx.limits.text) });
          }
          let len: bigint | undefined;
          if (part.size !== undefined) {
            const sizeEval = this.evalRValue(part.size);
            if (!isInteger(sizeEval.type)) {
              fail('type_error', {
                type: cutText(formatType(sizeEval.type), this.#ctx.limits.text),
              });
            }
            const big = this.#asBigInt(sizeEval);
            if (big <= 0n) fail('type_error', {});
            len = big;
          }
          cur = arrayType(cur, len);
        } else if (part.kind === 'function') {
          if (part.params.variadic) {
            fail('type_error', {});
          }
          if (cur.kind === 'array' || cur.kind === 'function') {
            fail('type_error', { type: cutText(formatType(cur), this.#ctx.limits.text) });
          }
          const params: Type[] = [];
          for (const param of part.params.params) {
            const rawParam = this.resolveTypeName(param.type);
            if (isVoid(rawParam)) {
              fail('type_error', {});
            }
            params.push(adjustParam(rawParam));
          }
          cur = functionType(unqualify(cur), params, false);
        } else {
          fail('type_error', {});
        }
        if (typeDepth(cur) > this.#ctx.limits.nesting) {
          fail('nesting_limit', { limit: this.#ctx.limits.nesting });
        }
      }
      return cur;
    } finally {
      this.#leave();
    }
  }

  #resolveBaseSpecifier(spec: BaseSpecifier): Type {
    switch (spec.kind) {
      case 'scalar':
        return scalarType(spec.base, { ...(spec.const && { const: true }) });
      case 'typedef_ref': {
        const sym = lookupOrdinary(
          this.#ctx.program,
          spec.name,
          this.#tuFile,
          this.#file,
          this.#pos,
          this.#frame,
        );
        if (sym?.kind !== 'typedef') {
          fail('unknown_symbol', { name: cutText(spec.name, this.#ctx.limits.text) });
        }
        const withName: Type = { ...sym.type, alias: spec.name };
        return spec.const ? qualifyConst(withName) : withName;
      }
      case 'record': {
        if (spec.items !== undefined) fail('type_error', {});
        if (spec.tag === undefined) fail('type_error', {});
        const def = lookupTag(
          this.#ctx.program,
          spec.recordKind,
          spec.tag,
          this.#tuFile,
          this.#file,
          this.#pos,
          this.#frame,
        );
        if (def === undefined || (def.kind !== 'struct' && def.kind !== 'union')) {
          fail('unknown_symbol', {
            name: cutText(`${spec.recordKind} ${spec.tag}`, this.#ctx.limits.text),
          });
        }
        return recordType(def, { ...(spec.const && { const: true }) });
      }
      case 'enum': {
        if (spec.enumerators !== undefined) fail('type_error', {});
        if (spec.tag === undefined) fail('type_error', {});
        const def = lookupTag(
          this.#ctx.program,
          'enum',
          spec.tag,
          this.#tuFile,
          this.#file,
          this.#pos,
          this.#frame,
        );
        if (def === undefined || def.kind !== 'enum') {
          fail('unknown_symbol', { name: cutText(`enum ${spec.tag}`, this.#ctx.limits.text) });
        }
        return enumType(def, { ...(spec.const && { const: true }) });
      }
    }
  }

  eval(expr: Expression): EvalResult {
    this.#enter();
    try {
      return this.#evalInner(expr);
    } finally {
      this.#leave();
    }
  }

  evalRValue(expr: Expression): EvalResult {
    const res = this.eval(expr);
    if (res.type.kind === 'function') {
      return { type: pointerType(res.type), value: res.value };
    }
    if (res.isSlice !== undefined) fail('type_error', {});
    if (res.unwritten) fail('unwritten_value', {});
    if (res.lvalue !== undefined) {
      if (res.type.kind === 'array') {
        const ptr = makePointerToBlock(res.lvalue.block, res.lvalue.offset);
        return { type: decay(res.type), value: ptr };
      }
      if (isRecord(res.type)) {
        const interp = this.#requireInterpreter();
        const size = sizeOf(res.type);
        const cells = interp.memory.readBytesChecked(res.lvalue.block, res.lvalue.offset, size);
        if (cells === undefined) {
          fail('memory_out_of_bounds', {
            size: res.lvalue.block.size,
            offset: Number(res.lvalue.offset),
            ...(res.lvalue.name !== undefined && {
              name: cutText(res.lvalue.name, this.#ctx.limits.text),
            }),
          });
        }
        return { type: res.type, value: { kind: 'aggregate', cells } };
      }
      const val = this.#readScalarLValue(res.lvalue);
      return { type: unqualify(res.type), value: val };
    }
    return res;
  }

  #evalFunctionSymbol(sym: FunctionSymbol): EvalResult {
    const canonical = canonicalFunctionSymbol(this.#ctx.program, sym);
    if (canonical.type.variadic) {
      fail('type_error', { name: cutText(canonical.name, this.#ctx.limits.text) });
    }
    const interp = this.#requireInterpreter();
    if (interp.functionAddress(canonical) === undefined) {
      fail('not_in_scope', { name: cutText(canonical.name, this.#ctx.limits.text) });
    }
    return {
      type: canonical.type,
      value: interp.functionPointer(canonical),
      functionSymbol: canonical,
    };
  }

  #isNullConstantUnevaluated(expr: Expression): boolean {
    if (expr.kind === 'constant') {
      return typeof expr.value === 'bigint' && expr.value === 0n && isInteger(expr.type);
    }
    if (expr.kind === 'name') {
      const sym = lookupOrdinary(
        this.#ctx.program,
        expr.name,
        this.#tuFile,
        this.#file,
        this.#pos,
        this.#frame,
      );
      return sym?.kind === 'enum_constant' && sym.value === 0n;
    }
    if (expr.kind === 'scoped') {
      if (isFileScopeRef(this.#ctx.program, expr.scope, expr.quoted)) {
        const sym = resolveFileScopeSymbol(
          this.#ctx.program,
          expr.scope,
          expr.name,
          this.#ctx.limits.text,
        );
        return sym.kind === 'enum_constant' && sym.value === 0n;
      }
      const fn = resolveScopedFunction(
        this.#ctx.program,
        expr.scope,
        this.#tuFile,
        this.#ctx.limits.text,
      );
      for (let i = this.#ctx.program.scopes.length - 1; i >= 0; i--) {
        const scope = this.#ctx.program.scopes[i] as LexicalScope;
        if (!scopeBelongsToFunction(this.#ctx.program, scope, fn)) continue;
        for (const entry of scope.ordinary) {
          if (entry.name !== expr.name) continue;
          return entry.symbol.kind === 'enum_constant' && entry.symbol.value === 0n;
        }
      }
      return false;
    }
    if (expr.kind === 'cast') {
      const target = this.resolveTypeName(expr.type);
      return (
        target.kind === 'pointer' &&
        isVoidPointer(target) &&
        !target.const &&
        !target.target.const &&
        isInteger(this.#typeofUnevaluated(expr.operand)) &&
        this.#isNullConstantUnevaluated(expr.operand)
      );
    }
    return false;
  }

  #requireInterpreter(): Interpreter {
    if (this.#ctx.interpreter === undefined) fail('not_running', {});
    return this.#ctx.interpreter;
  }

  #readScalarLValue(lv: DebugLValue): RuntimeValue {
    const interp = this.#requireInterpreter();
    const ptr = makePointerToBlock(lv.block, lv.offset);
    const err = interp.memory.validateDebugAccess(ptr, sizeOfBig(lv.type), false);
    if (err !== undefined) {
      throw new DebugEvalException(debugMemoryErrorToDebugError(err, this.#ctx.limits.text));
    }
    const read = interp.memory.readScalarDebug(lv.block, lv.offset, lv.type);
    if (read === undefined) {
      fail('memory_out_of_bounds', {
        size: lv.block.size,
        offset: Number(lv.offset),
      });
    }
    if (read.kind === 'unwritten') {
      fail(
        'unwritten_value',
        lv.name !== undefined ? { name: cutText(lv.name, this.#ctx.limits.text) } : {},
      );
    }
    return read.value;
  }

  #asScalar(res: EvalResult): ScalarValue {
    const v = res.value;
    if (v === undefined || isUnwrittenValue(v)) fail('unwritten_value', {});
    if (isProvenanceByteValue(v)) return v.value;
    if (isPointerValue(v)) fail('type_error', {});
    if (typeof v === 'object') fail('type_error', {});
    return v;
  }

  #asBigInt(res: EvalResult): bigint {
    const s = this.#asScalar(res);
    if (typeof s !== 'bigint') fail('type_error', {});
    return s;
  }

  #isTruthy(res: EvalResult): boolean {
    if (isPointer(res.type) && isPointerValue(res.value)) {
      return res.value.address !== 0n;
    }
    const s = this.#asScalar(res);
    return typeof s === 'bigint' ? s !== 0n : s !== 0;
  }

  #checkedInteger(value: bigint, type: Type): bigint {
    if (type.kind !== 'scalar' && !isEnum(type)) fail('type_error', {});
    const base = integerBase(type as Parameters<typeof integerBase>[0]);
    if (isSigned(base)) {
      if (value < minOf(base) || value > maxOf(base)) {
        fail('overflow', { type: cutText(formatType(type), this.#ctx.limits.text) });
      }
      return value;
    }
    return BigInt.asUintN(bitsOf(base), value);
  }

  #convertRuntime(value: RuntimeValue, from: Type, to: Type, isNullConst: boolean): RuntimeValue {
    if (isVoid(to)) return undefined;
    if (isRecord(from) && isRecord(to)) return value;
    if (isPointer(from) && isPointer(to)) return value;
    if (isPointer(from) && isInteger(to)) {
      const ptr = value as PointerValue;
      if (to.kind === 'scalar' && to.base === '_Bool') return ptr.address !== 0n ? 1n : 0n;
      try {
        return convertValue(ptr.address, SIZE_T_TYPE, to, dummyRange());
      } catch (err) {
        if (err instanceof DiagnosticError) {
          throw new DebugEvalException(fromDiagnosticError(err, this.#ctx.limits.text));
        }
        throw err;
      }
    }
    if (isInteger(from) && isPointer(to)) {
      const big = this.#asBigInt({ type: from, value });
      if (big === 0n && isNullConst) return NULL_POINTER;
      if (big === 0n) return NULL_POINTER;
      fail('type_error', {
        from: cutText(formatType(from), this.#ctx.limits.text),
        to: cutText(formatType(to), this.#ctx.limits.text),
      });
    }
    if (
      from.kind === 'scalar' &&
      from.base === 'unsigned char' &&
      to.kind === 'scalar' &&
      to.base === 'unsigned char'
    ) {
      return value;
    }
    const scalar = this.#asScalar({ type: from, value });
    try {
      return convertValue(scalar, from, to, dummyRange());
    } catch (err) {
      if (err instanceof DiagnosticError) {
        throw new DebugEvalException(fromDiagnosticError(err, this.#ctx.limits.text));
      }
      throw err;
    }
  }

  #variableLValue(sym: VariableSymbol, preferredFrame?: DebugFrameView): EvalResult {
    const interp = this.#requireInterpreter();
    if (sym.builtin === 'stdin') {
      const block = interp.staticBlock(-2);
      if (block === undefined) fail('not_in_scope', { name: 'stdin' });
      return {
        type: sym.type,
        lvalue: { block, offset: 0n, type: sym.type, isConst: true, kind: 'global', name: 'stdin' },
      };
    }
    if (sym.storage === 'static') {
      if (sym.slot < 0) {
        fail('not_in_scope', { name: cutText(sym.name, this.#ctx.limits.text) });
      }
      const block = interp.staticBlock(sym.slot);
      if (block === undefined) {
        fail('not_in_scope', { name: cutText(sym.name, this.#ctx.limits.text) });
      }
      return {
        type: sym.type,
        lvalue: {
          block,
          offset: 0n,
          type: sym.type,
          isConst: isConstType(sym.type),
          kind: 'global',
          name: sym.name,
        },
      };
    }
    const frame = preferredFrame ?? getSelectedFrame(this.#ctx);
    if (frame === undefined) fail('not_running', {});
    const block = frame.blocks[sym.slot];
    if (block === undefined || !block.alive) {
      fail('not_in_scope', { name: cutText(sym.name, this.#ctx.limits.text) });
    }
    return {
      type: sym.type,
      lvalue: {
        block,
        offset: 0n,
        type: sym.type,
        isConst: isConstType(sym.type),
        kind: 'local',
        name: sym.name,
      },
    };
  }

  #evalInner(expr: Expression): EvalResult {
    switch (expr.kind) {
      case 'constant':
        return {
          type: expr.type,
          value: expr.value,
          ...(typeof expr.value === 'bigint' &&
            expr.value === 0n &&
            isInteger(expr.type) && { isNullConstant: true }),
        };

      case 'string': {
        const bytes = expr.bytes;
        const cells: RawCell[] = new Array(bytes.length + 1);
        for (let i = 0; i < bytes.length; i++) cells[i] = { init: true, byte: bytes[i] as number };
        cells[bytes.length] = { init: true, byte: 0 };
        const block = createEphemeralBlock(cells);
        const type = arrayType(scalarType('char', { const: true }), BigInt(cells.length));
        return {
          type,
          lvalue: {
            block,
            offset: 0n,
            type,
            isConst: true,
            kind: 'string',
          },
        };
      }

      case 'name': {
        const sym = lookupOrdinary(
          this.#ctx.program,
          expr.name,
          this.#tuFile,
          this.#file,
          this.#pos,
          this.#frame,
        );
        if (sym === undefined) {
          fail('unknown_symbol', { name: cutText(expr.name, this.#ctx.limits.text) });
        }
        if (sym.kind === 'enum_constant') {
          return {
            type: INT_TYPE,
            value: (sym as EnumConstantSymbol).value,
            ...(sym.value === 0n && { isNullConstant: true }),
          };
        }
        if (sym.kind === 'function') {
          return this.#evalFunctionSymbol(sym);
        }
        if (sym.kind === 'typedef') {
          fail('type_error', { name: cutText(expr.name, this.#ctx.limits.text) });
        }
        return this.#variableLValue(sym);
      }

      case 'scoped': {
        if (isFileScopeRef(this.#ctx.program, expr.scope, expr.quoted)) {
          const sym = resolveFileScopeSymbol(
            this.#ctx.program,
            expr.scope,
            expr.name,
            this.#ctx.limits.text,
          );
          if (sym.kind === 'enum_constant') {
            return {
              type: INT_TYPE,
              value: sym.value,
              ...(sym.value === 0n && { isNullConstant: true }),
            };
          }
          if (sym.kind === 'function') {
            return this.#evalFunctionSymbol(sym);
          }
          if (sym.kind === 'typedef') {
            fail('type_error', { name: cutText(expr.name, this.#ctx.limits.text) });
          }
          return this.#variableLValue(sym);
        }
        const fn = resolveScopedFunction(
          this.#ctx.program,
          expr.scope,
          this.#tuFile,
          this.#ctx.limits.text,
        );
        const interp = this.#requireInterpreter();
        const frames = interp.debugFrames();
        const selected = frames[this.#ctx.frameIndex];
        const liveFrame = selected?.fn === fn ? selected : frames.find((f) => f.fn === fn);

        let foundStatic: VariableSymbol | undefined;
        let foundLocal: VariableSymbol | undefined;
        for (let i = this.#ctx.program.scopes.length - 1; i >= 0; i--) {
          const scope = this.#ctx.program.scopes[i] as LexicalScope;
          if (!scopeBelongsToFunction(this.#ctx.program, scope, fn)) continue;
          for (const entry of scope.ordinary) {
            if (entry.name !== expr.name) continue;
            if (entry.symbol.kind === 'enum_constant') {
              return {
                type: INT_TYPE,
                value: entry.symbol.value,
                ...(entry.symbol.value === 0n && { isNullConstant: true }),
              };
            }
            if (entry.symbol.kind !== 'variable') continue;
            const sym = completeStaticVariable(this.#ctx.program, entry.symbol);
            if (sym.storage === 'static') {
              foundStatic ??= sym;
            } else if (liveFrame?.blocks[sym.slot]?.alive) {
              return this.#variableLValue(sym, liveFrame);
            } else {
              foundLocal ??= sym;
            }
          }
        }
        if (foundStatic !== undefined) return this.#variableLValue(foundStatic);
        if (foundLocal !== undefined) {
          fail('not_in_scope', {
            name: cutText(`${expr.scope}::${expr.name}`, this.#ctx.limits.text),
          });
        }
        return fail('unknown_symbol', {
          name: cutText(`${expr.scope}::${expr.name}`, this.#ctx.limits.text),
        });
      }

      case 'history': {
        const { history } = this.#ctx;
        let entry: HistoryEntry | undefined;
        if (expr.prev) {
          const back = expr.index ?? 1;
          const idx = history.length - 1 - back;
          entry = idx >= 0 ? history[idx] : undefined;
        } else if (expr.index === undefined) {
          entry = history[history.length - 1];
        } else {
          entry = history[expr.index - 1];
        }
        if (entry === undefined) {
          fail('no_history', {
            reference: expr.prev ? `$$${expr.index ?? ''}` : `$${expr.index ?? ''}`,
          });
        }
        if (entry.truncated) {
          fail('history_truncated', { index: entry.index });
        }
        if (entry.unwritten) {
          return { type: entry.type, unwritten: true };
        }
        if (entry.cells !== undefined) {
          const block = createEphemeralBlock(entry.cells);
          return {
            type: entry.type,
            lvalue: {
              block,
              offset: 0n,
              type: entry.type,
              isConst: true,
              kind: 'history',
            },
          };
        }
        return { type: entry.type, value: entry.value };
      }

      case 'slice': {
        const operand = this.eval(expr.operand);
        if (operand.lvalue === undefined) fail('not_lvalue', {});
        const countEval = this.evalRValue(expr.count);
        if (!isInteger(countEval.type)) {
          fail('type_error', { type: cutText(formatType(countEval.type), this.#ctx.limits.text) });
        }
        const count = this.#asBigInt(countEval);
        if (count < 0n) fail('invalid_count', { count: count.toString(10) });
        if (!isComplete(operand.type) || isVoid(operand.type)) {
          fail('type_error', { type: cutText(formatType(operand.type), this.#ctx.limits.text) });
        }
        return {
          type: arrayType(unqualify(operand.type), count),
          isSlice: {
            block: operand.lvalue.block,
            offset: operand.lvalue.offset,
            elementType: unqualify(operand.type),
            count,
          },
        };
      }

      case 'address': {
        const operand = this.eval(expr.operand);
        if (operand.type.kind === 'function' && operand.value !== undefined) {
          return { type: pointerType(operand.type), value: operand.value };
        }
        if (operand.lvalue === undefined || operand.lvalue.kind === 'history') {
          fail('not_lvalue', {});
        }
        return {
          type: pointerType(operand.type),
          value: makePointerToBlock(operand.lvalue.block, operand.lvalue.offset),
        };
      }

      case 'deref': {
        const operand = this.evalRValue(expr.operand);
        if (!isPointer(operand.type)) {
          fail('not_pointer', { type: cutText(formatType(operand.type), this.#ctx.limits.text) });
        }
        const ptr = operand.value as PointerValue;
        const target = operand.type.target;
        if (isVoid(target)) fail('type_error', {});
        if (isFunction(target)) {
          return { type: target, value: ptr };
        }
        const interp = this.#requireInterpreter();
        const err = interp.memory.validateDebugAccess(ptr, 0n, false);
        if (err !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(err, this.#ctx.limits.text));
        }
        const block = ptr.block as Block;
        return {
          type: target,
          lvalue: {
            block,
            offset: ptr.offset,
            type: target,
            isConst: isConstType(target) || block.readOnly,
            kind: block.kind,
            ...(block.name !== undefined && { name: block.name }),
          },
        };
      }

      case 'subscript': {
        const left = this.evalRValue(expr.left);
        const right = this.evalRValue(expr.right);
        let ptrRes: EvalResult;
        let idxRes: EvalResult;
        if (isPointer(left.type) && isInteger(right.type)) {
          ptrRes = left;
          idxRes = right;
        } else if (isInteger(left.type) && isPointer(right.type)) {
          ptrRes = right;
          idxRes = left;
        } else {
          fail('type_error', {});
        }
        const elemType = (ptrRes.type as { kind: 'pointer'; target: Type }).target;
        if (!isComplete(elemType) || isVoid(elemType)) fail('type_error', {});
        const ptr = ptrRes.value as PointerValue;
        const idx = this.#asBigInt(idxRes);
        const elemSize = sizeOfBig(elemType);
        const targetPtr = this.#pointerAddDebug(ptr, idx * elemSize);
        const interp = this.#requireInterpreter();
        const err = interp.memory.validateDebugAccess(targetPtr, 0n, false);
        if (err !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(err, this.#ctx.limits.text));
        }
        const block = targetPtr.block as Block;
        return {
          type: elemType,
          lvalue: {
            block,
            offset: targetPtr.offset,
            type: elemType,
            isConst: isConstType(elemType) || block.readOnly,
            kind: block.kind,
            ...(block.name !== undefined && { name: block.name }),
          },
        };
      }

      case 'member': {
        let baseBlock: Block;
        let baseOffset: bigint;
        let baseType: Type;
        let baseConst: boolean;
        let baseKind: DebugLValue['kind'];
        let baseName: string | undefined;

        if (expr.arrow) {
          const ptrEval = this.evalRValue(expr.object);
          if (!isPointer(ptrEval.type) || !isRecord(ptrEval.type.target)) {
            fail('type_error', {});
          }
          const ptr = ptrEval.value as PointerValue;
          const interp = this.#requireInterpreter();
          const err = interp.memory.validateDebugAccess(ptr, 0n, false);
          if (err !== undefined) {
            throw new DebugEvalException(debugMemoryErrorToDebugError(err, this.#ctx.limits.text));
          }
          baseBlock = ptr.block as Block;
          baseOffset = ptr.offset;
          baseType = ptrEval.type.target;
          baseConst = isConstType(baseType) || baseBlock.readOnly;
          baseKind = baseBlock.kind;
          baseName = baseBlock.name;
        } else {
          const obj = this.eval(expr.object);
          if (!isRecord(obj.type)) fail('type_error', {});
          if (obj.lvalue !== undefined) {
            baseBlock = obj.lvalue.block;
            baseOffset = obj.lvalue.offset;
            baseType = obj.type;
            baseConst = obj.lvalue.isConst;
            baseKind = obj.lvalue.kind;
            baseName = obj.lvalue.name;
          } else if (
            typeof obj.value === 'object' &&
            obj.value !== null &&
            obj.value.kind === 'aggregate'
          ) {
            baseBlock = createEphemeralBlock(obj.value.cells);
            baseOffset = 0n;
            baseType = obj.type;
            baseConst = true;
            baseKind = 'history';
          } else {
            fail('unwritten_value', {});
          }
        }

        if (!isRecord(baseType) || !baseType.def.complete) fail('type_error', {});
        const member = baseType.def.members.find((m) => m.name === expr.member);
        if (member === undefined) {
          fail('unknown_symbol', { name: cutText(expr.member, this.#ctx.limits.text) });
        }
        const memberType = baseType.const ? qualifyConst(member.type) : member.type;
        const memberOffset = baseOffset + member.offset;
        return {
          type: memberType,
          lvalue: {
            block: baseBlock,
            offset: memberOffset,
            type: memberType,
            isConst: baseConst || isConstType(memberType),
            kind: baseKind,
            ...(baseName !== undefined && { name: baseName }),
          },
        };
      }

      case 'sizeof': {
        let targetType: Type;
        if (expr.operand.kind === 'type_name') {
          targetType = this.resolveTypeName(expr.operand);
        } else {
          targetType = this.#typeofUnevaluated(expr.operand);
        }
        if (isVoid(targetType) || !isComplete(targetType)) {
          fail('type_error', { type: cutText(formatType(targetType), this.#ctx.limits.text) });
        }
        return { type: SIZE_T_TYPE, value: sizeOfBig(targetType) };
      }

      case 'alignof': {
        const targetType = this.resolveTypeName(expr.type);
        if (isVoid(targetType) || !isComplete(targetType)) {
          fail('type_error', { type: cutText(formatType(targetType), this.#ctx.limits.text) });
        }
        return { type: SIZE_T_TYPE, value: BigInt(alignOf(targetType)) };
      }

      case 'offsetof': {
        const targetType = this.resolveTypeName(expr.type);
        return { type: SIZE_T_TYPE, value: this.#computeOffsetof(targetType, expr.designator) };
      }

      case 'assert_fail':
        return fail('call_unsupported', {});

      case 'cast': {
        const targetType = this.resolveTypeName(expr.type);
        if (isVoid(targetType)) {
          this.evalRValue(expr.operand);
          return { type: targetType, value: undefined };
        }
        const operand = this.evalRValue(expr.operand);
        const nullConst = Boolean(operand.isNullConstant);
        const status = canCast(operand.type, targetType, nullConst);
        if (status === 'integer_to_pointer') {
          fail('type_error', {
            from: cutText(formatType(operand.type), this.#ctx.limits.text),
            to: cutText(formatType(targetType), this.#ctx.limits.text),
          });
        }
        if (status !== 'ok') {
          fail('type_error', {
            from: cutText(formatType(operand.type), this.#ctx.limits.text),
            to: cutText(formatType(targetType), this.#ctx.limits.text),
          });
        }
        const converted = this.#convertRuntime(operand.value, operand.type, targetType, nullConst);
        const isNullPtrConst =
          nullConst &&
          isInteger(operand.type) &&
          targetType.kind === 'pointer' &&
          isVoidPointer(targetType) &&
          !targetType.const &&
          !targetType.target.const;
        return {
          type: unqualify(targetType),
          value: converted,
          ...(isNullPtrConst && { isNullConstant: true }),
        };
      }

      case 'unary': {
        const operand = this.evalRValue(expr.operand);
        if (expr.operator === '!') {
          if (!isScalar(operand.type)) fail('type_error', {});
          return { type: INT_TYPE, value: this.#isTruthy(operand) ? 0n : 1n };
        }
        if (expr.operator === '~') {
          if (!isInteger(operand.type)) fail('type_error', {});
          const promoted = integerPromote(operand.type);
          const base = integerBase(promoted as Parameters<typeof integerBase>[0]);
          const bits = bitsOf(base);
          const val = ~this.#asBigInt(operand);
          return {
            type: promoted,
            value: isSigned(base) ? BigInt.asIntN(bits, val) : BigInt.asUintN(bits, val),
          };
        }
        if (!isArithmetic(operand.type)) fail('type_error', {});
        const promoted = isFloating(operand.type)
          ? unqualify(operand.type)
          : integerPromote(operand.type);
        const val = this.#convertRuntime(operand.value, operand.type, promoted, false);
        if (expr.operator === '+') return { type: promoted, value: val };
        if (isFloating(promoted)) {
          const neg = -(val as number);
          return { type: promoted, value: promoted.base === 'float' ? Math.fround(neg) : neg };
        }
        return { type: promoted, value: this.#checkedInteger(-(val as bigint), promoted) };
      }

      case 'binary':
        return this.#evalBinary(expr.operator, expr.left, expr.right);

      case 'conditional': {
        const test = this.evalRValue(expr.test);
        if (!isScalar(test.type)) fail('type_error', {});
        const taken = this.#isTruthy(test);
        const consType = this.#typeofUnevaluated(expr.consequent);
        const altType = this.#typeofUnevaluated(expr.alternative);
        const consDec = decay(consType);
        const altDec = decay(altType);
        const consNull = this.#isNullConstantUnevaluated(expr.consequent);
        const altNull = this.#isNullConstantUnevaluated(expr.alternative);
        let resultType: Type;
        if (isArithmetic(consDec) && isArithmetic(altDec)) {
          resultType = usualArithmetic(consDec, altDec);
        } else if (isVoid(consDec) && isVoid(altDec)) {
          resultType = consDec;
        } else if (
          isRecord(consDec) &&
          isRecord(altDec) &&
          compatibleTypes(consDec, altDec, false, undefined, undefined, true)
        ) {
          resultType = unqualify(consDec);
        } else {
          const commonPtr = commonPointerType(
            consDec,
            consNull,
            altDec,
            altNull,
            undefined,
            undefined,
            true,
          );
          if (commonPtr === undefined) fail('type_error', {});
          resultType = commonPtr;
        }
        const chosen = this.evalRValue(taken ? expr.consequent : expr.alternative);
        if (isVoid(resultType)) return { type: resultType, value: undefined };
        const converted = this.#convertRuntime(
          chosen.value,
          chosen.type,
          resultType,
          taken ? consNull : altNull,
        );
        return { type: resultType, value: converted };
      }

      case 'call':
        return fail('call_unsupported', {});

      case 'assign':
      case 'increment':
        return fail('assignment_unsupported', {});
    }
  }

  #evalBinary(operator: BinaryOperator, leftExpr: Expression, rightExpr: Expression): EvalResult {
    if (operator === ',') {
      this.evalRValue(leftExpr);
      return this.evalRValue(rightExpr);
    }
    if (operator === '&&' || operator === '||') {
      const left = this.evalRValue(leftExpr);
      if (!isScalar(left.type)) fail('type_error', {});
      const truth = this.#isTruthy(left);
      if (operator === '&&' && !truth) return { type: INT_TYPE, value: 0n };
      if (operator === '||' && truth) return { type: INT_TYPE, value: 1n };
      const right = this.evalRValue(rightExpr);
      if (!isScalar(right.type)) fail('type_error', {});
      return { type: INT_TYPE, value: this.#isTruthy(right) ? 1n : 0n };
    }

    const left = this.evalRValue(leftExpr);
    const right = this.evalRValue(rightExpr);
    const leftNull = Boolean(left.isNullConstant);
    const rightNull = Boolean(right.isNullConstant);

    // Pointer arithmetic & comparisons.
    if (isPointer(left.type) || isPointer(right.type)) {
      if (operator === '+' && isPointer(left.type) && isInteger(right.type)) {
        if (!isComplete(left.type.target) || isVoid(left.type.target)) fail('type_error', {});
        const delta = this.#asBigInt(right) * sizeOfBig(left.type.target);
        return { type: left.type, value: this.#pointerAddDebug(left.value as PointerValue, delta) };
      }
      if (operator === '+' && isInteger(left.type) && isPointer(right.type)) {
        if (!isComplete(right.type.target) || isVoid(right.type.target)) fail('type_error', {});
        const delta = this.#asBigInt(left) * sizeOfBig(right.type.target);
        return {
          type: right.type,
          value: this.#pointerAddDebug(right.value as PointerValue, delta),
        };
      }
      if (operator === '-' && isPointer(left.type) && isInteger(right.type)) {
        if (!isComplete(left.type.target) || isVoid(left.type.target)) fail('type_error', {});
        const delta = -this.#asBigInt(right) * sizeOfBig(left.type.target);
        return { type: left.type, value: this.#pointerAddDebug(left.value as PointerValue, delta) };
      }
      if (operator === '-' && isPointer(left.type) && isPointer(right.type)) {
        if (!canSubtractPointers(left.type, right.type, undefined, undefined, true)) {
          fail('type_error', {});
        }
        const lp = left.value as PointerValue;
        const rp = right.value as PointerValue;
        const interp = this.#requireInterpreter();
        const errL = interp.memory.validateDebugAccess(lp, 0n, false);
        if (errL !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(errL, this.#ctx.limits.text));
        }
        const errR = interp.memory.validateDebugAccess(rp, 0n, false);
        if (errR !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(errR, this.#ctx.limits.text));
        }
        const diff = (lp.address - rp.address) / sizeOfBig(left.type.target);
        return { type: PTRDIFF_T_TYPE, value: this.#checkedInteger(diff, PTRDIFF_T_TYPE) };
      }
      if (operator === '==' || operator === '!=') {
        if (
          !canCompareEqualityPointers(
            left.type,
            leftNull,
            right.type,
            rightNull,
            undefined,
            undefined,
            true,
          )
        ) {
          fail('type_error', {});
        }
        const lp = isPointer(left.type) ? (left.value as PointerValue) : NULL_POINTER;
        const rp = isPointer(right.type) ? (right.value as PointerValue) : NULL_POINTER;
        const eq = lp.address === rp.address;
        return { type: INT_TYPE, value: operator === '==' ? (eq ? 1n : 0n) : eq ? 0n : 1n };
      }
      if (comparisonOp(operator)) {
        if (!canCompareRelationalPointers(left.type, right.type, undefined, undefined, true)) {
          fail('type_error', {});
        }
        const lp = left.value as PointerValue;
        const rp = right.value as PointerValue;
        const interp = this.#requireInterpreter();
        const errL = interp.memory.validateDebugAccess(lp, 0n, false);
        if (errL !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(errL, this.#ctx.limits.text));
        }
        const errR = interp.memory.validateDebugAccess(rp, 0n, false);
        if (errR !== undefined) {
          throw new DebugEvalException(debugMemoryErrorToDebugError(errR, this.#ctx.limits.text));
        }
        let cond = false;
        switch (operator) {
          case '<':
            cond = lp.address < rp.address;
            break;
          case '<=':
            cond = lp.address <= rp.address;
            break;
          case '>':
            cond = lp.address > rp.address;
            break;
          case '>=':
            cond = lp.address >= rp.address;
            break;
        }
        return { type: INT_TYPE, value: cond ? 1n : 0n };
      }
      fail('type_error', {});
    }

    if (!isArithmetic(left.type) || !isArithmetic(right.type)) fail('type_error', {});

    if (operator === '<<' || operator === '>>') {
      if (!isInteger(left.type) || !isInteger(right.type)) fail('type_error', {});
      const lType = integerPromote(left.type);
      const rType = integerPromote(right.type);
      const l = this.#convertRuntime(left.value, left.type, lType, false) as bigint;
      const r = this.#convertRuntime(right.value, right.type, rType, false) as bigint;
      const base = integerBase(lType as Parameters<typeof integerBase>[0]);
      const bits = bitsOf(base);
      const signed = isSigned(base);
      if (r < 0n || r >= BigInt(bits)) {
        fail('shift_invalid', { type: cutText(formatType(lType), this.#ctx.limits.text) });
      }
      if (operator === '<<') {
        if (signed) {
          if (l < 0n || l << r > maxOf(base)) {
            fail('shift_invalid', { type: cutText(formatType(lType), this.#ctx.limits.text) });
          }
          return { type: lType, value: l << r };
        }
        return { type: lType, value: BigInt.asUintN(bits, l << r) };
      }
      return { type: lType, value: l >> r };
    }

    const common = usualArithmetic(left.type, right.type);
    const lVal = this.#convertRuntime(left.value, left.type, common, false) as ScalarValue;
    const rVal = this.#convertRuntime(right.value, right.type, common, false) as ScalarValue;

    if (comparisonOp(operator)) {
      let cond = false;
      switch (operator) {
        case '==':
          cond = lVal === rVal;
          break;
        case '!=':
          cond = lVal !== rVal;
          break;
        case '<':
          cond = lVal < rVal;
          break;
        case '<=':
          cond = lVal <= rVal;
          break;
        case '>':
          cond = lVal > rVal;
          break;
        case '>=':
          cond = lVal >= rVal;
          break;
      }
      return { type: INT_TYPE, value: cond ? 1n : 0n };
    }

    if (isFloating(common)) {
      const l = lVal as number;
      const r = rVal as number;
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
          fail('type_error', {});
      }
      return { type: common, value: common.base === 'float' ? Math.fround(res) : res };
    }

    const l = lVal as bigint;
    const r = rVal as bigint;
    const base = integerBase(common as Parameters<typeof integerBase>[0]);
    const bits = bitsOf(base);
    const signed = isSigned(base);
    switch (operator) {
      case '+':
        return { type: common, value: this.#checkedInteger(l + r, common) };
      case '-':
        return { type: common, value: this.#checkedInteger(l - r, common) };
      case '*':
        return { type: common, value: this.#checkedInteger(l * r, common) };
      case '/':
      case '%': {
        if (r === 0n) fail('division_by_zero', {});
        const quotient = this.#checkedInteger(l / r, common);
        return {
          type: common,
          value: operator === '/' ? quotient : this.#checkedInteger(l % r, common),
        };
      }
      case '&':
        return {
          type: common,
          value: signed ? BigInt.asIntN(bits, l & r) : BigInt.asUintN(bits, l & r),
        };
      case '|':
        return {
          type: common,
          value: signed ? BigInt.asIntN(bits, l | r) : BigInt.asUintN(bits, l | r),
        };
      case '^':
        return {
          type: common,
          value: signed ? BigInt.asIntN(bits, l ^ r) : BigInt.asUintN(bits, l ^ r),
        };
      default:
        fail('type_error', {});
    }
  }

  #pointerAddDebug(ptr: PointerValue, byteDelta: bigint): PointerValue {
    if (ptr.invalid) fail('memory_invalid_pointer', {});
    if (ptr.block === null) {
      if (byteDelta === 0n) return NULL_POINTER;
      fail('memory_null_dereference', {});
    }
    if (!ptr.block.alive) {
      if (ptr.block.kind === 'heap') fail('memory_use_after_free', {});
      fail(
        'memory_dangling_pointer',
        ptr.block.name !== undefined
          ? { name: cutText(ptr.block.name, this.#ctx.limits.text) }
          : {},
      );
    }
    const nextOffset = ptr.offset + byteDelta;
    if (nextOffset < 0n || nextOffset > BigInt(ptr.block.size)) {
      fail('memory_out_of_bounds', {
        size: ptr.block.size,
        offset: Number(nextOffset),
        ...(ptr.block.name !== undefined && {
          name: cutText(ptr.block.name, this.#ctx.limits.text),
        }),
      });
    }
    return {
      kind: 'pointer',
      block: ptr.block,
      offset: nextOffset,
      address: ptr.block.address + nextOffset,
    };
  }

  typeofExpr(expr: Expression): Type {
    return this.#typeofUnevaluated(expr);
  }

  #typeofUnevaluated(expr: Expression): Type {
    this.#enter();
    try {
      switch (expr.kind) {
        case 'constant':
          return expr.type;
        case 'string':
          return arrayType(scalarType('char', { const: true }), BigInt(expr.bytes.length + 1));
        case 'name': {
          const sym = lookupOrdinary(
            this.#ctx.program,
            expr.name,
            this.#tuFile,
            this.#file,
            this.#pos,
            this.#frame,
          );
          if (sym === undefined)
            fail('unknown_symbol', { name: cutText(expr.name, this.#ctx.limits.text) });
          if (sym.kind === 'enum_constant') return INT_TYPE;
          if (sym.kind === 'variable') return sym.type;
          if (sym.kind === 'function') return canonicalFunctionSymbol(this.#ctx.program, sym).type;
          return fail('type_error', {});
        }
        case 'scoped': {
          if (isFileScopeRef(this.#ctx.program, expr.scope, expr.quoted)) {
            const sym = resolveFileScopeSymbol(
              this.#ctx.program,
              expr.scope,
              expr.name,
              this.#ctx.limits.text,
            );
            if (sym.kind === 'enum_constant') return INT_TYPE;
            if (sym.kind === 'variable') return sym.type;
            if (sym.kind === 'function') {
              return canonicalFunctionSymbol(this.#ctx.program, sym).type;
            }
            return fail('type_error', {});
          }
          const fn = resolveScopedFunction(
            this.#ctx.program,
            expr.scope,
            this.#tuFile,
            this.#ctx.limits.text,
          );
          for (let i = this.#ctx.program.scopes.length - 1; i >= 0; i--) {
            const scope = this.#ctx.program.scopes[i] as LexicalScope;
            if (!scopeBelongsToFunction(this.#ctx.program, scope, fn)) continue;
            for (const entry of scope.ordinary) {
              if (entry.name !== expr.name) continue;
              if (entry.symbol.kind === 'enum_constant') return INT_TYPE;
              if (entry.symbol.kind === 'variable') {
                return completeStaticVariable(this.#ctx.program, entry.symbol).type;
              }
            }
          }
          return fail('unknown_symbol', {
            name: cutText(`${expr.scope}::${expr.name}`, this.#ctx.limits.text),
          });
        }
        case 'history': {
          const entry = expr.prev
            ? this.#ctx.history[this.#ctx.history.length - 1 - (expr.index ?? 1)]
            : expr.index === undefined
              ? this.#ctx.history[this.#ctx.history.length - 1]
              : this.#ctx.history[expr.index - 1];
          if (entry === undefined) fail('no_history', {});
          if (entry.truncated) fail('history_truncated', { index: entry.index });
          return entry.type;
        }
        case 'slice': {
          const opType = this.#typeofUnevaluated(expr.operand);
          const count = this.#asBigInt(this.evalRValue(expr.count));
          return arrayType(unqualify(opType), count);
        }
        case 'address':
          return pointerType(this.#typeofUnevaluated(expr.operand));
        case 'deref': {
          const t = decay(this.#typeofUnevaluated(expr.operand));
          if (!isPointer(t))
            fail('not_pointer', { type: cutText(formatType(t), this.#ctx.limits.text) });
          return t.target;
        }
        case 'subscript': {
          const l = decay(this.#typeofUnevaluated(expr.left));
          const r = decay(this.#typeofUnevaluated(expr.right));
          if (isPointer(l) && isInteger(r)) return l.target;
          if (isInteger(l) && isPointer(r)) return r.target;
          return fail('type_error', {});
        }
        case 'member': {
          const raw = this.#typeofUnevaluated(expr.object);
          const objType = expr.arrow
            ? isPointer(decay(raw))
              ? (decay(raw) as { target: Type }).target
              : fail('type_error', {})
            : raw;
          if (!isRecord(objType)) fail('type_error', {});
          const member = objType.def.members.find((m) => m.name === expr.member);
          if (member === undefined)
            fail('unknown_symbol', { name: cutText(expr.member, this.#ctx.limits.text) });
          return objType.const ? qualifyConst(member.type) : member.type;
        }
        case 'sizeof':
        case 'alignof':
        case 'offsetof':
          return SIZE_T_TYPE;
        case 'assert_fail':
          return VOID_TYPE;
        case 'cast':
          return unqualify(this.resolveTypeName(expr.type));
        case 'unary': {
          if (expr.operator === '!') return INT_TYPE;
          const t = this.#typeofUnevaluated(expr.operand);
          return isFloating(t) ? unqualify(t) : integerPromote(t);
        }
        case 'binary': {
          if (expr.operator === ',') return decay(this.#typeofUnevaluated(expr.right));
          if (expr.operator === '&&' || expr.operator === '||' || comparisonOp(expr.operator)) {
            return INT_TYPE;
          }
          const l = decay(this.#typeofUnevaluated(expr.left));
          const r = decay(this.#typeofUnevaluated(expr.right));
          if (isPointer(l) && isPointer(r) && expr.operator === '-') return PTRDIFF_T_TYPE;
          if (isPointer(l)) return l;
          if (isPointer(r)) return r;
          if (expr.operator === '<<' || expr.operator === '>>') return integerPromote(l);
          return usualArithmetic(l, r);
        }
        case 'conditional': {
          const c = decay(this.#typeofUnevaluated(expr.consequent));
          const a = decay(this.#typeofUnevaluated(expr.alternative));
          if (isArithmetic(c) && isArithmetic(a)) return usualArithmetic(c, a);
          if (isVoid(c) && isVoid(a)) return c;
          if (
            isRecord(c) &&
            isRecord(a) &&
            compatibleTypes(c, a, false, undefined, undefined, true)
          ) {
            return unqualify(c);
          }
          const ptr = commonPointerType(
            c,
            this.#isNullConstantUnevaluated(expr.consequent),
            a,
            this.#isNullConstantUnevaluated(expr.alternative),
            undefined,
            undefined,
            true,
          );
          if (ptr === undefined) fail('type_error', {});
          return ptr;
        }
        case 'call':
          return fail('call_unsupported', {});
        case 'assign':
        case 'increment':
          return fail('assignment_unsupported', {});
      }
    } finally {
      this.#leave();
    }
  }

  #computeOffsetof(base: Type, designator: readonly MemberDesignatorPart[]): bigint {
    let cur = base;
    let offset = 0n;
    for (const part of designator) {
      if (part.kind === 'field') {
        if (!isRecord(cur) || !cur.def.complete) fail('type_error', {});
        const member = cur.def.members.find((m) => m.name === part.name);
        if (member === undefined)
          fail('unknown_symbol', { name: cutText(part.name, this.#ctx.limits.text) });
        offset += member.offset;
        cur = member.type;
      } else {
        if (cur.kind !== 'array') fail('type_error', {});
        const idx = this.#asBigInt(this.evalRValue(part.index));
        offset += idx * sizeOfBig(cur.element);
        cur = cur.element;
      }
    }
    return offset;
  }
}

function dummyRange(): Range {
  return { file: '<debugger>', start: { line: 1, column: 1 }, end: { line: 1, column: 1 } };
}

export function evaluateExpression(text: string, ctx: DebugEvalContext): EvalOutcome<EvalResult> {
  const tuFile = getTuFile(ctx);
  const frame = getSelectedFrame(ctx);
  const { file, pos } = getStopPosition(ctx);
  try {
    const ast = parseDebugExpression(text, ctx, tuFile, file, pos, frame);
    const evaluator = new Evaluator(ctx, tuFile, file, pos, frame);
    return { ok: true, value: evaluator.eval(ast) };
  } catch (err) {
    if (err instanceof DebugEvalException) return { ok: false, error: err.debugError };
    if (err instanceof DiagnosticError)
      return { ok: false, error: fromDiagnosticError(err, ctx.limits.text) };
    throw err;
  }
}

export function evaluateLValue(text: string, ctx: DebugEvalContext): EvalOutcome<DebugLValue> {
  const res = evaluateExpression(text, ctx);
  if (!res.ok) return res;
  if (res.value.lvalue === undefined || res.value.lvalue.kind === 'history') {
    return { ok: false, error: { code: 'not_lvalue', args: {} } };
  }
  return { ok: true, value: res.value.lvalue };
}

export function assignLValue(
  targetText: string,
  valueText: string,
  ctx: DebugEvalContext,
): EvalOutcome<{ readonly lvalue: DebugLValue; readonly value: RuntimeValue }> {
  const tuFile = getTuFile(ctx);
  const frame = getSelectedFrame(ctx);
  const { file, pos } = getStopPosition(ctx);
  try {
    if (ctx.interpreter === undefined) fail('not_running', {});
    const targetAst = parseDebugExpression(targetText, ctx, tuFile, file, pos, frame);
    const valueAst = parseDebugExpression(valueText, ctx, tuFile, file, pos, frame);
    const evaluator = new Evaluator(ctx, tuFile, file, pos, frame);
    const target = evaluator.eval(targetAst);
    if (target.lvalue === undefined || target.lvalue.kind === 'history') {
      fail('not_lvalue', {});
    }
    const lv = target.lvalue;
    if (lv.type.kind === 'array') fail('not_lvalue', {});
    if (lv.kind === 'string' || lv.block.kind === 'string') fail('string_literal_write', {});
    if (lv.isConst || lv.block.readOnly || containsConst(lv.type)) {
      fail('const_write', lv.name !== undefined ? { name: cutText(lv.name, ctx.limits.text) } : {});
    }
    const size = sizeOfBig(lv.type);
    const err = ctx.interpreter.memory.validateDebugAccess(
      makePointerToBlock(lv.block, lv.offset),
      size,
      true,
      lv.isConst,
    );
    if (err !== undefined) {
      throw new DebugEvalException(debugMemoryErrorToDebugError(err, ctx.limits.text));
    }

    const rhs = evaluator.evalRValue(valueAst);
    const rhsNull = Boolean(rhs.isNullConstant);

    if (isRecord(lv.type)) {
      if (
        !isRecord(rhs.type) ||
        !compatibleTypes(lv.type, rhs.type, false, undefined, undefined, true)
      ) {
        fail('type_error', {
          from: cutText(formatType(rhs.type), ctx.limits.text),
          to: cutText(formatType(lv.type), ctx.limits.text),
        });
      }
      if (typeof rhs.value !== 'object' || rhs.value === null || rhs.value.kind !== 'aggregate') {
        fail('type_error', {});
      }
      ctx.interpreter.memory.writeAggregateDebug(lv.block, lv.offset, rhs.value.cells);
      return { ok: true, value: { lvalue: lv, value: rhs.value } };
    }

    if (isPointer(lv.type)) {
      if (!canAssignPointer(lv.type, rhs.type, rhsNull, undefined, undefined, true)) {
        fail('type_error', {
          from: cutText(formatType(rhs.type), ctx.limits.text),
          to: cutText(formatType(lv.type), ctx.limits.text),
        });
      }
      const written = rhsNull ? NULL_POINTER : rhs.value;
      ctx.interpreter.memory.writeScalarDebug(lv.block, lv.offset, lv.type, written);
      return { ok: true, value: { lvalue: lv, value: written } };
    }

    if (!isArithmetic(lv.type) || !isArithmetic(rhs.type)) {
      fail('type_error', {
        from: cutText(formatType(rhs.type), ctx.limits.text),
        to: cutText(formatType(lv.type), ctx.limits.text),
      });
    }
    const scalar = rhs.value;
    if (scalar === undefined || isUnwrittenValue(scalar) || isPointerValue(scalar)) {
      fail('unwritten_value', {});
    }
    const rawScalar = isProvenanceByteValue(scalar) ? scalar.value : (scalar as ScalarValue);
    let converted: ScalarValue | undefined;
    try {
      converted = convertValue(rawScalar, rhs.type, lv.type, dummyRange());
    } catch (e) {
      if (e instanceof DiagnosticError) {
        throw new DebugEvalException(fromDiagnosticError(e, ctx.limits.text));
      }
      throw e;
    }
    ctx.interpreter.memory.writeScalarDebug(lv.block, lv.offset, lv.type, converted);
    return { ok: true, value: { lvalue: lv, value: converted } };
  } catch (err) {
    if (err instanceof DebugEvalException) return { ok: false, error: err.debugError };
    if (err instanceof DiagnosticError)
      return { ok: false, error: fromDiagnosticError(err, ctx.limits.text) };
    throw err;
  }
}

export interface PtypeResult {
  readonly typeText: string;
  readonly body?: PtypeBody;
  readonly truncated?: boolean;
}

/** Resolves `ptype EXPR`, expanding only the outer level under `printedElements` and `text` caps. */
export function resolvePtype(text: string, ctx: DebugEvalContext): EvalOutcome<PtypeResult> {
  const tuFile = getTuFile(ctx);
  const frame = getSelectedFrame(ctx);
  const { file, pos } = getStopPosition(ctx);
  const { text: textLimit, printedElements } = ctx.limits;

  // Try parsing as a TypeName first so typedef names, `struct Foo`, and abstract types work.
  try {
    const typeName = parseDebugTypeName(text, ctx, tuFile, file, pos, frame);
    const evaluator = new Evaluator(ctx, tuFile, file, pos, frame);
    const resolved = evaluator.resolveTypeName(typeName);
    return { ok: true, value: formatPtype(resolved, textLimit, printedElements) };
  } catch (err) {
    if (err instanceof DebugEvalException && err.debugError.code !== 'unknown_symbol') {
      return { ok: false, error: err.debugError };
    }
    if (
      err instanceof DiagnosticError &&
      (err.diagnostic.code === 'limit.nesting' || err.diagnostic.code === 'limit.steps')
    ) {
      return { ok: false, error: fromDiagnosticError(err, textLimit) };
    }
    // Fall through to expression parsing (variables, expressions, functions).
  }

  try {
    const expr = parseDebugExpression(text, ctx, tuFile, file, pos, frame);
    if (expr.kind === 'name') {
      const sym = lookupOrdinary(ctx.program, expr.name, tuFile, file, pos, frame);
      if (sym?.kind === 'function') {
        return { ok: true, value: formatFunctionPtype(sym, textLimit, printedElements) };
      }
      if (sym?.kind === 'typedef') {
        return { ok: true, value: formatPtype(sym.type, textLimit, printedElements) };
      }
    }
    if (expr.kind === 'scoped' && isFileScopeRef(ctx.program, expr.scope, expr.quoted)) {
      const sym = resolveFileScopeSymbol(ctx.program, expr.scope, expr.name, textLimit);
      if (sym.kind === 'function') {
        return { ok: true, value: formatFunctionPtype(sym, textLimit, printedElements) };
      }
      if (sym.kind === 'typedef') {
        return { ok: true, value: formatPtype(sym.type, textLimit, printedElements) };
      }
      if (sym.kind === 'enum_constant') {
        return { ok: true, value: formatPtype(INT_TYPE, textLimit, printedElements) };
      }
      return { ok: true, value: formatPtype(sym.type, textLimit, printedElements) };
    }
    const evaluator = new Evaluator(ctx, tuFile, file, pos, frame);
    const exprType = evaluator.typeofExpr(expr);
    return { ok: true, value: formatPtype(exprType, textLimit, printedElements) };
  } catch (err) {
    if (err instanceof DebugEvalException) return { ok: false, error: err.debugError };
    if (err instanceof DiagnosticError)
      return { ok: false, error: fromDiagnosticError(err, textLimit) };
    throw err;
  }
}

function formatFunctionTypePtype(
  fnType: FunctionType,
  textLimit: number,
  printedLimit: number,
): PtypeResult {
  const params: string[] = [];
  let truncated = false;
  for (const param of fnType.params) {
    if (params.length >= printedLimit) {
      truncated = true;
      break;
    }
    params.push(cutText(formatType(param), textLimit));
  }
  const returnType = cutText(formatType(fnType.returns), textLimit);
  const fullParams = fnType.variadic ? [...params, '...'] : params;
  const typeText = cutText(`${returnType} (${fullParams.join(', ')})`, textLimit);
  return {
    typeText,
    body: {
      kind: 'function',
      returnType,
      params,
      ...(fnType.variadic && { variadic: true }),
    },
    ...(truncated && { truncated: true }),
  };
}

function formatFunctionPtype(
  fn: FunctionSymbol,
  textLimit: number,
  printedLimit: number,
): PtypeResult {
  return formatFunctionTypePtype(fn.type, textLimit, printedLimit);
}

function formatTypeLeafName(type: Type): string | undefined {
  if (type.alias !== undefined) return type.alias;
  if (type.kind === 'scalar') return type.base;
  if (type.kind === 'opaque') return type.name;
  if (isRecord(type)) return `${type.kind} ${type.def.tag ?? '<anonymous>'}`;
  if (type.kind === 'enum') return `enum ${type.def.tag ?? '<anonymous>'}`;
  return undefined;
}

function formatTypeWithCappedFunction(
  type: Type,
  target: FunctionType,
  textLimit: number,
  printedLimit: number,
): string {
  let inner = '';
  let parens = false;
  let capped = false;
  let cur: Type = type;
  for (;;) {
    const leaf = formatTypeLeafName(cur);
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
      let paramText: string;
      if (!capped && cur === target && cur.params.length > printedLimit) {
        capped = true;
        const shown = cur.params
          .slice(0, printedLimit)
          .map((p) => cutText(formatType(p), textLimit));
        shown.push('...');
        paramText = shown.join(', ');
      } else {
        paramText =
          cur.params.length === 0
            ? 'void'
            : cur.params.map((p) => formatType(p)).join(', ') + (cur.variadic ? ', ...' : '');
      }
      const call = `(${paramText})`;
      inner = parens ? `(${inner})${call}` : `${inner}${call}`;
      parens = false;
      cur = cur.returns;
    } else {
      throw new Error(`unexpected type kind: ${cur.kind}`);
    }
  }
}

function formatPtype(type: Type, textLimit: number, printedLimit: number): PtypeResult {
  const unwrapped = unwrapOuterAlias(type);

  if (unwrapped.kind === 'function') {
    return formatFunctionTypePtype(unwrapped, textLimit, printedLimit);
  }

  // Strip outer pointer/array wrappers only if the innermost target has no typedef alias
  // (e.g. `ptype struct Node *` expands `struct Node { ... } *`, while `typedef Node *NodePtr`
  // stops at `Node *` because `target.alias` is preserved!).
  let inner: Type = unwrapped;
  let suffix = '';
  let parens = false;
  while (inner.alias === undefined && (inner.kind === 'pointer' || inner.kind === 'array')) {
    if (inner.kind === 'pointer') {
      const ptr = inner.const ? '* const' : '*';
      suffix = suffix === '' ? ptr : inner.const ? `${ptr} ${suffix}` : `*${suffix}`;
      parens = true;
      inner = inner.target;
    } else {
      const sub = inner.length === undefined ? '[]' : `[${inner.length}]`;
      suffix = parens ? `(${suffix})${sub}` : `${suffix}${sub}`;
      parens = false;
      inner = inner.element;
    }
  }

  if (
    inner.alias === undefined &&
    inner.kind === 'function' &&
    inner.params.length > printedLimit
  ) {
    return {
      typeText: cutText(
        formatTypeWithCappedFunction(unwrapped, inner, textLimit, printedLimit),
        textLimit,
      ),
      truncated: true,
    };
  }

  if (inner.alias === undefined && isRecord(inner)) {
    const members: PtypeMember[] = [];
    let truncated = false;
    for (const member of inner.def.members) {
      if (members.length >= printedLimit) {
        truncated = true;
        break;
      }
      members.push({
        name: cutText(member.name, textLimit),
        type: cutText(formatType(member.type), textLimit),
      });
    }
    const baseText = cutText(formatType(unwrapped), textLimit);
    return {
      typeText: baseText,
      body: {
        kind: inner.kind,
        ...(inner.def.tag !== undefined && { tag: cutText(inner.def.tag, textLimit) }),
        members,
        ...(suffix !== '' && { suffix }),
      },
      ...(truncated && { truncated: true }),
    };
  }

  if (inner.alias === undefined && isEnum(inner)) {
    const enumerators: PtypeEnumerator[] = [];
    let truncated = false;
    for (const en of inner.def.enumerators) {
      if (enumerators.length >= printedLimit) {
        truncated = true;
        break;
      }
      enumerators.push({
        name: cutText(en.name, textLimit),
        value: en.value.toString(10),
      });
    }
    const baseText = cutText(formatType(unwrapped), textLimit);
    return {
      typeText: baseText,
      body: {
        kind: 'enum',
        ...(inner.def.tag !== undefined && { tag: cutText(inner.def.tag, textLimit) }),
        enumerators,
        ...(suffix !== '' && { suffix }),
      },
      ...(truncated && { truncated: true }),
    };
  }

  return { typeText: cutText(formatType(unwrapped), textLimit) };
}

/** Returns the active lexical scopes strictly inside `fn` (excluding file scope) for `info locals`. */
export function activeLocalVariables(
  program: Program,
  frame: DebugFrameView,
  file?: string,
  pos?: Position,
): readonly VariableSymbol[] {
  const paramCount = frame.fn.type.params.length;
  const out: VariableSymbol[] = [];
  const seen = new Set<VariableSymbol>();

  // Walk active scope chain from innermost to function body scope (stopping before file scope).
  const chain = findActiveScopeChain(program, frame.fn.file, file, pos, frame);
  for (const scope of chain) {
    if (scope.parentId === undefined) break; // file scope
    const checkPos = pos !== undefined && (file === undefined || scope.range.file === file);
    for (const entry of scope.ordinary) {
      if (entry.symbol.kind !== 'variable') continue;
      const sym = entry.symbol;
      if (sym.linkage !== undefined) continue;
      if (checkPos && comparePos(pos, entry.declaredAfter) < 0) continue;
      if (sym.storage === 'local') {
        if (sym.slot < paramCount) continue; // parameters belong to `info args`
        if (!frame.blocks[sym.slot]?.alive) continue;
      }
      if (!seen.has(sym)) {
        seen.add(sym);
        out.push(sym);
      }
    }
  }
  return out;
}

/** Returns parameter variables for `info args`. */
export function frameParameterVariables(frame: DebugFrameView): readonly VariableSymbol[] {
  const paramCount = frame.fn.type.params.length;
  return frame.fn.locals.slice(0, paramCount);
}
