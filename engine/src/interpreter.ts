// The resumable interpreter: it runs the instructions of `bytecode.ts` one at a time, with every
// frame, value and position in its own arrays, so it pauses between any two steps and resumes
// from there (design/engine.md#execution-model).
import {
  type ArithmeticOperator,
  type Check,
  compile,
  type Instruction,
  startup,
} from './bytecode';
import type { FunctionSymbol, Program } from './checker';
import { type Diagnostic, DiagnosticError, type Range, type Stack } from './diagnostic';
import { type Argument, type LibraryCall, printf, putchar, puts, type Task } from './libc';
import type { Limits } from './limits';
import type { Steps } from './steps';
import {
  bitsOf,
  convertValue,
  formatType,
  INT_TYPE,
  type IntegerBaseType,
  integerPromote,
  isFloating,
  isInteger,
  isSigned,
  maxOf,
  minOf,
  type ScalarValue,
  sizeOf,
  type Type,
} from './types';

/** A value on the operand stack or in variable storage. */
type RuntimeValue = ScalarValue | Uint8Array | undefined;

interface StackEntry {
  value: RuntimeValue;
  bytes: number;
}

interface Frame {
  /** Its function; none for the startup code. */
  fn: FunctionSymbol | undefined;
  /** The call that made it. */
  call: Range;
  code: Instruction[];
  pc: number;
  /** Where its slots start in the locals. */
  base: number;
  /** Its size on the stack in bytes. */
  bytes: number;
  /** Whether the caller uses its value. */
  used: boolean;
  /** The evaluation of a checked full expression it is in, and what each mark saw in it. */
  epoch: number;
  epochs: number[];
  children: number[];
}

/** The return address and the saved frame pointer, as on x86-64 (design/memory.md). */
const FRAME_OVERHEAD = 16;
const POINTER_SIZE = 8;

const LIBRARY: Readonly<Record<string, (call: LibraryCall) => Task>> = { printf, putchar, puts };

function fail(code: Diagnostic['code'], range: Range, args: Diagnostic['args'] = {}): never {
  throw new DiagnosticError({ code, args, range });
}

function isTruthy(value: RuntimeValue): boolean {
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'number') return value !== 0;
  return value !== undefined;
}

export class Interpreter {
  readonly #program: Program;
  readonly #steps: Steps;
  readonly #limits: Readonly<Limits>;
  readonly #code = new Map<FunctionSymbol, Instruction[]>();
  readonly #frames: Frame[];
  readonly #locals: RuntimeValue[] = [];
  readonly #statics: ScalarValue[];
  readonly #values: StackEntry[] = [];
  #stackBytes = 0;
  #valueBytes = 0;
  #status: number | undefined;
  /** The library call in progress, which takes the next steps until it returns. */
  #task: Task | undefined;
  /** The output written since the last `takeOutput`, and the run's total in bytes. */
  #output: number[] = [];
  #outputBytes = 0;

  constructor(program: Program, steps: Steps, limits: Readonly<Limits>) {
    this.#program = program;
    this.#steps = steps;
    this.#limits = limits;
    this.#statics = program.statics.map((entry) => entry.init);
    // The startup code calls `main`: its frame is not the program's and takes no stack.
    const code = startup(program.main);
    const call = (code[0] as Instruction & { op: 'call' }).range;
    this.#frames = [frame(undefined, call, code, 0, 0, true)];
  }

  /**
   * Runs until the step count reaches `pauseAt` or the program ends. Returns the exit status
   * once it has ended, undefined while it is paused. A diagnostic gets the call stack.
   */
  advance(pauseAt: number): number | undefined {
    try {
      while (this.#status === undefined && this.#steps.used < pauseAt) this.#execute();
    } catch (error) {
      if (!(error instanceof DiagnosticError)) throw error;
      const { diagnostic } = error;
      throw new DiagnosticError({ ...diagnostic, stack: this.#stack(diagnostic.range as Range) });
    }
    return this.#status;
  }

  /** The program's frames, innermost first: each at `range`, then at its callee's call. */
  #stack(range: Range): Stack {
    const frames = [];
    const total = this.#frames.length - 1;
    for (let i = total; i >= 1 && frames.length < this.#limits.frames; i--) {
      const at = i === total ? range : (this.#frames[i + 1] as Frame).call;
      frames.push({ function: (this.#frames[i] as Frame).fn?.name as string, range: at });
    }
    return { frames, total };
  }

  /** The output written since the last call, as bytes. */
  takeOutput(): Uint8Array {
    const output = Uint8Array.from(this.#output);
    this.#output = [];
    return output;
  }

  /** Pushes an operand; with `range`, checks that it fits in the stack first. */
  #push(value: RuntimeValue, bytes: number, range?: Range): void {
    if (range !== undefined && bytes > this.#limits.stack - this.#stackBytes - this.#valueBytes) {
      fail('limit.stack', range, { limit: this.#limits.stack });
    }
    this.#values.push({ value, bytes });
    this.#valueBytes += bytes;
  }

  #pop(): StackEntry {
    const entry = this.#values.pop() as StackEntry;
    this.#valueBytes -= entry.bytes;
    return entry;
  }

  #execute(): void {
    if (this.#task !== undefined) {
      const result = this.#task.next();
      if (result.done) {
        this.#task = undefined;
        this.#push(result.value, sizeOf(INT_TYPE));
      }
      return;
    }
    const frame = this.#frames[this.#frames.length - 1] as Frame;
    const instruction = frame.code[frame.pc++] as Instruction;
    if ('range' in instruction && instruction.range !== undefined) {
      this.#steps.charge(1, instruction.range);
    }
    switch (instruction.op) {
      case 'constant':
        this.#push(instruction.value, sizeOf(instruction.type), instruction.range);
        return;
      case 'string':
        this.#push(instruction.bytes, POINTER_SIZE, instruction.range);
        return;
      case 'load': {
        const value = this.#read(frame, instruction.storage, instruction.slot, instruction.range);
        this.#sequence(frame, instruction, instruction.range);
        this.#push(value, sizeOf(instruction.type), instruction.range);
        return;
      }
      case 'store': {
        const value = this.#scalar(this.#pop().value);
        this.#sequence(frame, instruction, instruction.range);
        this.#writeVar(frame, instruction.storage, instruction.slot, value);
        this.#push(value, sizeOf(instruction.type));
        return;
      }
      case 'compound': {
        const right = this.#scalar(this.#pop().value);
        const leftRaw = this.#read(frame, instruction.storage, instruction.slot, instruction.range);
        this.#sequence(frame, instruction, instruction.range);
        const left = convertValue(
          leftRaw,
          instruction.type,
          instruction.opType,
          instruction.range,
        ) as ScalarValue;
        const computed = arithmetic(
          instruction.operator,
          instruction.opType,
          left,
          right,
          instruction.range,
        );
        const resultType = comparison(instruction.operator) ? INT_TYPE : instruction.opType;
        const stored = convertValue(
          computed,
          resultType,
          instruction.type,
          instruction.range,
        ) as ScalarValue;
        this.#writeVar(frame, instruction.storage, instruction.slot, stored);
        this.#push(stored, sizeOf(instruction.type));
        return;
      }
      case 'increment': {
        const old = this.#read(frame, instruction.storage, instruction.slot, instruction.range);
        this.#sequence(frame, instruction, instruction.range);
        const opType = isInteger(instruction.type)
          ? integerPromote(instruction.type)
          : instruction.type;
        const promoted = convertValue(
          old,
          instruction.type,
          opType,
          instruction.range,
        ) as ScalarValue;
        let nextVal: ScalarValue;
        if (isFloating(opType)) {
          const sum = (promoted as number) + instruction.delta;
          nextVal = opType.base === 'float' ? Math.fround(sum) : sum;
        } else {
          const sum = (promoted as bigint) + BigInt(instruction.delta);
          nextVal = checkedInteger(sum, opType, instruction.range);
        }
        const stored = convertValue(
          nextVal,
          opType,
          instruction.type,
          instruction.range,
        ) as ScalarValue;
        this.#push(instruction.prefix ? stored : old, sizeOf(instruction.type), instruction.range);
        this.#writeVar(frame, instruction.storage, instruction.slot, stored);
        return;
      }
      case 'unary': {
        const operand = this.#scalar(this.#pop().value);
        if (instruction.operator === '!') {
          this.#push(isTruthy(operand) ? 0n : 1n, sizeOf(INT_TYPE));
        } else if (instruction.operator === '+') {
          this.#push(operand, sizeOf(instruction.type));
        } else if (instruction.operator === '~') {
          const base = instruction.type.base as IntegerBaseType;
          const bits = bitsOf(base);
          const inv = ~(operand as bigint);
          const val = isSigned(base) ? BigInt.asIntN(bits, inv) : BigInt.asUintN(bits, inv);
          this.#push(val, sizeOf(instruction.type));
        } else {
          if (isFloating(instruction.type)) {
            const neg = -(operand as number);
            this.#push(
              instruction.type.base === 'float' ? Math.fround(neg) : neg,
              sizeOf(instruction.type),
            );
          } else {
            this.#push(
              checkedInteger(-(operand as bigint), instruction.type, instruction.range),
              sizeOf(instruction.type),
            );
          }
        }
        return;
      }
      case 'binary': {
        const right = this.#scalar(this.#pop().value);
        const left = this.#scalar(this.#pop().value);
        const result = arithmetic(
          instruction.operator,
          instruction.type,
          left,
          right,
          instruction.range,
        );
        const bytes = comparison(instruction.operator)
          ? sizeOf(INT_TYPE)
          : sizeOf(instruction.type);
        this.#push(result, bytes);
        return;
      }
      case 'convert': {
        const entry = this.#pop();
        if (instruction.to.base === 'void') {
          this.#push(undefined, 0);
        } else {
          const converted = convertValue(
            this.#scalar(entry.value),
            instruction.from,
            instruction.to,
            instruction.at,
          );
          this.#push(converted, sizeOf(instruction.to), instruction.at);
        }
        return;
      }
      case 'logical': {
        const left = this.#scalar(this.#pop().value);
        if (isTruthy(left) !== (instruction.operator === '&&')) {
          this.#push(isTruthy(left) ? 1n : 0n, sizeOf(INT_TYPE));
          frame.pc = instruction.target;
        } else if (instruction.clears !== undefined) {
          for (const mark of instruction.clears) frame.epochs[mark] = -1;
        }
        return;
      }
      case 'truth':
        this.#push(isTruthy(this.#pop().value) ? 1n : 0n, sizeOf(INT_TYPE));
        return;
      case 'branch':
        if (!isTruthy(this.#pop().value)) frame.pc = instruction.target;
        return;
      case 'jump':
        frame.pc = instruction.target;
        return;
      case 'switch': {
        const value = this.#pop().value as bigint;
        frame.pc = instruction.cases.get(value) ?? instruction.otherwise;
        return;
      }
      case 'pop':
      case 'comma':
        this.#pop();
        return;
      case 'declare':
        this.#locals[frame.base + instruction.slot] = instruction.initialized
          ? this.#scalar(this.#pop().value)
          : undefined;
        return;
      case 'leave':
        this.#locals.fill(undefined, frame.base + instruction.from, frame.base + instruction.to);
        return;
      case 'call':
        this.#call(instruction);
        return;
      case 'return': {
        const entry = instruction.value ? this.#pop() : { value: undefined, bytes: 0 };
        this.#return(entry.value, entry.bytes);
        return;
      }
      case 'missing_return':
        this.#return(undefined, 0);
        if (frame.used) {
          fail('ub.missing_return', frame.call, { function: frame.fn?.name as string });
        }
        return;
      case 'sequence':
        frame.epoch++;
        return;
      case 'exit':
        this.#status = exitStatus(this.#pop().value as bigint);
        return;
    }
  }

  #varName(frame: Frame, storage: 'local' | 'static', slot: number): string {
    return storage === 'local'
      ? ((frame.fn as FunctionSymbol).locals[slot]?.name as string)
      : (this.#program.statics[slot]?.name as string);
  }

  /** A variable's value, which must have been written. */
  #read(frame: Frame, storage: 'local' | 'static', slot: number, range: Range): ScalarValue {
    const value = storage === 'local' ? this.#locals[frame.base + slot] : this.#statics[slot];
    if (value === undefined) {
      fail('ub.uninitialized_read', range, { name: this.#varName(frame, storage, slot) });
    }
    return value as ScalarValue;
  }

  #writeVar(frame: Frame, storage: 'local' | 'static', slot: number, value: ScalarValue): void {
    if (storage === 'local') this.#locals[frame.base + slot] = value;
    else this.#statics[slot] = value;
  }

  /** Checks an access against the earlier ones of its full expression it is unsequenced with. */
  #sequence(
    frame: Frame,
    access: { storage: 'local' | 'static'; slot: number; checks?: Check[] },
    range: Range,
  ): void {
    if (access.checks === undefined) return;
    const { epoch, epochs, children } = frame;
    for (const check of access.checks) {
      const read = check.mark;
      const write = check.mark + 1;
      const before = (mark: number) =>
        epochs[mark] === epoch && (children[mark] as number) < check.child;
      if (before(write) || (check.writes && before(read))) {
        fail('ub.unsequenced', range, {
          name: this.#varName(frame, access.storage, access.slot),
        });
      }
      for (const [mark, done] of [
        [read, check.reads],
        [write, check.writes],
      ] as const) {
        if (done && epochs[mark] !== epoch) {
          epochs[mark] = epoch;
          children[mark] = check.child;
        }
      }
    }
  }

  #scalar(value: RuntimeValue): ScalarValue {
    if (typeof value !== 'bigint' && typeof value !== 'number') {
      throw new Error('not a scalar value');
    }
    return value;
  }

  #call(call: Instruction & { op: 'call' }): void {
    const { fn } = call;
    const count = call.args.length;
    const entries = this.#values.splice(this.#values.length - count, count);
    for (const entry of entries) this.#valueBytes -= entry.bytes;
    if (fn.definition === undefined) {
      const args: Argument[] = entries.map((entry, i) => ({
        value: entry.value as ScalarValue | Uint8Array,
        type: call.argTypes[i] as Type | 'string',
      }));
      this.#library(fn, args, call);
      return;
    }
    let code = this.#code.get(fn);
    if (code === undefined) {
      code = compile(this.#program, fn);
      this.#code.set(fn, code);
    }
    // The whole frame is charged at the call, as a native frame is (design/memory.md).
    let localsSize = 0;
    for (const local of fn.locals) localsSize += sizeOf(local.type);
    const bytes = FRAME_OVERHEAD + localsSize;
    if (bytes > this.#limits.stack - this.#stackBytes - this.#valueBytes) {
      fail('limit.stack', call.range, { limit: this.#limits.stack });
    }
    this.#stackBytes += bytes;
    const base = this.#locals.length;
    for (const entry of entries) this.#locals.push(entry.value);
    this.#locals.length = base + fn.locals.length;
    this.#frames.push(frame(fn, call.range, code, base, bytes, call.used));
  }

  #return(value: RuntimeValue, bytes: number): void {
    const frame = this.#frames.pop() as Frame;
    this.#locals.length = frame.base;
    this.#stackBytes -= frame.bytes;
    this.#push(value, bytes);
  }

  /** A library call: `exit` ends the run, the others run as a task over the next steps. */
  #library(fn: FunctionSymbol, args: Argument[], call: Instruction & { op: 'call' }): void {
    const name = fn.library?.name as string;
    if (name === 'exit') {
      this.#status = exitStatus((args[0] as Argument).value as bigint);
      return;
    }
    this.#task = (LIBRARY[name] as (call: LibraryCall) => Task)({
      args,
      ranges: call.args,
      range: call.range,
      steps: this.#steps,
      write: (byte, range) => this.#write(byte, range),
    });
  }

  /** One byte of output; past the output limit, the run stops (design/engine.md). */
  #write(byte: number, range: Range): void {
    if (this.#outputBytes >= this.#limits.output) {
      fail('limit.output', range, { limit: this.#limits.output });
    }
    this.#output.push(byte);
    this.#outputBytes++;
  }
}

function frame(
  fn: FunctionSymbol | undefined,
  call: Range,
  code: Instruction[],
  base: number,
  bytes: number,
  used: boolean,
): Frame {
  return { fn, call, code, pc: 0, base, bytes, used, epoch: 0, epochs: [], children: [] };
}

/** The status Linux reports: the value modulo 256 (design/language.md#supported-by-phase). */
function exitStatus(value: bigint): number {
  return Number(((value % 256n) + 256n) % 256n);
}

function comparison(operator: ArithmeticOperator): boolean {
  return ['==', '!=', '<', '>', '<=', '>='].includes(operator);
}

function checkedInteger(value: bigint, type: Type, range: Range): bigint {
  const base = type.base as IntegerBaseType;
  if (isSigned(base)) {
    if (value < minOf(base) || value > maxOf(base)) {
      fail('ub.signed_overflow', range, { type: formatType(type) });
    }
    return value;
  }
  return BigInt.asUintN(bitsOf(base), value);
}

function arithmetic(
  operator: ArithmeticOperator,
  type: Type,
  left: ScalarValue,
  right: ScalarValue,
  range: Range,
): ScalarValue {
  if (comparison(operator)) {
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
  if (isFloating(type)) {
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
        throw new Error(`invalid float operator: ${operator}`);
    }
    return type.base === 'float' ? Math.fround(res) : res;
  }

  const l = left as bigint;
  const r = right as bigint;
  const base = type.base as IntegerBaseType;
  const bits = bitsOf(base);
  const signed = isSigned(base);

  switch (operator) {
    case '+':
      return checkedInteger(l + r, type, range);
    case '-':
      return checkedInteger(l - r, type, range);
    case '*':
      return checkedInteger(l * r, type, range);
    case '/':
    case '%': {
      if (r === 0n) fail('ub.division_by_zero', range);
      // MIN / -1 overflows, and so does MIN % -1.
      const quotient = checkedInteger(l / r, type, range);
      return operator === '/' ? quotient : checkedInteger(l % r, type, range);
    }
    case '&':
      return signed ? BigInt.asIntN(bits, l & r) : BigInt.asUintN(bits, l & r);
    case '|':
      return signed ? BigInt.asIntN(bits, l | r) : BigInt.asUintN(bits, l | r);
    case '^':
      return signed ? BigInt.asIntN(bits, l ^ r) : BigInt.asUintN(bits, l ^ r);
    case '<<':
    case '>>': {
      const width = BigInt(bits);
      if (r < 0n || r >= width) {
        fail('ub.invalid_shift', range, { type: formatType(type) });
      }
      if (operator === '<<') {
        if (signed) {
          if (l < 0n) fail('ub.invalid_shift', range, { type: formatType(type) });
          const shifted = l << r;
          if (shifted > maxOf(base)) {
            fail('ub.invalid_shift', range, { type: formatType(type) });
          }
          return shifted;
        }
        return BigInt.asUintN(bits, l << r);
      }
      return l >> r;
    }
    default:
      throw new Error(`unexpected operator: ${operator}`);
  }
}
