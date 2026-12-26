// The resumable interpreter: it runs the instructions of `bytecode.ts` one at a time, with every
// frame, value, and memory block in its own data structures, so it pauses between any two steps
// and resumes from there (design/engine.md#execution-model, design/memory.md).
import {
  type ArithmeticOperator,
  type Check,
  type CompiledFunction,
  compileWithStops,
  type InitOp,
  type Instruction,
  startup,
} from './bytecode';
import type { FunctionSymbol, Program } from './checker';
import { type Diagnostic, DiagnosticError, type Range, type Stack } from './diagnostic';
import { InputStream } from './input';
import {
  type Argument,
  calloc,
  clock,
  difftime,
  fgets,
  free,
  getchar,
  isalnum,
  isalpha,
  iscntrl,
  isdigit,
  isgraph,
  islower,
  isprint,
  ispunct,
  isspace,
  isupper,
  isxdigit,
  type LibraryCall,
  malloc,
  memcmp,
  memcpy,
  memmove,
  memset,
  printf,
  putchar,
  puts,
  realloc,
  scanf,
  strcat,
  strchr,
  strcmp,
  strcpy,
  strlen,
  strncat,
  strncmp,
  strncpy,
  strrchr,
  strstr,
  type Task,
  time,
  tolower,
  toupper,
} from './libc';
import type { Limits } from './limits';
import {
  type Block,
  decodeScalar,
  isAggregateValue,
  isPointerValue,
  isProvenanceByteValue,
  isUnwrittenValue,
  type LeakReport,
  Memory,
  NULL_POINTER,
  type PointerValue,
  type RuntimeValue,
  type StackAllocSpec,
} from './memory';
import type { Steps } from './steps';
import {
  alignOf,
  bitsOf,
  CHAR_PTR_TYPE,
  compatibleTypes,
  convertValue,
  formatType,
  INT_TYPE,
  integerBase,
  integerPromote,
  isConstType,
  isEnum,
  isFloating,
  isInteger,
  isPointer,
  isRecord,
  isSigned,
  maxOf,
  minOf,
  POINTER_SIZE,
  PTRDIFF_T_TYPE,
  type ScalarValue,
  SIZE_T_TYPE,
  sizeOf,
  sizeOfBig,
  type Type,
} from './types';

interface StackEntry {
  value: RuntimeValue;
  bytes: number;
}

interface MemAccess {
  blockId: number;
  start: number;
  end: number;
  child: number;
  reads: boolean;
  writes: boolean;
}

interface Frame {
  /** Its function; none for the startup code. */
  fn: FunctionSymbol | undefined;
  /** The call that made it. */
  call: Range;
  code: Instruction[];
  stops: ReadonlyMap<number, Range>;
  pc: number;
  /** Precomputed local/parameter block templates for this frame. */
  templates: Block[];
  /** Live block per slot (parameters live from call; locals become live at `declare`). */
  blocks: (Block | undefined)[];
  /** Stack cursor to restore on return. */
  previousCursor: bigint;
  /** Its size on the stack in bytes. */
  bytes: number;
  /** Whether the caller uses its value. */
  used: boolean;
  /** The evaluation of a checked full expression it is in, and what each mark saw in it. */
  epoch: number;
  epochs: number[];
  children: number[];
  /** Runtime byte-range accesses recorded under indirect-sequencing marks in this expression. */
  memSeq: Map<number, MemAccess[]>;
  /** Ephemeral blocks backing array decay on non-lvalue member accesses in this full expression. */
  temps: Block[];
}

/** The return address and the saved frame pointer, as on x86-64 (design/memory.md). */
const FRAME_OVERHEAD = 16;

/** Base of deterministic function code addresses, below static data (design/memory.md#pointers). */
const CODE_BASE = 0x200000n;

const LIBRARY: Readonly<Record<string, (call: LibraryCall) => Task>> = {
  printf,
  scanf,
  putchar,
  getchar,
  puts,
  fgets,
  strlen,
  strcpy,
  strncpy,
  strcat,
  strncat,
  strcmp,
  strncmp,
  strchr,
  strrchr,
  strstr,
  memcpy,
  memmove,
  memset,
  memcmp,
  malloc,
  calloc,
  realloc,
  free,
  isalpha,
  isdigit,
  isalnum,
  isspace,
  isupper,
  islower,
  ispunct,
  isxdigit,
  iscntrl,
  isprint,
  isgraph,
  toupper,
  tolower,
  time,
  clock,
  difftime,
};

function fail(
  code: Diagnostic['code'],
  range: Range,
  args: Diagnostic['args'] = {},
  block?: Block,
): never {
  throw new DiagnosticError({ code, args, range }, block);
}

export interface DebugFrameView {
  /** GDB-style index: 0 is the innermost frame, higher numbers are callers. */
  readonly index: number;
  readonly fn: FunctionSymbol;
  readonly call: Range;
  readonly code: readonly Instruction[];
  readonly stops: ReadonlyMap<number, Range>;
  readonly pc: number;
  readonly blocks: readonly (Block | undefined)[];
  readonly temps: readonly Block[];
  readonly templates: readonly Block[];
}

export interface DebugReturnInfo {
  readonly fn: FunctionSymbol;
  readonly type: Type;
  readonly value?: RuntimeValue;
}

export type StepOneResult =
  | {
      readonly kind: 'step';
      readonly wroteMemory: boolean;
      readonly enteredFrame?: boolean;
      readonly returned?: DebugReturnInfo;
    }
  | { readonly kind: 'waiting_input' }
  | { readonly kind: 'ended'; readonly status: number }
  | {
      readonly kind: 'diagnostic';
      readonly diagnostic: Diagnostic;
      readonly diagnosticBlock?: Block;
    };

const EMPTY_STOPS: ReadonlyMap<number, Range> = new Map();

const WRITE_OPS: ReadonlySet<Instruction['op']> = new Set([
  'store',
  'store_mem',
  'compound',
  'compound_mem',
  'increment',
  'increment_mem',
  'declare',
]);

export class Interpreter {
  readonly #program: Program;
  readonly #steps: Steps;
  readonly #limits: Readonly<Limits>;
  readonly #input: InputStream;
  readonly #memory: Memory;
  readonly #code = new Map<FunctionSymbol, CompiledFunction>();
  readonly #frames: Frame[];
  readonly #stringBlocks: Block[];
  readonly #staticBlocks: Block[];
  readonly #functionAddresses = new Map<FunctionSymbol, bigint>();
  readonly #argvBlock: Block | undefined;
  readonly #values: StackEntry[] = [];
  #stackBytes = 0;
  #valueBytes = 0;
  #waitingInput = false;
  #status: number | undefined;
  /** The library call in progress, which takes the next steps until it returns. */
  #task: Task | undefined;
  #taskReturnBytes = 0;
  /** The byte-by-byte local array initialization task in progress, if any. */
  #initTask: Generator<void, void, void> | undefined;
  /** Steps already used (pre-run + startup) when `main` was entered, for `clock()`. */
  #clockStartSteps: number | undefined;
  /** The output written since the last `takeOutput`, and the run's total in bytes. */
  #output: number[] = [];
  #outputBytes = 0;

  constructor(
    program: Program,
    steps: Steps,
    limits: Readonly<Limits>,
    input: InputStream = new InputStream(),
  ) {
    this.#program = program;
    this.#steps = steps;
    this.#limits = limits;
    this.#input = input;
    this.#memory = new Memory(limits.heap, limits.heapOverhead);

    for (let i = 0; i < program.codeFunctions.length; i++) {
      this.#functionAddresses.set(
        program.codeFunctions[i] as FunctionSymbol,
        CODE_BASE + BigInt(i) * 16n,
      );
    }

    this.#stringBlocks = program.stringLiterals.map((lit) =>
      this.#memory.allocString(lit.bytes, lit.range),
    );
    this.#staticBlocks = program.statics.map((entry) =>
      this.#memory.allocStatic(
        sizeOf(entry.type),
        alignOf(entry.type),
        isConstType(entry.type),
        entry.name,
        entry.range,
      ),
    );
    for (const [slot, entry] of program.statics.entries()) {
      const block = this.#staticBlocks[slot] as Block;
      for (const write of entry.writes) {
        if (write.kind === 'bytes') {
          this.#memory.initBytes(block, write.bytes, write.byteOffset);
          continue;
        }
        if (write.kind === 'zero') {
          this.#memory.zeroRange(block, write.byteOffset, write.size);
          continue;
        }
        let runtimeVal: RuntimeValue;
        if (write.value.kind === 'scalar') runtimeVal = write.value.value;
        else if (write.value.kind === 'null') runtimeVal = NULL_POINTER;
        else if (write.value.kind === 'function') runtimeVal = this.functionPointer(write.value.fn);
        else {
          const targetBlock =
            write.value.target === 'static'
              ? (this.#staticBlocks[write.value.slot] as Block)
              : (this.#stringBlocks[write.value.slot] as Block);
          runtimeVal = this.#memory.pointerTo(targetBlock, write.value.offset);
        }
        this.#memory.initScalar(block, write.byteOffset, write.type, runtimeVal);
      }
    }

    if (program.mainHasArgs) {
      const argv0 = this.#memory.allocStatic(5, 1, false);
      this.#memory.initBytes(argv0, Uint8Array.from([0x6d, 0x61, 0x69, 0x6e, 0x00]));
      const argv = this.#memory.allocStatic(POINTER_SIZE * 2, POINTER_SIZE, false, 'argv');
      this.#memory.initScalar(argv, 0, CHAR_PTR_TYPE, this.#memory.pointerTo(argv0));
      this.#memory.initScalar(argv, POINTER_SIZE, CHAR_PTR_TYPE, NULL_POINTER);
      this.#argvBlock = argv;
    }

    // The startup code calls `main`: its frame is not the program's and takes no stack.
    const code = startup(program.main, program.mainHasArgs);
    const call = (program.main.definition?.declarator.nameRange ??
      (code.find((ins) => ins.op === 'call') as Instruction & { op: 'call' }).range) as Range;
    this.#frames = [frame(undefined, call, code, EMPTY_STOPS, [], [], 0n, 0, true)];
  }

  /** The checked program this interpreter is running. */
  get program(): Program {
    return this.#program;
  }

  /** The interpreter's memory state. */
  get memory(): Memory {
    return this.#memory;
  }

  /** True when the last `advance` paused because a library call is waiting for `stdin`. */
  get waitingInput(): boolean {
    return this.#waitingInput;
  }

  isBusy(): boolean {
    return this.#task !== undefined || this.#initTask !== undefined;
  }

  inLibcTask(): boolean {
    return this.#task !== undefined;
  }

  inInitTask(): boolean {
    return this.#initTask !== undefined;
  }

  isWaitingInput(): boolean {
    return this.#waitingInput;
  }

  exitStatus(): number | undefined {
    return this.#status;
  }

  /** Looks up a static block by slot (`-2` = `stdin`, `-1` = `argv`, `>= 0` = `program.statics[slot]`). */
  staticBlock(slot: number): Block | undefined {
    if (slot === -2) return this.#memory.stdinBlock;
    if (slot === -1) return this.#argvBlock;
    return this.#staticBlocks[slot];
  }

  stringBlock(index: number): Block | undefined {
    return this.#stringBlocks[index];
  }

  functionAddress(fn: FunctionSymbol): bigint | undefined {
    return this.#functionAddresses.get(fn);
  }

  functionPointer(fn: FunctionSymbol): PointerValue {
    const address = this.#functionAddresses.get(fn);
    if (address === undefined) {
      throw new Error(`missing code address for function: ${fn.name}`);
    }
    return this.#memory.functionPointer(fn, address);
  }

  /** The program's call frames, excluding startup frame 0, with index 0 as the innermost frame. */
  debugFrames(): readonly DebugFrameView[] {
    const out: DebugFrameView[] = [];
    for (let i = this.#frames.length - 1; i >= 1; i--) {
      const f = this.#frames[i] as Frame;
      out.push({
        index: out.length,
        fn: f.fn as FunctionSymbol,
        call: f.call,
        code: f.code,
        stops: f.stops,
        pc: f.pc,
        blocks: f.blocks,
        temps: f.temps,
        templates: f.templates,
      });
    }
    return out;
  }

  /** The source location where frame `frameIndex` (0 = innermost) is currently stopped. */
  currentStopLocation(frameIndex = 0): Range | undefined {
    const actualIndex = this.#frames.length - 1 - frameIndex;
    if (actualIndex < 1 || actualIndex >= this.#frames.length) return undefined;
    if (frameIndex > 0) return (this.#frames[actualIndex + 1] as Frame).call;
    const top = this.#frames[actualIndex] as Frame;
    const stop = top.stops.get(top.pc);
    if (stop !== undefined) return stop;
    const current = top.code[top.pc];
    if (current !== undefined && 'range' in current && current.range !== undefined) {
      return current.range;
    }
    return this.#lastRange(top);
  }

  /** Executes a single interpreter step, returning structured events for the debugger. */
  stepOne(): StepOneResult {
    if (this.#status !== undefined) return { kind: 'ended', status: this.#status };
    this.#waitingInput = false;
    const framesBefore = this.#frames.length;
    let wroteMemory = false;
    let pendingReturn: DebugReturnInfo | undefined;

    if (this.#initTask !== undefined || this.#task !== undefined) {
      wroteMemory = true;
    } else {
      const top = this.#frames[framesBefore - 1] as Frame;
      const instruction = top.code[top.pc];
      if (instruction !== undefined) {
        if (WRITE_OPS.has(instruction.op)) wroteMemory = true;
        if (instruction.op === 'return' && top.fn !== undefined) {
          const val = instruction.value ? this.#values[this.#values.length - 1]?.value : undefined;
          pendingReturn = {
            fn: top.fn,
            type: top.fn.type.returns,
            ...(instruction.value && { value: val }),
          };
        } else if (instruction.op === 'missing_return' && top.fn !== undefined) {
          pendingReturn = { fn: top.fn, type: top.fn.type.returns };
        }
      }
    }

    try {
      this.#execute();
    } catch (error) {
      if (!(error instanceof DiagnosticError)) throw error;
      const { diagnostic } = error;
      return {
        kind: 'diagnostic',
        diagnostic: { ...diagnostic, stack: this.#stack(diagnostic.range as Range) },
        ...(error.block !== undefined && { diagnosticBlock: error.block }),
      };
    }

    if (this.#status !== undefined) return { kind: 'ended', status: this.#status };
    if (this.#waitingInput) return { kind: 'waiting_input' };
    const framesAfter = this.#frames.length;
    const enteredFrame = framesAfter > framesBefore;
    const returned = framesAfter < framesBefore ? pendingReturn : undefined;
    return {
      kind: 'step',
      wroteMemory,
      ...(enteredFrame && { enteredFrame }),
      ...(returned !== undefined && { returned }),
    };
  }

  /**
   * Runs until the step count reaches `pauseAt`, waiting for input, or ending. Returns the
   * exit status once it has ended, undefined while paused. A diagnostic gets the call stack.
   */
  advance(pauseAt: number): number | undefined {
    this.#waitingInput = false;
    try {
      while (this.#status === undefined && !this.#waitingInput && this.#steps.used < pauseAt) {
        this.#execute();
      }
    } catch (error) {
      if (!(error instanceof DiagnosticError)) throw error;
      const { diagnostic } = error;
      throw new DiagnosticError(
        { ...diagnostic, stack: this.#stack(diagnostic.range as Range) },
        error.block,
      );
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

  /** Live heap allocations remaining at normal exit, or undefined when none leak. */
  leaks(): LeakReport | undefined {
    return this.#memory.collectLeaks(this.#limits.leakEntries);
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
    if (this.#initTask !== undefined) {
      const result = this.#initTask.next();
      if (result.done) this.#initTask = undefined;
      return;
    }
    if (this.#task !== undefined) {
      const result = this.#task.next();
      if (result.done) {
        this.#task = undefined;
        this.#push(result.value, this.#taskReturnBytes);
      } else if (result.value === 'wait') {
        this.#waitingInput = true;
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
      case 'null_ptr':
        this.#push(NULL_POINTER, POINTER_SIZE, instruction.range);
        return;
      case 'stdin_ptr':
        this.#push(this.#memory.stdinPointer(), POINTER_SIZE, instruction.range);
        return;
      case 'addr_local': {
        const block = this.#ensureLocalBlock(frame, instruction.slot);
        this.#push(this.#memory.pointerTo(block), POINTER_SIZE, instruction.range);
        return;
      }
      case 'addr_static': {
        const block =
          instruction.slot === -1
            ? (this.#argvBlock as Block)
            : (this.#staticBlocks[instruction.slot] as Block);
        this.#push(this.#memory.pointerTo(block), POINTER_SIZE, instruction.range);
        return;
      }
      case 'addr_string': {
        const block = this.#stringBlocks[instruction.slot] as Block;
        this.#push(this.#memory.pointerTo(block), POINTER_SIZE, instruction.range);
        return;
      }
      case 'addr_func':
        this.#push(this.functionPointer(instruction.fn), POINTER_SIZE, instruction.range);
        return;
      case 'check_addr': {
        const ptr = this.#pointer(this.#values[this.#values.length - 1]?.value);
        this.#memory.checkAccess(ptr, instruction.size, false, instruction.range);
        return;
      }
      case 'step':
        return;
      case 'load': {
        const block = this.#block(frame, instruction.storage, instruction.slot);
        const size = sizeOf(instruction.type);
        const ptr = this.#memory.pointerTo(block);
        let value: RuntimeValue;
        if (isRecord(instruction.type)) {
          if (size > 1) this.#steps.charge(size - 1, instruction.range);
          value = this.#memory.readAggregate(ptr, size, instruction.range);
        } else {
          value = this.#memory.readScalar(ptr, instruction.type, instruction.range);
        }
        this.#sequence(frame, instruction, instruction.range);
        this.#memSequence(frame, instruction.memChecks, block, 0, size, instruction.range);
        this.#push(value, size, instruction.range);
        return;
      }
      case 'load_mem': {
        const ptr = this.#pointer(this.#pop().value);
        const size = sizeOf(instruction.type);
        const block = this.#memory.checkAccess(ptr, size, false, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          Number(ptr.offset),
          size,
          instruction.range,
        );
        let value: RuntimeValue;
        if (isRecord(instruction.type)) {
          if (size > 1) this.#steps.charge(size - 1, instruction.range);
          value = this.#memory.readAggregate(ptr, size, instruction.range);
        } else {
          value = this.#memory.readScalar(ptr, instruction.type, instruction.range);
        }
        this.#push(value, size, instruction.range);
        return;
      }
      case 'store': {
        const value = this.#pop().value;
        const block = this.#block(frame, instruction.storage, instruction.slot);
        const size = sizeOf(instruction.type);
        this.#sequence(frame, instruction, instruction.range);
        this.#memSequence(frame, instruction.memChecks, block, 0, size, instruction.range);
        const ptr = this.#memory.pointerTo(block);
        if (isAggregateValue(value)) {
          if (size > 1) this.#steps.charge(size - 1, instruction.range);
          this.#memory.writeAggregate(ptr, value, instruction.range);
        } else {
          this.#memory.writeScalar(ptr, instruction.type, value, instruction.range);
        }
        this.#push(value, size);
        return;
      }
      case 'store_mem': {
        const value = this.#pop().value;
        const ptr = this.#pointer(this.#pop().value);
        const size = sizeOf(instruction.type);
        const block = this.#memory.checkAccess(ptr, size, true, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          Number(ptr.offset),
          size,
          instruction.range,
        );
        if (isAggregateValue(value)) {
          if (size > 1) this.#steps.charge(size - 1, instruction.range);
          this.#memory.writeAggregate(ptr, value, instruction.range);
        } else {
          this.#memory.writeScalar(ptr, instruction.type, value, instruction.range);
        }
        this.#push(value, size);
        return;
      }
      case 'compound': {
        const right = this.#unboxScalar(this.#pop().value, instruction.range);
        const block = this.#block(frame, instruction.storage, instruction.slot);
        const ptrToBlock = this.#memory.pointerTo(block);
        const leftRaw = this.#memory.readScalar(ptrToBlock, instruction.type, instruction.range);
        this.#sequence(frame, instruction, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          0,
          sizeOf(instruction.type),
          instruction.range,
        );
        let stored: RuntimeValue;
        if (isPointer(instruction.type)) {
          const elemSize = sizeOfBig(instruction.type.target);
          const idx = right as bigint;
          const delta = (instruction.operator === '-' ? -idx : idx) * elemSize;
          stored = this.#memory.pointerAdd(leftRaw as PointerValue, delta, instruction.range);
        } else {
          const left = convertValue(
            this.#unboxScalar(leftRaw, instruction.range),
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
          stored = convertValue(
            computed,
            resultType,
            instruction.type,
            instruction.range,
          ) as ScalarValue;
        }
        this.#memory.writeScalar(ptrToBlock, instruction.type, stored, instruction.range);
        this.#push(stored, sizeOf(instruction.type));
        return;
      }
      case 'compound_mem': {
        const right = this.#unboxScalar(this.#pop().value, instruction.range);
        const ptr = this.#pointer(this.#pop().value);
        const size = sizeOf(instruction.type);
        const block = this.#memory.checkAccess(ptr, size, true, instruction.range);
        const leftRaw = this.#memory.readScalar(ptr, instruction.type, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          Number(ptr.offset),
          size,
          instruction.range,
        );
        let stored: RuntimeValue;
        if (isPointer(instruction.type)) {
          const elemSize = sizeOfBig(instruction.type.target);
          const idx = right as bigint;
          const delta = (instruction.operator === '-' ? -idx : idx) * elemSize;
          stored = this.#memory.pointerAdd(leftRaw as PointerValue, delta, instruction.range);
        } else {
          const left = convertValue(
            this.#unboxScalar(leftRaw, instruction.range),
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
          stored = convertValue(
            computed,
            resultType,
            instruction.type,
            instruction.range,
          ) as ScalarValue;
        }
        this.#memory.writeScalar(ptr, instruction.type, stored, instruction.range);
        this.#push(stored, size);
        return;
      }
      case 'increment': {
        const block = this.#block(frame, instruction.storage, instruction.slot);
        const ptrToBlock = this.#memory.pointerTo(block);
        const old = this.#memory.readScalar(ptrToBlock, instruction.type, instruction.range);
        this.#sequence(frame, instruction, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          0,
          sizeOf(instruction.type),
          instruction.range,
        );
        const stored = this.#stepIncrement(
          old,
          instruction.type,
          instruction.delta,
          instruction.range,
        );
        this.#push(instruction.prefix ? stored : old, sizeOf(instruction.type), instruction.range);
        this.#memory.writeScalar(ptrToBlock, instruction.type, stored, instruction.range);
        return;
      }
      case 'increment_mem': {
        const ptr = this.#pointer(this.#pop().value);
        const size = sizeOf(instruction.type);
        const block = this.#memory.checkAccess(ptr, size, true, instruction.range);
        const old = this.#memory.readScalar(ptr, instruction.type, instruction.range);
        this.#memSequence(
          frame,
          instruction.memChecks,
          block,
          Number(ptr.offset),
          size,
          instruction.range,
        );
        const stored = this.#stepIncrement(
          old,
          instruction.type,
          instruction.delta,
          instruction.range,
        );
        this.#push(instruction.prefix ? stored : old, size);
        this.#memory.writeScalar(ptr, instruction.type, stored, instruction.range);
        return;
      }
      case 'unary': {
        const raw = this.#pop().value;
        if (instruction.operator === '!') {
          this.#push(this.#isTruthy(raw, instruction.range) ? 0n : 1n, sizeOf(INT_TYPE));
          return;
        }
        const operand = this.#unboxScalar(raw, instruction.range);
        if (instruction.operator === '+') {
          this.#push(operand, sizeOf(instruction.type));
        } else if (instruction.operator === '~') {
          if (instruction.type.kind !== 'scalar' && !isEnum(instruction.type)) {
            throw new Error('expected integer');
          }
          const base = integerBase(instruction.type as Parameters<typeof integerBase>[0]);
          const bits = bitsOf(base);
          const inv = ~(operand as bigint);
          const val = isSigned(base) ? BigInt.asIntN(bits, inv) : BigInt.asUintN(bits, inv);
          this.#push(val, sizeOf(instruction.type));
        } else if (isFloating(instruction.type)) {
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
        return;
      }
      case 'binary': {
        const right = this.#unboxScalar(this.#pop().value, instruction.range);
        const left = this.#unboxScalar(this.#pop().value, instruction.range);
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
      case 'ptr_add': {
        const index = this.#unboxScalar(this.#pop().value, instruction.range) as bigint;
        const ptr = this.#pointer(this.#pop().value);
        const delta = (instruction.subtract ? -index : index) * instruction.elemSize;
        this.#push(this.#memory.pointerAdd(ptr, delta, instruction.range), POINTER_SIZE);
        return;
      }
      case 'ptr_add_rev': {
        const ptr = this.#pointer(this.#pop().value);
        const index = this.#unboxScalar(this.#pop().value, instruction.range) as bigint;
        this.#push(
          this.#memory.pointerAdd(ptr, index * instruction.elemSize, instruction.range),
          POINTER_SIZE,
        );
        return;
      }
      case 'ptr_diff': {
        const right = this.#pointer(this.#pop().value);
        const left = this.#pointer(this.#pop().value);
        this.#memory.checkUse(left, instruction.range);
        this.#memory.checkUse(right, instruction.range);
        const diff = (left.address - right.address) / instruction.elemSize;
        this.#push(checkedInteger(diff, PTRDIFF_T_TYPE, instruction.range), POINTER_SIZE);
        return;
      }
      case 'ptr_cmp': {
        const right = this.#pointer(this.#pop().value);
        const left = this.#pointer(this.#pop().value);
        const { operator } = instruction;
        if (operator === '==' || operator === '!=') {
          const eq = left.address === right.address;
          this.#push(operator === '==' ? (eq ? 1n : 0n) : eq ? 0n : 1n, sizeOf(INT_TYPE));
          return;
        }
        this.#memory.checkUse(left, instruction.range);
        this.#memory.checkUse(right, instruction.range);
        let cond = false;
        switch (operator) {
          case '<':
            cond = left.address < right.address;
            break;
          case '<=':
            cond = left.address <= right.address;
            break;
          case '>':
            cond = left.address > right.address;
            break;
          case '>=':
            cond = left.address >= right.address;
            break;
        }
        this.#push(cond ? 1n : 0n, sizeOf(INT_TYPE));
        return;
      }
      case 'member_ptr': {
        const ptr = this.#pointer(this.#pop().value);
        if (instruction.arrow) this.#memory.checkUse(ptr, instruction.range);
        this.#push(
          this.#memory.pointerAdd(ptr, instruction.offset, instruction.range),
          POINTER_SIZE,
        );
        return;
      }
      case 'extract_member': {
        const val = this.#pop().value;
        if (!isAggregateValue(val)) throw new Error('expected aggregate value');
        const size = sizeOf(instruction.type);
        const slice = val.cells.slice(instruction.offset, instruction.offset + size);
        if (isRecord(instruction.type)) {
          this.#push({ kind: 'aggregate', cells: slice }, size, instruction.range);
          return;
        }
        if (instruction.type.kind === 'array') {
          const temp = this.#memory.allocTemp(slice);
          frame.temps.push(temp);
          this.#push(this.#memory.pointerTo(temp), POINTER_SIZE, instruction.range);
          return;
        }
        this.#push(
          decodeScalar(slice, instruction.type, instruction.range),
          size,
          instruction.range,
        );
        return;
      }
      case 'convert': {
        const entry = this.#pop();
        const { from, to, at } = instruction;
        if (isRecord(from) && isRecord(to)) {
          this.#push(entry.value, sizeOf(to), at);
          return;
        }
        if (to.kind === 'scalar' && to.base === 'void') {
          this.#push(undefined, 0);
          return;
        }
        if (from.kind === 'pointer' && to.kind === 'pointer') {
          this.#push(entry.value, POINTER_SIZE, at);
          return;
        }
        if (from.kind === 'pointer' && (to.kind === 'scalar' || isEnum(to))) {
          const ptr = this.#pointer(entry.value);
          if (to.kind === 'scalar' && to.base === '_Bool') {
            this.#push(ptr.address !== 0n ? 1n : 0n, sizeOf(to), at);
          } else {
            this.#push(convertValue(ptr.address, SIZE_T_TYPE, to, at), sizeOf(to), at);
          }
          return;
        }
        if ((from.kind === 'scalar' || isEnum(from)) && to.kind === 'pointer') {
          const val = this.#unboxScalar(entry.value, at);
          if (val === 0n) {
            this.#push(NULL_POINTER, POINTER_SIZE, at);
            return;
          }
          fail('unsupported.construct', at, { construct: 'integer_to_pointer' });
        }
        if (
          from.kind === 'scalar' &&
          to.kind === 'scalar' &&
          from.base === 'unsigned char' &&
          to.base === 'unsigned char'
        ) {
          this.#push(entry.value, sizeOf(to), at);
          return;
        }
        const scalar = this.#unboxScalar(entry.value, at);
        this.#push(convertValue(scalar, from, to, at), sizeOf(to), at);
        return;
      }
      case 'logical': {
        const truth = this.#isTruthy(this.#pop().value, instruction.range);
        if (truth !== (instruction.operator === '&&')) {
          this.#push(truth ? 1n : 0n, sizeOf(INT_TYPE));
          frame.pc = instruction.target;
        } else {
          if (instruction.clears !== undefined) {
            for (const mark of instruction.clears) frame.epochs[mark] = -1;
          }
          if (instruction.memClears !== undefined) {
            for (const mark of instruction.memClears) frame.memSeq.delete(mark);
          }
        }
        return;
      }
      case 'truth':
        this.#push(
          this.#isTruthy(this.#pop().value, this.#lastRange(frame)) ? 1n : 0n,
          sizeOf(INT_TYPE),
        );
        return;
      case 'branch':
        if (!this.#isTruthy(this.#pop().value, instruction.range)) frame.pc = instruction.target;
        return;
      case 'jump':
        frame.pc = instruction.target;
        return;
      case 'switch': {
        const value = this.#unboxScalar(this.#pop().value, instruction.range) as bigint;
        frame.pc = instruction.cases.get(value) ?? instruction.otherwise;
        return;
      }
      case 'pop':
        this.#pop();
        return;
      case 'clear_temps':
        for (const temp of frame.temps) temp.kill();
        frame.temps.length = 0;
        return;
      case 'comma':
        this.#pop();
        if (instruction.memClears !== undefined) {
          for (const mark of instruction.memClears) frame.memSeq.delete(mark);
        }
        return;
      case 'declare': {
        const block = this.#ensureLocalBlock(frame, instruction.slot);
        if (instruction.initKind === 'none') return;
        const totalSize = sizeOf(instruction.type);
        if (instruction.initKind === 'value') {
          const val = this.#pop().value;
          if (isAggregateValue(val)) {
            if (totalSize > 1) this.#steps.charge(totalSize - 1, instruction.range);
            this.#memory.initAggregateValue(block, 0, val);
          } else {
            this.#memory.initScalar(block, 0, instruction.type, val);
          }
          return;
        }
        if (instruction.initKind === 'string') {
          const task = this.#initStringArray(
            block,
            instruction.initBytes as Uint8Array,
            totalSize,
            instruction.range,
          );
          if (!task.next().done) this.#initTask = task;
          return;
        }
        const ops = instruction.initOps ?? [];
        let valueCount = 0;
        for (const op of ops) if (op.kind === 'value') valueCount++;
        const popped = this.#values.splice(this.#values.length - valueCount, valueCount);
        for (const entry of popped) this.#valueBytes -= entry.bytes;
        const task = this.#initAggregate(
          block,
          ops,
          popped.map((e) => e.value),
          totalSize,
          instruction.range,
        );
        if (!task.next().done) this.#initTask = task;
        return;
      }
      case 'leave':
        for (let i = instruction.from; i < instruction.to; i++) {
          frame.blocks[i]?.kill();
          frame.blocks[i] = undefined;
        }
        return;
      case 'call':
        this.#call(instruction);
        return;
      case 'call_indirect':
        this.#callIndirect(instruction);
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
        if (instruction.trackMem) frame.memSeq.clear();
        return;
      case 'exit':
        this.#status = exitStatus(
          this.#unboxScalar(this.#pop().value, this.#lastRange(frame)) as bigint,
        );
        return;
      case 'assert_fail':
        fail('assert.failed', instruction.range, { expression: instruction.expression });
    }
  }

  *#initStringArray(
    block: Block,
    bytes: Uint8Array,
    totalSize: number,
    range: Range,
  ): Generator<void, void, void> {
    for (let pos = 0; pos < totalSize; pos++) {
      if (pos > 0) {
        yield;
        this.#steps.charge(1, range);
      }
      this.#memory.initByte(block, pos, bytes[pos] ?? 0);
    }
  }

  *#initAggregate(
    block: Block,
    ops: readonly InitOp[],
    values: readonly RuntimeValue[],
    totalSize: number,
    range: Range,
  ): Generator<void, void, void> {
    for (let pos = 0; pos < totalSize; pos++) {
      if (pos > 0) {
        yield;
        this.#steps.charge(1, range);
      }
      this.#memory.initByte(block, pos, 0);
    }
    let valIdx = 0;
    for (const op of ops) {
      if (op.kind === 'value') {
        const val = values[valIdx++] as RuntimeValue;
        if (isAggregateValue(val)) {
          this.#memory.initAggregateValue(block, op.byteOffset, val);
        } else {
          this.#memory.initScalar(block, op.byteOffset, op.type, val);
        }
      } else if (op.kind === 'bytes') {
        this.#memory.zeroRange(block, op.byteOffset, op.padSize);
        this.#memory.initBytes(block, op.bytes.subarray(0, op.padSize), op.byteOffset);
      } else {
        this.#memory.zeroRange(block, op.byteOffset, op.size);
      }
    }
  }

  #lastRange(frame: Frame): Range {
    for (let i = frame.pc - 1; i >= 0; i--) {
      const ins = frame.code[i];
      if (ins !== undefined && 'range' in ins && ins.range !== undefined) return ins.range;
    }
    return frame.call;
  }

  #stepIncrement(old: RuntimeValue, type: Type, delta: 1 | -1, range: Range): RuntimeValue {
    if (isPointer(type)) {
      const elemSize = sizeOfBig(type.target);
      return this.#memory.pointerAdd(old as PointerValue, BigInt(delta) * elemSize, range);
    }
    const opType = isInteger(type) ? integerPromote(type) : type;
    const promoted = convertValue(
      this.#unboxScalar(old, range),
      type,
      opType,
      range,
    ) as ScalarValue;
    let nextVal: ScalarValue;
    if (isFloating(opType)) {
      const sum = (promoted as number) + delta;
      nextVal = opType.kind === 'scalar' && opType.base === 'float' ? Math.fround(sum) : sum;
    } else {
      const sum = (promoted as bigint) + BigInt(delta);
      nextVal = checkedInteger(sum, opType, range);
    }
    return convertValue(nextVal, opType, type, range) as ScalarValue;
  }

  #ensureLocalBlock(frame: Frame, slot: number): Block {
    let block = frame.blocks[slot];
    if (block === undefined) {
      block = this.#memory.recreateLocalBlock(frame.templates[slot] as Block);
      frame.blocks[slot] = block;
    }
    return block;
  }

  #block(frame: Frame, storage: 'local' | 'static', slot: number): Block {
    return storage === 'local'
      ? this.#ensureLocalBlock(frame, slot)
      : (this.#staticBlocks[slot] as Block);
  }

  #varName(frame: Frame, storage: 'local' | 'static', slot: number): string {
    return storage === 'local'
      ? ((frame.fn as FunctionSymbol).locals[slot]?.name as string)
      : (this.#program.statics[slot]?.name as string);
  }

  /** Checks a direct variable access against earlier ones of its full expression. */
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
        const block =
          access.storage === 'local' ? frame.blocks[access.slot] : this.#staticBlocks[access.slot];
        fail(
          'ub.unsequenced',
          range,
          { name: this.#varName(frame, access.storage, access.slot) },
          block,
        );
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

  /** Checks an indirect or aliased byte-range access against earlier ones in this full expression. */
  #memSequence(
    frame: Frame,
    checks: Check[] | undefined,
    block: Block,
    start: number,
    size: number,
    range: Range,
  ): void {
    if (checks === undefined) return;
    const end = start + size;
    for (const check of checks) {
      let list = frame.memSeq.get(check.mark);
      if (list === undefined) {
        list = [];
        frame.memSeq.set(check.mark, list);
      }
      for (const entry of list) {
        if (
          entry.blockId === block.id &&
          entry.start < end &&
          start < entry.end &&
          entry.child < check.child &&
          (entry.writes || (check.writes && entry.reads))
        ) {
          fail(
            'ub.unsequenced',
            range,
            block.name !== undefined ? { name: block.name } : {},
            block,
          );
        }
      }
      list.push({
        blockId: block.id,
        start,
        end,
        child: check.child,
        reads: check.reads,
        writes: check.writes,
      });
    }
  }

  #unboxScalar(value: RuntimeValue, range: Range): ScalarValue {
    if (isUnwrittenValue(value)) {
      fail(
        'ub.uninitialized_read',
        range,
        value.name !== undefined ? { name: value.name } : {},
        value.block,
      );
    }
    if (isProvenanceByteValue(value)) return value.value;
    if (typeof value !== 'bigint' && typeof value !== 'number') {
      throw new Error('not a scalar value');
    }
    return value;
  }

  #isTruthy(value: RuntimeValue, range: Range): boolean {
    if (isPointerValue(value)) return value.address !== 0n;
    const scalar = this.#unboxScalar(value, range);
    return typeof scalar === 'bigint' ? scalar !== 0n : scalar !== 0;
  }

  #pointer(value: RuntimeValue): PointerValue {
    if (!isPointerValue(value)) throw new Error('not a pointer value');
    return value;
  }

  #call(call: Instruction & { op: 'call' }): void {
    const { fn } = call;
    const count = call.argTypes.length;
    const entries = this.#values.splice(this.#values.length - count, count);
    for (const entry of entries) this.#valueBytes -= entry.bytes;
    this.#invoke(fn, entries, call.argTypes, call.args, call.range, call.used);
  }

  #callIndirect(call: Instruction & { op: 'call_indirect' }): void {
    const count = call.argTypes.length;
    const entries = this.#values.splice(this.#values.length - count, count);
    for (const entry of entries) this.#valueBytes -= entry.bytes;
    const ptr = this.#pointer(this.#pop().value);
    if (ptr.invalid || ptr.block !== null) fail('ub.invalid_pointer', call.range);
    if (ptr.fn === undefined) fail('ub.null_dereference', call.range);
    if (!compatibleTypes(ptr.fn.type, call.fnType, false, undefined, undefined, true)) {
      fail('ub.incompatible_call', call.range, {
        expected: formatType(call.fnType),
        actual: formatType(ptr.fn.type),
      });
    }
    this.#invoke(ptr.fn, entries, call.argTypes, call.args, call.range, call.used);
  }

  #invoke(
    fn: FunctionSymbol,
    entries: StackEntry[],
    argTypes: Type[],
    argRanges: Range[],
    range: Range,
    used: boolean,
  ): void {
    if (fn.definition === undefined) {
      const args: Argument[] = entries.map((entry, i) => ({
        value: entry.value,
        type: argTypes[i] as Type,
      }));
      this.#library(fn, args, argRanges, range);
      return;
    }
    let compiled = this.#code.get(fn);
    if (compiled === undefined) {
      compiled = compileWithStops(this.#program, fn);
      this.#code.set(fn, compiled);
    }
    // The whole frame is charged at the call, as a native frame is (design/memory.md).
    let localsSize = 0n;
    for (const local of fn.locals) localsSize += sizeOfBig(local.type);
    const totalNeeded = BigInt(FRAME_OVERHEAD) + localsSize;
    if (totalNeeded > BigInt(this.#limits.stack - this.#stackBytes - this.#valueBytes)) {
      fail('limit.stack', range, { limit: this.#limits.stack });
    }
    const bytes = Number(totalNeeded);
    this.#stackBytes += bytes;

    const specs: StackAllocSpec[] = fn.locals.map((local) => ({
      size: sizeOf(local.type),
      align: alignOf(local.type),
      readOnly: isConstType(local.type),
      name: local.name,
      ownerFunction: fn.name,
      createdAt: local.range,
    }));
    const { blocks: templates, previousCursor } = this.#memory.allocFrame(specs);
    const blocks: (Block | undefined)[] = new Array(fn.locals.length).fill(undefined);
    for (let i = 0; i < entries.length; i++) {
      const block = templates[i] as Block;
      const local = fn.locals[i];
      if (local === undefined) throw new Error('missing parameter local');
      const val = (entries[i] as StackEntry).value;
      if (isAggregateValue(val)) {
        const size = sizeOf(local.type);
        if (size > 1) this.#steps.charge(size - 1, range);
        this.#memory.initAggregateValue(block, 0, val);
      } else {
        this.#memory.initScalar(block, 0, local.type, val);
      }
      blocks[i] = block;
    }
    this.#frames.push(
      frame(
        fn,
        range,
        compiled.code,
        compiled.stops,
        templates,
        blocks,
        previousCursor,
        bytes,
        used,
      ),
    );
    if (this.#clockStartSteps === undefined && this.#frames.length === 2) {
      this.#clockStartSteps = this.#steps.used;
    }
  }

  #return(value: RuntimeValue, bytes: number): void {
    const popped = this.#frames.pop() as Frame;
    for (const temp of popped.temps) temp.kill();
    for (const block of popped.blocks) block?.kill();
    this.#memory.restoreStack(popped.previousCursor);
    this.#stackBytes -= popped.bytes;
    this.#push(value, bytes);
  }

  /** A library call: `exit` ends the run, the others run as a task over the next steps. */
  #library(fn: FunctionSymbol, args: Argument[], argRanges: Range[], range: Range): void {
    const name = fn.library?.name as string;
    if (name === 'exit') {
      this.#status = exitStatus(
        this.#unboxScalar((args[0] as Argument).value, argRanges[0] ?? range) as bigint,
      );
      return;
    }
    this.#taskReturnBytes = sizeOf(fn.type.returns);
    this.#task = (LIBRARY[name] as (call: LibraryCall) => Task)({
      args,
      ranges: argRanges,
      range,
      steps: this.#steps,
      memory: this.#memory,
      input: this.#input,
      write: (byte, writeRange) => this.#write(byte, writeRange),
      programSteps: () => this.#steps.used - (this.#clockStartSteps ?? this.#steps.used),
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
  stops: ReadonlyMap<number, Range>,
  templates: Block[],
  blocks: (Block | undefined)[],
  previousCursor: bigint,
  bytes: number,
  used: boolean,
): Frame {
  return {
    fn,
    call,
    code,
    stops,
    pc: 0,
    templates,
    blocks,
    previousCursor,
    bytes,
    used,
    epoch: 0,
    epochs: [],
    children: [],
    memSeq: new Map(),
    temps: [],
  };
}

/** The status Linux reports: the value modulo 256 (design/language.md#supported-by-phase). */
function exitStatus(value: bigint): number {
  return Number(((value % 256n) + 256n) % 256n);
}

function comparison(operator: ArithmeticOperator): boolean {
  return ['==', '!=', '<', '>', '<=', '>='].includes(operator);
}

function checkedInteger(value: bigint, type: Type, range: Range): bigint {
  if (type.kind !== 'scalar' && !isEnum(type)) throw new Error('expected integer');
  const base = integerBase(type as Parameters<typeof integerBase>[0]);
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
    return type.kind === 'scalar' && type.base === 'float' ? Math.fround(res) : res;
  }

  if (type.kind !== 'scalar' && !isEnum(type)) throw new Error('expected integer');
  const l = left as bigint;
  const r = right as bigint;
  const base = integerBase(type as Parameters<typeof integerBase>[0]);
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
