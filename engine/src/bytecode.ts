// Turns a checked function into instructions for the interpreter: a flat list, so the run's
// whole state is a few indexes and arrays, never the JavaScript call stack
// (design/engine.md#execution-model).
import type { BinaryOperator, Block, Declaration, Expression, Statement } from './ast';
import type {
  AggregateInitOp,
  FunctionSymbol,
  FunctionType,
  InitPlan,
  Program,
  VariableSymbol,
} from './checker';
import type { Range } from './diagnostic';
import { conflicts, isUnsequenced, needsRuntimeSequencing } from './sequencing';
import {
  alignOf,
  defaultPromote,
  INT_TYPE,
  integerPromote,
  isAggregate,
  isEnum,
  isFunctionPointer,
  isInteger,
  isPointer,
  isRecord,
  isVoid,
  type MemberInfo,
  type PointerType,
  type ScalarValue,
  SIZE_T_TYPE,
  sizeOf,
  sizeOfBig,
  type Type,
  unqualify,
  usualArithmetic,
} from './types';

export type ArithmeticOperator = Exclude<BinaryOperator, ',' | '&&' | '||'>;

export type InitOp =
  | { kind: 'value'; byteOffset: number; type: Type }
  | { kind: 'bytes'; byteOffset: number; bytes: Uint8Array; padSize: number }
  | { kind: 'zero'; byteOffset: number; size: number };

/**
 * One instruction. Those with a `range` charge one step there before their work: a constant,
 * a string literal, a variable read, an operator, an explicit cast, a statement's control
 * transfer, a call, a return, or creating a local's block.
 */
export type Instruction =
  | { op: 'constant'; value: ScalarValue; type: Type; range?: Range }
  | { op: 'null_ptr'; range?: Range }
  | { op: 'stdin_ptr'; range?: Range }
  | { op: 'addr_local'; slot: number; range?: Range }
  | { op: 'addr_static'; slot: number; range?: Range }
  | { op: 'addr_string'; slot: number; range?: Range }
  | { op: 'addr_func'; fn: FunctionSymbol; range?: Range }
  | { op: 'check_addr'; size: number; range: Range }
  | { op: 'step'; range: Range }
  /** Reads a variable. */
  | {
      op: 'load';
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      range: Range;
      checks?: Check[];
      memChecks?: Check[];
    }
  /** Reads through a pointer on the stack. */
  | { op: 'load_mem'; type: Type; range: Range; memChecks?: Check[] }
  /** `=`: stores the value and keeps it as the expression's. */
  | {
      op: 'store';
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      range: Range;
      checks?: Check[];
      memChecks?: Check[];
    }
  /** `=`: pops value then pointer, stores value through pointer and keeps value. */
  | { op: 'store_mem'; type: Type; range: Range; memChecks?: Check[] }
  | {
      op: 'compound';
      operator: ArithmeticOperator;
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      opType: Type;
      rightType: Type;
      range: Range;
      checks?: Check[];
      memChecks?: Check[];
    }
  | {
      op: 'compound_mem';
      operator: ArithmeticOperator;
      type: Type;
      opType: Type;
      rightType: Type;
      range: Range;
      memChecks?: Check[];
    }
  | {
      op: 'increment';
      delta: 1 | -1;
      prefix: boolean;
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      range: Range;
      checks?: Check[];
      memChecks?: Check[];
    }
  | {
      op: 'increment_mem';
      delta: 1 | -1;
      prefix: boolean;
      type: Type;
      range: Range;
      memChecks?: Check[];
    }
  | { op: 'unary'; operator: '+' | '-' | '!' | '~'; type: Type; range: Range }
  | { op: 'binary'; operator: ArithmeticOperator; type: Type; range: Range }
  | { op: 'ptr_add'; elemSize: bigint; subtract: boolean; range: Range }
  | { op: 'ptr_add_rev'; elemSize: bigint; range: Range }
  | { op: 'ptr_diff'; elemSize: bigint; range: Range }
  | { op: 'ptr_cmp'; operator: '==' | '!=' | '<' | '<=' | '>' | '>='; range: Range }
  | { op: 'member_ptr'; offset: bigint; arrow: boolean; range: Range }
  | { op: 'extract_member'; offset: number; type: Type; range: Range }
  /** Scalar or pointer conversion; `range` is set only for explicit casts (charging one step). */
  | { op: 'convert'; from: Type; to: Type; at: Range; range?: Range }
  /** `&&` or `||` after its left operand: when that decides, the result and a jump past the right. */
  | {
      op: 'logical';
      operator: '&&' | '||';
      target: number;
      range: Range;
      clears?: number[];
      memClears?: number[];
    }
  /** The right operand of `&&` or `||` as 0 or 1. */
  | { op: 'truth' }
  /** Jumps when the value is zero: a statement's test, or `?:`'s. */
  | { op: 'branch'; target: number; range: Range }
  /** A statement's jump (`break`, `continue`, a `for` without a test); free with no range. */
  | { op: 'jump'; target: number; range?: Range }
  | { op: 'switch'; cases: Map<bigint, number>; otherwise: number; range: Range }
  /** Drops an expression statement's value. */
  | { op: 'pop' }
  /** Releases ephemeral array-decay blocks created by non-lvalue member accesses. */
  | { op: 'clear_temps' }
  /** The comma operator: drops its left operand's value. */
  | { op: 'comma'; range: Range; memClears?: number[] }
  /** Creates a local's block: uninitialized, or initialized from value/string/aggregate ops. */
  | {
      op: 'declare';
      slot: number;
      type: Type;
      initKind: 'none' | 'value' | 'string' | 'aggregate';
      initBytes?: Uint8Array;
      initOps?: InitOp[];
      range: Range;
    }
  /** The end of the scope of the locals in slots `from` to `to`: their blocks die. */
  | { op: 'leave'; from: number; to: number }
  /** A call, with its arguments' types and ranges; `used` says whether its value is used. */
  | {
      op: 'call';
      fn: FunctionSymbol;
      argTypes: Type[];
      args: Range[];
      used: boolean;
      range: Range;
    }
  | {
      op: 'call_indirect';
      fnType: FunctionType;
      argTypes: Type[];
      args: Range[];
      used: boolean;
      range: Range;
    }
  | { op: 'return'; value: boolean; range: Range }
  /** The end of a non-`void` function other than `main`, reached without `return`. */
  | { op: 'missing_return'; range: Range }
  /** The end of the startup code: the run ends with the status `main` returned. */
  | { op: 'exit' }
  | { op: 'assert_fail'; expression: string; range: Range }
  /** The start of a full expression whose accesses are checked for sequencing. */
  | { op: 'sequence'; trackMem?: boolean };

/**
 * One check of an access against the others under an operator whose operands are unsequenced
 * (design/language.md#undefined-behavior).
 */
export interface Check {
  mark: number;
  child: number;
  reads: boolean;
  writes: boolean;
}

/** An operator on the way from a full expression down to the operand being compiled. */
interface Step {
  node: Expression;
  child: number;
}

/** A loop or `switch` that `break` and `continue` leave. */
interface Jumps {
  kind: 'loop' | 'switch';
  /** The first local slot declared inside it, which a jump out of it ends. */
  slots: number;
  breaks: Instruction[];
  continues: Instruction[];
  /** For a `switch`: its case labels and their targets. */
  cases?: Map<bigint, number>;
  otherwise?: number;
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

/** Unique numeric sequencing id for a local or static variable. */
function varId(symbol: VariableSymbol): number {
  return symbol.storage === 'local' ? symbol.slot : -(symbol.slot + 1);
}

/** The code that calls `main` and ends the run with its status (design/language.md). */
export function startup(main: FunctionSymbol, hasArgs: boolean): Instruction[] {
  const range = main.definition?.declarator.nameRange as Range;
  const code: Instruction[] = [];
  if (hasArgs) {
    code.push({ op: 'constant', value: 1n, type: INT_TYPE });
    code.push({ op: 'addr_static', slot: -1 });
  }
  code.push({
    op: 'call',
    fn: main,
    argTypes: [...main.type.params],
    args: [],
    used: true,
    range,
  });
  code.push({ op: 'exit' });
  return code;
}

export interface CompiledFunction {
  readonly code: Instruction[];
  readonly stops: ReadonlyMap<number, Range>;
  readonly lineStarts: readonly { readonly pc: number; readonly range: Range }[];
}

export function compileWithStops(program: Program, fn: FunctionSymbol): CompiledFunction {
  const compiler = new Compiler(program, fn);
  return { code: compiler.code, stops: compiler.stops, lineStarts: compiler.lineStarts };
}

export function compile(program: Program, fn: FunctionSymbol): Instruction[] {
  return compileWithStops(program, fn).code;
}

class Compiler {
  readonly code: Instruction[] = [];
  readonly stops = new Map<number, Range>();
  readonly lineStarts: { readonly pc: number; readonly range: Range }[] = [];
  readonly #program: Program;
  readonly #jumps: Jumps[] = [];
  /** Automatic local slots declared so far, in the order the checker gave them. */
  #slots: number;
  #conflicts = new Map<Expression, Set<number>>();
  #trackMem = false;
  readonly #path: Step[] = [];
  readonly #marks = new Map<Expression, Map<number, number>>();
  readonly #clears = new Map<Expression, Set<number>>();
  #markCount = 0;
  readonly #memMarks = new Map<string, number>();
  readonly #memClears = new Map<Expression, Set<number>>();
  #memMarkCount = 0;
  #hasArrayTemp = false;

  constructor(program: Program, fn: FunctionSymbol) {
    this.#program = program;
    const definition = fn.definition;
    if (definition === undefined) throw new Error(`${fn.name} has no definition`);
    const paramCount =
      definition.declarator.parts[0]?.kind === 'function'
        ? definition.declarator.parts[0].params.params.length
        : 0;
    this.#slots = paramCount;
    this.#items(definition.body, fn.type.returns);
    const end = definition.body.range.end;
    const range: Range = { ...definition.body.range, start: { ...end, column: end.column - 1 } };
    this.#recordStop(range);
    if (fn.name === 'main') {
      // Reaching the end of `main` returns 0.
      this.#emit({ op: 'constant', value: 0n, type: INT_TYPE });
      this.#emit({ op: 'return', value: true, range });
    } else if (!isVoid(fn.type.returns)) this.#emit({ op: 'missing_return', range });
    else this.#emit({ op: 'return', value: false, range });
  }

  #recordStop(range: Range): void {
    const pc = this.code.length;
    if (!this.stops.has(pc)) {
      this.stops.set(pc, range);
      this.lineStarts.push({ pc, range });
    }
  }

  #emit<T extends Instruction>(instruction: T): T {
    this.code.push(instruction);
    return instruction;
  }

  #variable(node: object): VariableSymbol {
    const symbol = this.#program.symbols.get(node);
    if (symbol?.kind !== 'variable') throw new Error('not a variable');
    return symbol;
  }

  #typeOf(expression: Expression): Type {
    const type = this.#program.types.get(expression);
    if (type === undefined) throw new Error(`missing type for ${expression.kind}`);
    return type;
  }

  #rawTypeOf(expression: Expression): Type {
    return this.#program.rawTypes.get(expression) ?? this.#typeOf(expression);
  }

  #convert(from: Type, to: Type, at: Range, explicitRange?: Range): void {
    const target = unqualify(to);
    if (explicitRange === undefined) {
      if (isRecord(from) && isRecord(target)) return;
      if (from.kind === 'scalar' && target.kind === 'scalar' && from.base === target.base) return;
      if (isEnum(from) && isEnum(target) && from.def.underlying === target.def.underlying) return;
      if (from.kind === 'pointer' && target.kind === 'pointer') return;
    }
    this.#emit({
      op: 'convert',
      from,
      to: target,
      at,
      ...(explicitRange !== undefined && { range: explicitRange }),
    });
  }

  // Statements.

  #items(block: Block, returns: Type): void {
    for (const item of block.items) {
      if (item.kind === 'declaration') this.#declaration(item);
      else if (item.kind !== 'include' && item.kind !== 'static_assert') {
        this.#statement(item, returns);
      }
    }
  }

  #declaration(declaration: Declaration): void {
    if (declaration.storage === 'typedef') return;
    for (const declarator of declaration.declarators) {
      if (declarator.parts[0]?.kind === 'function') continue;
      const symbol = this.#variable(declarator);
      if (symbol.storage === 'static') continue; // Static locals are initialized once before main.
      if (symbol.slot !== this.#slots) throw new Error('slots out of order');
      this.#slots++;
      this.#recordStop(declarator.range);
      const plan: InitPlan | undefined = this.#program.initializers.get(declarator);
      if (plan === undefined) {
        this.#emit({
          op: 'declare',
          slot: symbol.slot,
          type: symbol.type,
          initKind: 'none',
          range: declarator.range,
        });
      } else if (plan.kind === 'value') {
        this.#full(plan.expr, true);
        this.#convert(this.#typeOf(plan.expr), symbol.type, plan.expr.range);
        this.#emit({
          op: 'declare',
          slot: symbol.slot,
          type: symbol.type,
          initKind: 'value',
          range: declarator.range,
        });
      } else if (plan.kind === 'string') {
        this.#emit({
          op: 'declare',
          slot: symbol.slot,
          type: symbol.type,
          initKind: 'string',
          initBytes: plan.bytes,
          range: declarator.range,
        });
      } else {
        const initOps: InitOp[] = [];
        for (const op of plan.ops as readonly AggregateInitOp[]) {
          if (op.kind === 'value') {
            this.#full(op.expr, true);
            this.#convert(this.#typeOf(op.expr), op.type, op.expr.range);
            initOps.push({ kind: 'value', byteOffset: op.byteOffset, type: op.type });
          } else {
            initOps.push(op);
          }
        }
        this.#emit({
          op: 'declare',
          slot: symbol.slot,
          type: symbol.type,
          initKind: 'aggregate',
          initOps,
          range: declarator.range,
        });
      }
    }
  }

  /** The end of a scope that began when `from` slots were declared. */
  #leave(from: number): void {
    if (this.#slots > from) this.#emit({ op: 'leave', from, to: this.#slots });
  }

  #patch(instructions: Instruction[], target: number): void {
    for (const instruction of instructions) (instruction as { target: number }).target = target;
  }

  #innermost(kind: Jumps['kind']): Jumps {
    for (let i = this.#jumps.length - 1; i >= 0; i--) {
      const jumps = this.#jumps[i] as Jumps;
      if (jumps.kind === kind) return jumps;
    }
    throw new Error(`no ${kind} around`);
  }

  #loop(): Jumps {
    const jumps: Jumps = { kind: 'loop', slots: this.#slots, breaks: [], continues: [] };
    this.#jumps.push(jumps);
    return jumps;
  }

  #statement(statement: Statement, returns: Type): void {
    switch (statement.kind) {
      case 'block': {
        const from = this.#slots;
        this.#items(statement, returns);
        this.#leave(from);
        return;
      }
      case 'expression':
        this.#recordStop(statement.range);
        this.#full(statement.expression, false);
        this.#emit({ op: 'pop' });
        return;
      case 'empty':
        return;
      case 'if': {
        this.#recordStop(statement.test.range);
        this.#full(statement.test, true);
        const branch = this.#emit({ op: 'branch', target: 0, range: statement.test.range });
        this.#statement(statement.consequent, returns);
        if (statement.alternative === undefined) {
          branch.target = this.code.length;
          return;
        }
        const skip = this.#emit({ op: 'jump', target: 0 });
        branch.target = this.code.length;
        this.#statement(statement.alternative, returns);
        skip.target = this.code.length;
        return;
      }
      case 'while': {
        const jumps = this.#loop();
        const top = this.code.length;
        this.#recordStop(statement.test.range);
        this.#full(statement.test, true);
        const branch = this.#emit({ op: 'branch', target: 0, range: statement.test.range });
        this.#statement(statement.body, returns);
        this.#emit({ op: 'jump', target: top });
        this.#jumps.pop();
        this.#patch(jumps.continues, top);
        this.#patch([branch, ...jumps.breaks], this.code.length);
        return;
      }
      case 'do': {
        const jumps = this.#loop();
        const top = this.code.length;
        this.#statement(statement.body, returns);
        this.#patch(jumps.continues, this.code.length);
        this.#recordStop(statement.test.range);
        this.#full(statement.test, true);
        const branch = this.#emit({ op: 'branch', target: 0, range: statement.test.range });
        this.#emit({ op: 'jump', target: top });
        this.#jumps.pop();
        this.#patch([branch, ...jumps.breaks], this.code.length);
        return;
      }
      case 'for': {
        const from = this.#slots;
        if (statement.init?.kind === 'declaration') this.#declaration(statement.init);
        else if (statement.init !== undefined) {
          this.#recordStop(statement.init.range);
          this.#full(statement.init, false);
          this.#emit({ op: 'pop' });
        }
        const jumps = this.#loop();
        const top = this.code.length;
        let branch: Instruction | undefined;
        if (statement.test !== undefined) {
          this.#recordStop(statement.test.range);
          this.#full(statement.test, true);
          branch = this.#emit({ op: 'branch', target: 0, range: statement.test.range });
        }
        this.#statement(statement.body, returns);
        this.#patch(jumps.continues, this.code.length);
        if (statement.step !== undefined) {
          this.#recordStop(statement.step.range);
          this.#full(statement.step, false);
          this.#emit({ op: 'pop' });
        }
        // Without a test, each iteration's step is the jump back.
        if (branch === undefined) this.#recordStop(statement.range);
        this.#emit({
          op: 'jump',
          target: top,
          ...(branch === undefined && { range: statement.range }),
        });
        this.#jumps.pop();
        this.#patch(
          branch === undefined ? jumps.breaks : [branch, ...jumps.breaks],
          this.code.length,
        );
        this.#leave(from);
        return;
      }
      case 'switch': {
        this.#recordStop(statement.test.range);
        this.#full(statement.test, true);
        const testType = this.#typeOf(statement.test);
        this.#convert(testType, integerPromote(testType), statement.test.range);
        const dispatch = this.#emit({
          op: 'switch',
          cases: new Map<bigint, number>(),
          otherwise: 0,
          range: statement.test.range,
        });
        const jumps: Jumps = {
          kind: 'switch',
          slots: this.#slots,
          breaks: [],
          continues: [],
          cases: dispatch.cases,
        };
        this.#jumps.push(jumps);
        this.#statement(statement.body, returns);
        this.#jumps.pop();
        const end = this.code.length;
        dispatch.otherwise = jumps.otherwise ?? end;
        this.#patch(jumps.breaks, end);
        return;
      }
      case 'case':
      case 'default': {
        const jumps = this.#innermost('switch');
        if (statement.kind === 'case') {
          const val = this.#program.cases.get(statement);
          if (val === undefined) throw new Error('missing switch case value');
          jumps.cases?.set(val, this.code.length);
        } else jumps.otherwise = this.code.length;
        this.#statement(statement.body, returns);
        return;
      }
      case 'break':
      case 'continue': {
        this.#recordStop(statement.range);
        const jumps =
          statement.kind === 'break' ? (this.#jumps.at(-1) as Jumps) : this.#innermost('loop');
        this.#leave(jumps.slots);
        const jump = this.#emit({ op: 'jump', target: 0, range: statement.range });
        (statement.kind === 'break' ? jumps.breaks : jumps.continues).push(jump);
        return;
      }
      case 'return':
        this.#recordStop(statement.range);
        if (statement.value !== undefined) {
          this.#full(statement.value, true);
          this.#convert(this.#typeOf(statement.value), returns, statement.value.range);
        }
        this.#emit({ op: 'return', value: statement.value !== undefined, range: statement.range });
        return;
    }
  }

  // Expressions: each leaves exactly one value. `used` says whether that value is used.

  /** A full expression: the end of one is a sequence point. */
  #full(expression: Expression, used: boolean): void {
    this.#conflicts = conflicts(expression, (name) => {
      const sym = this.#program.symbols.get(name);
      if (sym?.kind !== 'variable' || isAggregate(sym.type)) return undefined;
      return varId(sym);
    });
    this.#trackMem = needsRuntimeSequencing(expression, (name) => {
      const sym = this.#program.symbols.get(name);
      return sym?.kind === 'variable' && isRecord(sym.type);
    });
    if (this.#conflicts.size > 0 || this.#trackMem) {
      this.#emit({ op: 'sequence', ...(this.#trackMem && { trackMem: true }) });
    }
    this.#expression(expression, used);
    if (this.#hasArrayTemp) this.#emit({ op: 'clear_temps' });
    this.#conflicts = new Map();
    this.#trackMem = false;
    this.#hasArrayTemp = false;
    this.#marks.clear();
    this.#clears.clear();
    this.#markCount = 0;
    this.#memMarks.clear();
    this.#memClears.clear();
    this.#memMarkCount = 0;
  }

  /** The operand `child` of `node`. */
  #operand(node: Expression, child: number, operand: Expression, used: boolean): void {
    this.#path.push({ node, child });
    this.#expression(operand, used);
    this.#path.pop();
  }

  #operandAddress(node: Expression, child: number, lvalue: Expression): void {
    this.#path.push({ node, child });
    this.#address(lvalue);
    this.#path.pop();
  }

  #mark(node: Expression, id: number): number {
    const marks = this.#marks.get(node) ?? new Map<number, number>();
    this.#marks.set(node, marks);
    let mark = marks.get(id);
    if (mark === undefined) {
      mark = this.#markCount;
      this.#markCount += 2;
      marks.set(id, mark);
    }
    return mark;
  }

  #memMark(node: Expression, kind: 'op' | 'assign'): number {
    const key = `${this.#pathIndex(node)}:${kind}`;
    let mark = this.#memMarks.get(key);
    if (mark === undefined) {
      mark = this.#memMarkCount++;
      this.#memMarks.set(key, mark);
    }
    return mark;
  }

  readonly #nodeIds = new Map<Expression, number>();
  #nextNodeId = 1;
  #pathIndex(node: Expression): number {
    let id = this.#nodeIds.get(node);
    if (id === undefined) {
      id = this.#nextNodeId++;
      this.#nodeIds.set(node, id);
    }
    return id;
  }

  #checks(id: number, reads: boolean, writes: boolean, own?: Expression): Check[] | undefined {
    if (this.#conflicts.size === 0) return undefined;
    const checks: Check[] = [];
    if (own !== undefined && this.#conflicts.get(own)?.has(id)) {
      checks.push({ mark: this.#mark(own, id), child: 1, reads: false, writes: true });
    }
    let sequenced = false;
    const logicals: Expression[] = [];
    for (let i = this.#path.length - 1; i >= 0; i--) {
      const { node, child } = this.#path[i] as Step;
      if (this.#conflicts.get(node)?.has(id)) {
        if (isUnsequenced(node) || (node.kind === 'assign' && node.target.kind !== 'name')) {
          checks.push({ mark: this.#mark(node, id), child, reads, writes });
        } else if (node.kind === 'assign' && writes && (node.operator !== '=' || !sequenced)) {
          const mark = this.#mark(node, id);
          checks.push({ mark, child: 0, reads: false, writes: true });
          if (node.operator === '=') {
            for (const logical of logicals) {
              const clears = this.#clears.get(logical) ?? new Set();
              clears.add(mark + 1);
              this.#clears.set(logical, clears);
            }
          }
        }
      }
      if (child !== 0 || isUnsequenced(node)) {
        if (node.kind === 'call') sequenced = true;
      } else if (node.kind === 'binary' && node.operator !== ',') logicals.push(node);
      else if (node.kind === 'binary' || node.kind === 'conditional') sequenced = true;
    }
    return checks.length > 0 ? checks : undefined;
  }

  #memChecks(reads: boolean, writes: boolean, ownAssign?: Expression): Check[] | undefined {
    if (!this.#trackMem) return undefined;
    const checks: Check[] = [];
    if (ownAssign !== undefined && ownAssign.kind === 'assign') {
      checks.push({
        mark: this.#memMark(ownAssign, 'assign'),
        child: 1,
        reads: ownAssign.operator !== '=',
        writes: true,
      });
    }
    let sequenced = false;
    const logicals: Expression[] = [];
    for (let i = this.#path.length - 1; i >= 0; i--) {
      const { node, child } = this.#path[i] as Step;
      if (isUnsequenced(node)) {
        checks.push({ mark: this.#memMark(node, 'op'), child, reads, writes });
      } else if (node.kind === 'assign') {
        if (child === 0 || child === 1) {
          checks.push({ mark: this.#memMark(node, 'op'), child, reads, writes });
        }
        if (child === 1 && writes && (node.operator !== '=' || !sequenced)) {
          const mark = this.#memMark(node, 'assign');
          checks.push({ mark, child: 0, reads: false, writes: true });
          if (node.operator === '=') {
            for (const logical of logicals) {
              const clears = this.#memClears.get(logical) ?? new Set();
              clears.add(mark);
              this.#memClears.set(logical, clears);
            }
          }
        }
      }
      if (child !== 0 || isUnsequenced(node)) {
        if (node.kind === 'call') sequenced = true;
      } else if (node.kind === 'binary' && node.operator !== ',') logicals.push(node);
      else if (node.kind === 'binary' || node.kind === 'conditional') sequenced = true;
    }
    return checks.length > 0 ? checks : undefined;
  }

  /** Emits instructions pushing the address of `lvalue` onto the stack without reading its value. */
  #address(lvalue: Expression, stepRange?: Range): void {
    switch (lvalue.kind) {
      case 'name': {
        const sym = this.#program.symbols.get(lvalue);
        if (sym?.kind === 'function') {
          this.#emit({ op: 'addr_func', fn: sym, range: stepRange ?? lvalue.range });
          return;
        }
        const symbol = this.#variable(lvalue);
        this.#emit({
          op: symbol.storage === 'local' ? 'addr_local' : 'addr_static',
          slot: symbol.slot,
          ...(stepRange !== undefined && { range: stepRange }),
        });
        return;
      }
      case 'string': {
        const slot = this.#program.strings.get(lvalue);
        if (slot === undefined) throw new Error('missing string slot');
        this.#emit({
          op: 'addr_string',
          slot,
          ...(stepRange !== undefined && { range: stepRange }),
        });
        return;
      }
      case 'deref':
        this.#operand(lvalue, 0, lvalue.operand, true);
        if (stepRange !== undefined) this.#emit({ op: 'step', range: stepRange });
        return;
      case 'subscript': {
        const leftPtr = isPointer(this.#typeOf(lvalue.left));
        const ptrType = (
          leftPtr ? this.#typeOf(lvalue.left) : this.#typeOf(lvalue.right)
        ) as PointerType;
        const elemSize = sizeOfBig(ptrType.target);
        this.#operand(lvalue, 0, lvalue.left, true);
        this.#operand(lvalue, 1, lvalue.right, true);
        if (leftPtr) {
          this.#emit({
            op: 'ptr_add',
            elemSize,
            subtract: false,
            range: stepRange ?? lvalue.range,
          });
        } else {
          this.#emit({ op: 'ptr_add_rev', elemSize, range: stepRange ?? lvalue.range });
        }
        return;
      }
      case 'member': {
        const info: MemberInfo | undefined = this.#program.members.get(lvalue);
        if (info === undefined) throw new Error('missing member info');
        if (lvalue.arrow) {
          this.#operand(lvalue, 0, lvalue.object, true);
        } else {
          this.#address(lvalue.object);
        }
        this.#emit({
          op: 'member_ptr',
          offset: BigInt(info.offset),
          arrow: lvalue.arrow,
          range: stepRange ?? lvalue.range,
        });
        return;
      }
      default:
        throw new Error(`not an lvalue: ${lvalue.kind}`);
    }
  }

  #isLvalue(expression: Expression): boolean {
    switch (expression.kind) {
      case 'name':
        return this.#program.symbols.get(expression)?.kind === 'variable';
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

  #expression(expression: Expression, used: boolean): void {
    switch (expression.kind) {
      case 'constant':
        this.#emit({
          op: 'constant',
          value: expression.value,
          type: expression.type,
          range: expression.range,
        });
        return;
      case 'string': {
        const slot = this.#program.strings.get(expression);
        if (slot === undefined) throw new Error('missing string slot');
        this.#emit({ op: 'addr_string', slot, range: expression.range });
        return;
      }
      case 'name': {
        const sym = this.#program.symbols.get(expression);
        if (sym?.kind === 'function') {
          this.#emit({ op: 'addr_func', fn: sym, range: expression.range });
          return;
        }
        if (sym?.kind === 'enum_constant') {
          this.#emit({
            op: 'constant',
            value: sym.value,
            type: INT_TYPE,
            range: expression.range,
          });
          return;
        }
        const symbol = this.#variable(expression);
        if (symbol.builtin === 'stdin') {
          this.#emit({ op: 'stdin_ptr', range: expression.range });
          return;
        }
        if (symbol.type.kind === 'array') {
          this.#emit({
            op: symbol.storage === 'local' ? 'addr_local' : 'addr_static',
            slot: symbol.slot,
            range: expression.range,
          });
          return;
        }
        const checks = this.#checks(varId(symbol), true, false);
        const memChecks = this.#memChecks(true, false);
        this.#emit({
          op: 'load',
          storage: symbol.storage,
          slot: symbol.slot,
          type: unqualify(symbol.type),
          range: expression.range,
          ...(checks && { checks }),
          ...(memChecks && { memChecks }),
        });
        return;
      }
      case 'address':
        this.#address(expression.operand, expression.range);
        return;
      case 'deref':
      case 'subscript': {
        const raw = unqualify(this.#rawTypeOf(expression));
        if (expression.kind === 'deref' && raw.kind === 'function') {
          this.#operand(expression, 0, expression.operand, true);
          this.#emit({ op: 'step', range: expression.range });
          return;
        }
        this.#address(expression);
        if (raw.kind === 'array') {
          this.#emit({ op: 'check_addr', size: sizeOf(raw), range: expression.range });
          return;
        }
        const memChecks = this.#memChecks(true, false);
        this.#emit({
          op: 'load_mem',
          type: raw,
          range: expression.range,
          ...(memChecks && { memChecks }),
        });
        return;
      }
      case 'unary': {
        this.#operand(expression, 0, expression.operand, true);
        const operandType = this.#typeOf(expression.operand);
        const opType = expression.operator === '!' ? INT_TYPE : integerPromote(operandType);
        if (expression.operator !== '!') {
          this.#convert(operandType, opType, expression.operand.range);
        }
        this.#emit({
          op: 'unary',
          operator: expression.operator,
          type: opType,
          range: expression.range,
        });
        return;
      }
      case 'increment': {
        const delta = expression.operator === '++' ? 1 : -1;
        if (expression.operand.kind === 'name') {
          const symbol = this.#variable(expression.operand);
          const checks = this.#checks(varId(symbol), true, true);
          const memChecks = this.#memChecks(true, true);
          this.#emit({
            op: 'increment',
            delta,
            prefix: expression.prefix,
            storage: symbol.storage,
            slot: symbol.slot,
            type: unqualify(symbol.type),
            range: expression.range,
            ...(checks && { checks }),
            ...(memChecks && { memChecks }),
          });
          return;
        }
        const targetType = unqualify(this.#rawTypeOf(expression.operand));
        this.#operandAddress(expression, 0, expression.operand);
        const memChecks = this.#memChecks(true, true);
        this.#emit({
          op: 'increment_mem',
          delta,
          prefix: expression.prefix,
          type: targetType,
          range: expression.range,
          ...(memChecks && { memChecks }),
        });
        return;
      }
      case 'cast': {
        this.#operand(expression, 0, expression.operand, !isVoid(this.#typeOf(expression)));
        this.#convert(
          this.#typeOf(expression.operand),
          this.#typeOf(expression),
          expression.range,
          expression.range,
        );
        return;
      }
      case 'sizeof': {
        const operandType =
          expression.operand.kind === 'type_name'
            ? (this.#program.resolvedTypes.get(expression.operand) as Type)
            : this.#rawTypeOf(expression.operand);
        this.#emit({
          op: 'constant',
          value: sizeOfBig(operandType),
          type: SIZE_T_TYPE,
          range: expression.range,
        });
        return;
      }
      case 'alignof': {
        const target = this.#program.resolvedTypes.get(expression.type) as Type;
        this.#emit({
          op: 'constant',
          value: BigInt(alignOf(target)),
          type: SIZE_T_TYPE,
          range: expression.range,
        });
        return;
      }
      case 'history':
      case 'scoped':
      case 'slice':
        throw new Error(`unexpected debugger expression in bytecode: ${expression.kind}`);
      case 'offsetof': {
        const offset = this.#program.offsetofs.get(expression);
        if (offset === undefined) throw new Error('missing offsetof value');
        this.#emit({
          op: 'constant',
          value: offset,
          type: SIZE_T_TYPE,
          range: expression.range,
        });
        return;
      }
      case 'assert_fail':
        this.#emit({
          op: 'assert_fail',
          expression: decodeBytes(expression.expression),
          range: expression.range,
        });
        return;
      case 'member': {
        const raw = unqualify(this.#rawTypeOf(expression));
        if (this.#isLvalue(expression)) {
          this.#address(expression);
          if (raw.kind === 'array') {
            this.#emit({ op: 'check_addr', size: sizeOf(raw), range: expression.range });
            return;
          }
          const memChecks = this.#memChecks(true, false);
          this.#emit({
            op: 'load_mem',
            type: raw,
            range: expression.range,
            ...(memChecks && { memChecks }),
          });
          return;
        }
        const info = this.#program.members.get(expression);
        if (info === undefined) throw new Error('missing member info');
        if (raw.kind === 'array') this.#hasArrayTemp = true;
        this.#operand(expression, 0, expression.object, true);
        this.#emit({
          op: 'extract_member',
          offset: Number(info.offset),
          type: raw,
          range: expression.range,
        });
        return;
      }
      case 'binary': {
        const { operator } = expression;
        if (operator === ',') {
          this.#operand(expression, 0, expression.left, false);
          const memClears = this.#memClears.get(expression);
          this.#emit({
            op: 'comma',
            range: expression.range,
            ...(memClears && { memClears: [...memClears] }),
          });
          this.#operand(expression, 1, expression.right, used);
          return;
        }
        this.#operand(expression, 0, expression.left, true);
        if (operator === '&&' || operator === '||') {
          const clears = this.#clears.get(expression);
          const memClears = this.#memClears.get(expression);
          const logical = this.#emit({
            op: 'logical',
            operator,
            target: 0,
            range: expression.range,
            ...(clears && { clears: [...clears] }),
            ...(memClears && { memClears: [...memClears] }),
          });
          this.#operand(expression, 1, expression.right, true);
          this.#emit({ op: 'truth' });
          logical.target = this.code.length;
          return;
        }
        const leftType = this.#typeOf(expression.left);
        const rightType = this.#typeOf(expression.right);
        if (
          operator === '==' ||
          operator === '!=' ||
          operator === '<' ||
          operator === '<=' ||
          operator === '>' ||
          operator === '>='
        ) {
          if (isPointer(leftType) || isPointer(rightType)) {
            if (isPointer(leftType) && isInteger(rightType)) {
              this.#operand(expression, 1, expression.right, true);
              this.#emit({
                op: 'convert',
                from: rightType,
                to: leftType,
                at: expression.right.range,
              });
            } else if (isInteger(leftType) && isPointer(rightType)) {
              this.#emit({
                op: 'convert',
                from: leftType,
                to: rightType,
                at: expression.left.range,
              });
              this.#operand(expression, 1, expression.right, true);
            } else {
              this.#operand(expression, 1, expression.right, true);
            }
            this.#emit({ op: 'ptr_cmp', operator, range: expression.range });
            return;
          }
        }
        if (operator === '+' && (isPointer(leftType) || isPointer(rightType))) {
          this.#operand(expression, 1, expression.right, true);
          const elemSize = sizeOfBig(
            ((isPointer(leftType) ? leftType : rightType) as PointerType).target,
          );
          if (isPointer(leftType)) {
            this.#emit({ op: 'ptr_add', elemSize, subtract: false, range: expression.range });
          } else {
            this.#emit({ op: 'ptr_add_rev', elemSize, range: expression.range });
          }
          return;
        }
        if (operator === '-' && isPointer(leftType)) {
          this.#operand(expression, 1, expression.right, true);
          const elemSize = sizeOfBig(leftType.target);
          if (isPointer(rightType)) {
            this.#emit({ op: 'ptr_diff', elemSize, range: expression.range });
          } else {
            this.#emit({ op: 'ptr_add', elemSize, subtract: true, range: expression.range });
          }
          return;
        }
        if (operator === '<<' || operator === '>>') {
          const opType = integerPromote(leftType);
          this.#convert(leftType, opType, expression.left.range);
          this.#operand(expression, 1, expression.right, true);
          this.#convert(rightType, integerPromote(rightType), expression.right.range);
          this.#emit({ op: 'binary', operator, type: opType, range: expression.range });
          return;
        }
        const opType = usualArithmetic(leftType, rightType);
        this.#convert(leftType, opType, expression.left.range);
        this.#operand(expression, 1, expression.right, true);
        this.#convert(rightType, opType, expression.right.range);
        this.#emit({ op: 'binary', operator, type: opType, range: expression.range });
        return;
      }
      case 'assign': {
        const { range } = expression;
        if (expression.target.kind === 'name') {
          const symbol = this.#variable(expression.target);
          const targetType = unqualify(symbol.type);
          const id = varId(symbol);
          this.#operand(expression, 1, expression.value, true);
          const rightType = this.#typeOf(expression.value);
          if (expression.operator === '=') {
            this.#convert(rightType, targetType, expression.value.range);
            const checks = this.#checks(id, false, true, expression);
            const memChecks = this.#memChecks(false, true, expression);
            this.#emit({
              op: 'store',
              storage: symbol.storage,
              slot: symbol.slot,
              type: targetType,
              range,
              ...(checks && { checks }),
              ...(memChecks && { memChecks }),
            });
          } else {
            const operator = expression.operator.slice(0, -1) as ArithmeticOperator;
            if (isPointer(targetType)) {
              const memChecks = this.#memChecks(true, true, expression);
              const checks = this.#checks(id, true, true, expression);
              this.#emit({
                op: 'compound',
                operator,
                storage: symbol.storage,
                slot: symbol.slot,
                type: targetType,
                opType: targetType,
                rightType,
                range,
                ...(checks && { checks }),
                ...(memChecks && { memChecks }),
              });
              return;
            }
            const opType =
              operator === '<<' || operator === '>>'
                ? integerPromote(targetType)
                : usualArithmetic(targetType, rightType);
            const promotedRight =
              operator === '<<' || operator === '>>' ? integerPromote(rightType) : opType;
            this.#convert(rightType, promotedRight, expression.value.range);
            const checks = this.#checks(id, true, true, expression);
            const memChecks = this.#memChecks(true, true, expression);
            this.#emit({
              op: 'compound',
              operator,
              storage: symbol.storage,
              slot: symbol.slot,
              type: targetType,
              opType,
              rightType: promotedRight,
              range,
              ...(checks && { checks }),
              ...(memChecks && { memChecks }),
            });
          }
          return;
        }
        // Indirect target (`*p` or `a[i]`): evaluate address (child 0), then value (child 1).
        const targetType = unqualify(this.#rawTypeOf(expression.target));
        this.#operandAddress(expression, 0, expression.target);
        this.#operand(expression, 1, expression.value, true);
        const rightType = this.#typeOf(expression.value);
        if (expression.operator === '=') {
          this.#convert(rightType, targetType, expression.value.range);
          const memChecks = this.#memChecks(false, true, expression);
          this.#emit({
            op: 'store_mem',
            type: targetType,
            range,
            ...(memChecks && { memChecks }),
          });
        } else {
          const operator = expression.operator.slice(0, -1) as ArithmeticOperator;
          if (isPointer(targetType)) {
            const memChecks = this.#memChecks(true, true, expression);
            this.#emit({
              op: 'compound_mem',
              operator,
              type: targetType,
              opType: targetType,
              rightType,
              range,
              ...(memChecks && { memChecks }),
            });
            return;
          }
          const opType =
            operator === '<<' || operator === '>>'
              ? integerPromote(targetType)
              : usualArithmetic(targetType, rightType);
          const promotedRight =
            operator === '<<' || operator === '>>' ? integerPromote(rightType) : opType;
          this.#convert(rightType, promotedRight, expression.value.range);
          const memChecks = this.#memChecks(true, true, expression);
          this.#emit({
            op: 'compound_mem',
            operator,
            type: targetType,
            opType,
            rightType: promotedRight,
            range,
            ...(memChecks && { memChecks }),
          });
        }
        return;
      }
      case 'conditional': {
        const resType = this.#typeOf(expression);
        this.#operand(expression, 0, expression.test, true);
        const branch = this.#emit({ op: 'branch', target: 0, range: expression.range });
        this.#operand(expression, 1, expression.consequent, used);
        if (!isVoid(resType)) {
          this.#convert(this.#typeOf(expression.consequent), resType, expression.consequent.range);
        }
        const skip = this.#emit({ op: 'jump', target: 0 });
        branch.target = this.code.length;
        this.#operand(expression, 2, expression.alternative, used);
        if (!isVoid(resType)) {
          this.#convert(
            this.#typeOf(expression.alternative),
            resType,
            expression.alternative.range,
          );
        }
        skip.target = this.code.length;
        return;
      }
      case 'call': {
        const calleeSym =
          expression.callee.kind === 'name'
            ? this.#program.symbols.get(expression.callee)
            : undefined;
        if (calleeSym?.kind === 'function') {
          const argTypes: Type[] = [];
          for (const [i, arg] of expression.args.entries()) {
            this.#operand(expression, i + 1, arg, true);
            const param = calleeSym.type.params[i];
            const rawType = this.#typeOf(arg);
            const targetType =
              param !== undefined
                ? param
                : i >= calleeSym.type.params.length
                  ? defaultPromote(rawType)
                  : rawType;
            this.#convert(rawType, targetType, arg.range);
            argTypes.push(targetType);
          }
          const args = expression.args.map((arg) => arg.range);
          this.#emit({ op: 'call', fn: calleeSym, argTypes, args, used, range: expression.range });
          return;
        }
        const calleeType = this.#typeOf(expression.callee);
        if (!isFunctionPointer(calleeType)) throw new Error('not a callable function pointer');
        const fnType = calleeType.target;
        this.#operand(expression, 0, expression.callee, true);
        const argTypes: Type[] = [];
        for (const [i, arg] of expression.args.entries()) {
          this.#operand(expression, i + 1, arg, true);
          const param = fnType.params[i];
          const rawType = this.#typeOf(arg);
          const targetType = param !== undefined ? param : rawType;
          this.#convert(rawType, targetType, arg.range);
          argTypes.push(targetType);
        }
        const args = expression.args.map((arg) => arg.range);
        this.#emit({
          op: 'call_indirect',
          fnType,
          argTypes,
          args,
          used,
          range: expression.range,
        });
        return;
      }
    }
  }
}
