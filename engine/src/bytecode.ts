// Turns a checked function into instructions for the interpreter: a flat list, so the run's
// whole state is a few indexes and arrays, never the JavaScript call stack
// (design/engine.md#execution-model).
import type { BinaryOperator, Block, Declaration, Expression, Statement } from './ast';
import type { FunctionSymbol, Program, VariableSymbol } from './checker';
import type { Range } from './diagnostic';
import { conflicts, isUnsequenced } from './sequencing';
import {
  alignOf,
  defaultPromote,
  INT_TYPE,
  integerPromote,
  isVoid,
  type ScalarValue,
  sizeOf,
  type Type,
  UNSIGNED_LONG_TYPE,
  unqualify,
  usualArithmetic,
} from './types';

export type ArithmeticOperator = Exclude<BinaryOperator, ',' | '&&' | '||'>;

/**
 * One instruction. Those with a `range` charge one step there before their work: a constant,
 * a string literal, a variable read, an operator, an explicit cast, a statement's control
 * transfer, a call, a return, or creating a local's block.
 */
export type Instruction =
  | { op: 'constant'; value: ScalarValue; type: Type; range?: Range }
  | { op: 'string'; bytes: Uint8Array; range: Range }
  /** Reads a variable. */
  | {
      op: 'load';
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      range: Range;
      checks?: Check[];
    }
  /** `=`: stores the value and keeps it as the expression's. */
  | {
      op: 'store';
      storage: 'local' | 'static';
      slot: number;
      type: Type;
      range: Range;
      checks?: Check[];
    }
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
    }
  | { op: 'unary'; operator: '+' | '-' | '!' | '~'; type: Type; range: Range }
  | { op: 'binary'; operator: ArithmeticOperator; type: Type; range: Range }
  /** Scalar conversion; `range` is set only for explicit casts (charging one step). */
  | { op: 'convert'; from: Type; to: Type; at: Range; range?: Range }
  /** `&&` or `||` after its left operand: when that decides, the result and a jump past the right. */
  | {
      op: 'logical';
      operator: '&&' | '||';
      target: number;
      range: Range;
      clears?: number[];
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
  /** The comma operator: drops its left operand's value. */
  | { op: 'comma'; range: Range }
  /** Creates a local's block: uninitialized, or with the value of its initializer. */
  | { op: 'declare'; slot: number; type: Type; initialized: boolean; range: Range }
  /** The end of the scope of the locals in slots `from` to `to`: their blocks die. */
  | { op: 'leave'; from: number; to: number }
  /** A call, with its arguments' types and ranges; `used` says whether its value is used. */
  | {
      op: 'call';
      fn: FunctionSymbol;
      argTypes: (Type | 'string')[];
      args: Range[];
      used: boolean;
      range: Range;
    }
  | { op: 'return'; value: boolean; range: Range }
  /** The end of a non-`void` function other than `main`, reached without `return`. */
  | { op: 'missing_return'; range: Range }
  /** The end of the startup code: the run ends with the status `main` returned. */
  | { op: 'exit' }
  /** The start of a full expression whose accesses are checked for sequencing. */
  | { op: 'sequence' };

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

/** Unique numeric sequencing id for a local or static variable. */
function varId(symbol: VariableSymbol): number {
  return symbol.storage === 'local' ? symbol.slot : -(symbol.slot + 1);
}

/** The code that calls `main` and ends the run with its status (design/language.md). */
export function startup(main: FunctionSymbol): Instruction[] {
  const range = main.definition?.declarator.nameRange as Range;
  return [{ op: 'call', fn: main, argTypes: [], args: [], used: true, range }, { op: 'exit' }];
}

export function compile(program: Program, fn: FunctionSymbol): Instruction[] {
  return new Compiler(program, fn).code;
}

class Compiler {
  readonly code: Instruction[] = [];
  readonly #program: Program;
  readonly #jumps: Jumps[] = [];
  /** Automatic local slots declared so far, in the order the checker gave them. */
  #slots: number;
  #conflicts = new Map<Expression, Set<number>>();
  readonly #path: Step[] = [];
  readonly #marks = new Map<Expression, Map<number, number>>();
  readonly #clears = new Map<Expression, Set<number>>();
  #markCount = 0;

  constructor(program: Program, fn: FunctionSymbol) {
    this.#program = program;
    const definition = fn.definition;
    if (definition === undefined) throw new Error(`${fn.name} has no definition`);
    this.#slots = definition.declarator.functions[0]?.params.length ?? 0;
    this.#items(definition.body, fn.type.returns);
    const end = definition.body.range.end;
    const range: Range = { ...definition.body.range, start: { ...end, column: end.column - 1 } };
    if (fn.name === 'main') {
      // Reaching the end of `main` returns 0.
      this.#emit({ op: 'constant', value: 0n, type: INT_TYPE });
      this.#emit({ op: 'return', value: true, range });
    } else if (!isVoid(fn.type.returns)) this.#emit({ op: 'missing_return', range });
    else this.#emit({ op: 'return', value: false, range });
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

  #convert(from: Type, to: Type, at: Range, explicitRange?: Range): void {
    const target = unqualify(to);
    if (explicitRange === undefined && from.base === target.base) return;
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
    for (const declarator of declaration.declarators) {
      if (declarator.functions.length > 0) continue;
      const symbol = this.#variable(declarator);
      if (symbol.storage === 'static') continue; // Static locals are initialized once before main.
      if (symbol.slot !== this.#slots) throw new Error('slots out of order');
      this.#slots++;
      const init = declarator.init?.kind === 'list' ? declarator.init.items[0] : declarator.init;
      if (init !== undefined && init.kind !== 'list') {
        this.#full(init, true);
        this.#convert(this.#typeOf(init), symbol.type, init.range);
      }
      this.#emit({
        op: 'declare',
        slot: symbol.slot,
        type: symbol.type,
        initialized: init !== undefined,
        range: declarator.range,
      });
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
        this.#full(statement.expression, false);
        this.#emit({ op: 'pop' });
        return;
      case 'empty':
        return;
      case 'if': {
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
          this.#full(statement.init, false);
          this.#emit({ op: 'pop' });
        }
        const jumps = this.#loop();
        const top = this.code.length;
        let branch: Instruction | undefined;
        if (statement.test !== undefined) {
          this.#full(statement.test, true);
          branch = this.#emit({ op: 'branch', target: 0, range: statement.test.range });
        }
        this.#statement(statement.body, returns);
        this.#patch(jumps.continues, this.code.length);
        if (statement.step !== undefined) {
          this.#full(statement.step, false);
          this.#emit({ op: 'pop' });
        }
        // Without a test, each iteration's step is the jump back.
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
        const jumps =
          statement.kind === 'break' ? (this.#jumps.at(-1) as Jumps) : this.#innermost('loop');
        this.#leave(jumps.slots);
        const jump = this.#emit({ op: 'jump', target: 0, range: statement.range });
        (statement.kind === 'break' ? jumps.breaks : jumps.continues).push(jump);
        return;
      }
      case 'return':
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
    this.#conflicts = conflicts(expression, (name) => varId(this.#variable(name)));
    if (this.#conflicts.size > 0) this.#emit({ op: 'sequence' });
    this.#expression(expression, used);
    this.#conflicts = new Map();
    this.#marks.clear();
    this.#clears.clear();
    this.#markCount = 0;
  }

  /** The operand `child` of `node`. */
  #operand(node: Expression, child: number, operand: Expression, used: boolean): void {
    this.#path.push({ node, child });
    this.#expression(operand, used);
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
        if (isUnsequenced(node)) {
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
      case 'string':
        this.#emit({ op: 'string', bytes: expression.bytes, range: expression.range });
        return;
      case 'name': {
        const symbol = this.#variable(expression);
        const checks = this.#checks(varId(symbol), true, false);
        this.#emit({
          op: 'load',
          storage: symbol.storage,
          slot: symbol.slot,
          type: unqualify(symbol.type),
          range: expression.range,
          ...(checks && { checks }),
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
        const symbol = this.#variable(expression.operand);
        const checks = this.#checks(varId(symbol), true, true);
        this.#emit({
          op: 'increment',
          delta: expression.operator === '++' ? 1 : -1,
          prefix: expression.prefix,
          storage: symbol.storage,
          slot: symbol.slot,
          type: unqualify(symbol.type),
          range: expression.range,
          ...(checks && { checks }),
        });
        return;
      }
      case 'cast':
        this.#operand(expression, 0, expression.operand, !isVoid(expression.type.type));
        this.#convert(
          this.#typeOf(expression.operand),
          expression.type.type,
          expression.range,
          expression.range,
        );
        return;
      case 'sizeof': {
        const operandType =
          expression.operand.kind === 'type_name'
            ? expression.operand.type
            : this.#typeOf(expression.operand);
        this.#emit({
          op: 'constant',
          value: BigInt(sizeOf(operandType)),
          type: UNSIGNED_LONG_TYPE,
          range: expression.range,
        });
        return;
      }
      case 'alignof':
        this.#emit({
          op: 'constant',
          value: BigInt(alignOf(expression.type.type)),
          type: UNSIGNED_LONG_TYPE,
          range: expression.range,
        });
        return;
      case 'binary': {
        const { operator } = expression;
        if (operator === ',') {
          this.#operand(expression, 0, expression.left, false);
          this.#emit({ op: 'comma', range: expression.range });
          this.#operand(expression, 1, expression.right, used);
          return;
        }
        this.#operand(expression, 0, expression.left, true);
        if (operator === '&&' || operator === '||') {
          const clears = this.#clears.get(expression);
          const logical = this.#emit({
            op: 'logical',
            operator,
            target: 0,
            range: expression.range,
            ...(clears && { clears: [...clears] }),
          });
          this.#operand(expression, 1, expression.right, true);
          this.#emit({ op: 'truth' });
          logical.target = this.code.length;
          return;
        }
        const leftType = this.#typeOf(expression.left);
        const rightType = this.#typeOf(expression.right);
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
        const symbol = this.#variable(expression.target);
        const targetType = unqualify(symbol.type);
        const id = varId(symbol);
        this.#operand(expression, 0, expression.value, true);
        const rightType = this.#typeOf(expression.value);
        const { range } = expression;
        if (expression.operator === '=') {
          this.#convert(rightType, targetType, expression.value.range);
          const checks = this.#checks(id, false, true, expression);
          this.#emit({
            op: 'store',
            storage: symbol.storage,
            slot: symbol.slot,
            type: targetType,
            range,
            ...(checks && { checks }),
          });
        } else {
          const operator = expression.operator.slice(0, -1) as ArithmeticOperator;
          const opType =
            operator === '<<' || operator === '>>'
              ? integerPromote(targetType)
              : usualArithmetic(targetType, rightType);
          const promotedRight =
            operator === '<<' || operator === '>>' ? integerPromote(rightType) : opType;
          this.#convert(rightType, promotedRight, expression.value.range);
          const checks = this.#checks(id, true, true, expression);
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
        const fn = this.#program.symbols.get(expression.callee);
        if (fn?.kind !== 'function') throw new Error('not a function');
        const argTypes: (Type | 'string')[] = [];
        for (const [i, arg] of expression.args.entries()) {
          this.#operand(expression, i, arg, true);
          const param = fn.type.params[i];
          if (arg.kind === 'string') {
            argTypes.push('string');
          } else {
            const rawType = this.#typeOf(arg);
            const targetType =
              param !== undefined && param !== 'string'
                ? param
                : i >= fn.type.params.length
                  ? defaultPromote(rawType)
                  : rawType;
            this.#convert(rawType, targetType, arg.range);
            argTypes.push(targetType);
          }
        }
        const args = expression.args.map((arg) => arg.range);
        this.#emit({ op: 'call', fn, argTypes, args, used, range: expression.range });
        return;
      }
    }
  }
}
