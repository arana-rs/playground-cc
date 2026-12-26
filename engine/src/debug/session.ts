// Stateful, pausable gdb-style debugger session built over the engine's compilation pipeline
// and step-by-step interpreter (design/debugger.md).
import { compileWithStops } from '../bytecode';
import type { FunctionSymbol, Program } from '../checker';
import { DiagnosticError, type Range } from '../diagnostic';
import { InputStream } from '../input';
import { type DebugFrameView, type DebugReturnInfo, Interpreter } from '../interpreter';
import { LIMITS, type Limits } from '../limits';
import { type Block, isAggregateValue, type RawCell } from '../memory';
import type { MacroDef } from '../preprocessor';
import {
  type CompilationTask,
  createCompilation,
  cutArgs,
  type RunEnd,
  type SourceInput,
} from '../run';
import { SourceFile } from '../source';
import { Steps } from '../steps';
import { isRecord, isScalar, isVoid, pointerType, sizeOf, type Type } from '../types';
import { HELP_TOPICS, type LocationSpec, type ParsedCommand, parseCommand } from './commands';
import {
  activeLocalVariables,
  assignLValue,
  type DebugEvalContext,
  evaluateExpression,
  evaluateLValue,
  frameParameterVariables,
  type HistoryEntry,
  resolvePtype,
} from './expr';
import {
  createEphemeralBlock,
  createPrintBudget,
  cutText,
  examineMemory,
  formatPointerValue,
  formatRuntimeValue,
  formatSliceFromMemory,
  formatValueFromMemory,
  type PrintBudget,
  rawCellsEqual,
} from './format';
import type {
  BacktraceFrame,
  BreakpointInfo,
  DebugAnswer,
  DebugCommandResult,
  DebugError,
  DebugSessionState,
  ExamineSpec,
  ExamineUnit,
  FinishReturnInfo,
  ListLine,
  NamedValue,
  PrintFormat,
} from './types';

interface BreakpointEntry {
  readonly id: number;
  readonly kind: 'breakpoint';
  enabled: boolean;
  readonly file: string;
  readonly line: number;
  readonly range: Range;
  readonly function?: string;
  readonly targetFn?: FunctionSymbol;
}

interface WatchpointEntry {
  readonly id: number;
  readonly kind: 'watchpoint';
  enabled: boolean;
  readonly expr: string;
  readonly isGlobal: boolean;
  readonly tuFile?: string;
  block?: Block;
  offset: bigint;
  size: number;
  type?: Type;
  lastCells: readonly RawCell[];
}

type BreakEntry = BreakpointEntry | WatchpointEntry;

interface DisplayEntry {
  readonly id: number;
  readonly expr: string;
  readonly format?: PrintFormat;
}

interface LineStop {
  readonly file: string;
  readonly line: number;
  readonly range: Range;
  readonly fn: FunctionSymbol;
}

type RunMode =
  | { readonly kind: 'continue' }
  | { readonly kind: 'start' }
  | {
      readonly kind: 'step';
      remaining: number;
      startDepth: number;
      startFile: string;
      startLine: number;
    }
  | {
      readonly kind: 'next';
      remaining: number;
      startDepth: number;
      startFile: string;
      startLine: number;
    }
  | { readonly kind: 'finish'; targetDepth: number };

interface RepeatExamine {
  readonly block: Block;
  readonly offset: bigint;
  readonly spec: ExamineSpec;
}

const REPEATABLE_COMMANDS: ReadonlySet<ParsedCommand['kind']> = new Set([
  'next',
  'step',
  'continue',
  'finish',
  'x',
  'list',
  'up',
  'down',
]);

const LIST_WINDOW = 10;

export interface DebugSessionOptions {
  readonly files: readonly SourceInput[];
  readonly limits?: Readonly<Limits>;
}

export class DebugSession {
  readonly #files: SourceFile[];
  readonly #limits: Readonly<Limits>;
  readonly #sourceLines = new Map<string, readonly string[]>();
  #compilation: CompilationTask | undefined;
  #compiledSteps: Steps;
  #program: Program | undefined;
  #macrosByFile: ReadonlyMap<string, ReadonlyMap<string, MacroDef>> = new Map();
  #defaultFile: string | undefined;
  #beforeRunSteps = 0;
  #lineStops: readonly LineStop[] = [];
  #funcFirstStop = new Map<FunctionSymbol, LineStop>();

  #phase: 'loading' | 'paused' | 'running' | 'waiting_input' | 'ended' = 'loading';
  #end: RunEnd | undefined;

  #input = new InputStream();
  #programSteps: Steps | undefined;
  #interpreter: Interpreter | undefined;
  #bufferedOutput: Uint8Array[] = [];
  #faulted = false;

  #mode: RunMode | undefined;
  #selectedFrame = 0;
  #lastStopLocation: Range | undefined;
  #skipStopKey: string | undefined;
  #lastBpLineKey: string | undefined;
  #lastBpPc = -1;
  #watchCheckPending = false;
  #watchCleanupPending = false;
  #pendingFinishReturn: DebugReturnInfo | undefined;
  #pendingNotices: DebugAnswer[] = [];

  #nextBreakId = 1;
  readonly #breaks: BreakEntry[] = [];
  #nextDisplayId = 1;
  readonly #displays: DisplayEntry[] = [];
  readonly #history: HistoryEntry[] = [];

  #lastCommand: ParsedCommand | undefined;
  #lastExamineSpec: { format: PrintFormat; unit: ExamineUnit } = { format: 'x', unit: 'w' };
  #repeatExamine: RepeatExamine | undefined;

  #listFile: string | undefined;
  #listCenter = 1;
  #listLastStart: number | undefined;
  #listLastEnd: number | undefined;

  constructor(options: DebugSessionOptions) {
    this.#files = options.files.map((f) => new SourceFile(f.name, f.text));
    this.#limits = options.limits ?? LIMITS;
    this.#compiledSteps = new Steps(this.#limits.steps);
    for (const file of this.#files) {
      const lines = file.text
        .split('\n')
        .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
      this.#sourceLines.set(file.name, lines);
    }
    this.#listFile = this.#files[0]?.name;
  }

  /** Appends text to the running program's `stdin`. */
  sendInput(text: string): void {
    this.#input.push(text);
  }

  /** Signals EOF on the running program's `stdin`. */
  endInput(): void {
    this.#input.close();
  }

  /** Returns program output written since the last call, as bytes. */
  takeOutput(): Uint8Array {
    this.#drainOutput();
    if (this.#bufferedOutput.length === 0) return new Uint8Array(0);
    if (this.#bufferedOutput.length === 1) {
      const only = this.#bufferedOutput[0] as Uint8Array;
      this.#bufferedOutput = [];
      return only;
    }
    let total = 0;
    for (const chunk of this.#bufferedOutput) total += chunk.length;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.#bufferedOutput) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this.#bufferedOutput = [];
    return merged;
  }

  #drainOutput(): void {
    const chunk = this.#interpreter?.takeOutput();
    if (chunk !== undefined && chunk.length > 0) {
      this.#bufferedOutput.push(chunk);
    }
  }

  /** Pauses a running or input-waiting program between two steps (Ctrl+C / Worker `stop`). */
  pause(): DebugCommandResult {
    if (this.#phase !== 'running' && this.#phase !== 'waiting_input') {
      return {
        kind: 'paused',
        ...(this.#lastStopLocation !== undefined && { location: this.#lastStopLocation }),
        answers: [],
      };
    }
    this.#phase = 'paused';
    this.#mode = undefined;
    this.#selectedFrame = 0;
    this.#pendingFinishReturn = undefined;
    this.#skipStopKey = this.#currentStopKey();
    const location = this.#interpreter?.currentStopLocation(0);
    this.#lastStopLocation = location;
    if (location !== undefined) {
      this.#listFile = location.file;
      this.#listCenter = location.start.line;
      this.#listLastStart = undefined;
      this.#listLastEnd = undefined;
    }
    const answers: DebugAnswer[] = this.#drainPendingNotices();
    const frame = this.#buildBacktraceFrame(0);
    if (frame !== undefined) {
      answers.push({
        kind: 'stopped',
        reason: 'pause',
        frame,
        ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
      });
    }
    this.#appendDisplays(answers, createPrintBudget(this.#limits));
    return {
      kind: 'paused',
      ...(location !== undefined && { location }),
      answers,
    };
  }

  /** Advances compilation (while loading) or execution (while running) by up to `maxSteps` steps. */
  advance(maxSteps: number): DebugSessionState {
    if (this.#phase === 'ended') {
      return { state: 'ended', end: this.#end as RunEnd };
    }
    if (this.#phase === 'paused') {
      return {
        state: 'paused',
        ...(this.#lastStopLocation !== undefined && { location: this.#lastStopLocation }),
        answers: [],
      };
    }
    if (this.#phase === 'loading') {
      return this.#advanceLoading(maxSteps);
    }
    return this.#advanceRunning(maxSteps);
  }

  #advanceLoading(maxSteps: number): DebugSessionState {
    try {
      this.#compilation ??= createCompilation(this.#files, this.#compiledSteps, this.#limits);
      this.#compilation.setPauseAt(this.#compiledSteps.used + maxSteps);
      const result = this.#compilation.generator.next();
      if (!result.done) return { state: 'loading' };
      this.#program = result.value.program;
      this.#macrosByFile = result.value.macrosByFile;
      this.#defaultFile =
        result.value.program.main.file ??
        result.value.program.main.definition?.declarator.nameRange.file ??
        this.#files[0]?.name;
      this.#listFile = this.#defaultFile;
      this.#beforeRunSteps = result.value.steps.used;
      this.#indexLineStops(result.value.program);
      this.#phase = 'paused';
      this.#lastStopLocation = undefined;
      return { state: 'paused', answers: [] };
    } catch (error) {
      if (!(error instanceof DiagnosticError)) throw error;
      this.#end = {
        reason: 'diagnostic',
        diagnostic: cutArgs(error.diagnostic, this.#limits.text),
      };
      this.#phase = 'ended';
      return { state: 'ended', end: this.#end };
    }
  }

  #indexLineStops(program: Program): void {
    const stops: LineStop[] = [];
    for (const fn of program.allFunctions) {
      if (fn.definition === undefined) continue;
      const compiled = compileWithStops(program, fn);
      let first: LineStop | undefined;
      for (const entry of compiled.lineStarts) {
        const stop: LineStop = {
          file: entry.range.file,
          line: entry.range.start.line,
          range: entry.range,
          fn,
        };
        stops.push(stop);
        first ??= stop;
      }
      if (first !== undefined) this.#funcFirstStop.set(fn, first);
    }
    stops.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.range.start.column - b.range.start.column,
    );
    this.#lineStops = stops;
  }

  #advanceRunning(maxSteps: number): DebugSessionState {
    const interp = this.#interpreter;
    const steps = this.#programSteps;
    if (interp === undefined || steps === undefined) {
      this.#phase = 'paused';
      return { state: 'paused', answers: [] };
    }

    const pauseAt = steps.used + maxSteps;
    const iterCap = Math.max(maxSteps, 1);
    let iters = 0;

    while (steps.used < pauseAt && iters < iterCap) {
      iters++;
      const step = interp.stepOne();

      if (step.kind === 'waiting_input') {
        this.#phase = 'waiting_input';
        return { state: 'waiting_input' };
      }

      if (step.kind === 'ended') {
        const deleted = this.#drainPendingNotices();
        deleted.push(...this.#cleanupDeadWatchpoints());
        const leaks = interp.leaks();
        this.#drainOutput();
        this.#interpreter = undefined;
        this.#programSteps = undefined;
        this.#faulted = false;
        this.#mode = undefined;
        this.#selectedFrame = 0;
        this.#lastStopLocation = undefined;
        this.#skipStopKey = undefined;
        this.#lastBpLineKey = undefined;
        this.#pendingFinishReturn = undefined;
        this.#watchCheckPending = false;
        this.#watchCleanupPending = false;
        this.#phase = 'paused';
        const answers: DebugAnswer[] = [
          ...deleted,
          {
            kind: 'program_exited',
            status: step.status,
            ...(leaks !== undefined && { leaks }),
          },
        ];
        return { state: 'paused', answers };
      }

      if (step.kind === 'diagnostic') {
        this.#faulted = true;
        this.#mode = undefined;
        this.#selectedFrame = 0;
        this.#pendingFinishReturn = undefined;
        this.#watchCheckPending = false;
        this.#watchCleanupPending = false;
        this.#phase = 'paused';
        const diagnostic = cutArgs(step.diagnostic, this.#limits.text);
        const location = diagnostic.range;
        this.#lastStopLocation = location;
        if (location !== undefined) {
          this.#listFile = location.file;
          this.#listCenter = location.start.line;
          this.#listLastStart = undefined;
          this.#listLastEnd = undefined;
        }
        const frame = this.#buildBacktraceFrame(0, location);
        const answers: DebugAnswer[] = [
          ...this.#drainPendingNotices(),
          {
            kind: 'diagnostic',
            diagnostic,
            ...(frame !== undefined && { frame }),
            ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
          },
        ];
        this.#appendDisplays(answers, createPrintBudget(this.#limits));
        return {
          state: 'paused',
          ...(location !== undefined && { location }),
          answers,
        };
      }

      // `step.kind === 'step'`
      if (step.wroteMemory) this.#watchCheckPending = true;
      if (step.enteredFrame || step.returned !== undefined) this.#watchCleanupPending = true;
      if (this.#mode?.kind === 'finish' && step.returned !== undefined) {
        const depthAfter = interp.debugFrames().length;
        if (depthAfter === this.#mode.targetDepth - 1) {
          this.#pendingFinishReturn = step.returned;
        }
      }

      // Never pause in the middle of an aggregate initialization task or library call.
      if (interp.isBusy()) continue;

      // Check watchpoint scope cleanup and value changes at clean instruction boundaries.
      if (this.#watchCleanupPending || this.#watchCheckPending) {
        this.#pendingNotices.push(...this.#cleanupDeadWatchpoints());
        this.#watchCleanupPending = false;
        if (this.#watchCheckPending) {
          this.#watchCheckPending = false;
          const budget = createPrintBudget(this.#limits);
          const hits = this.#checkWatchpointChanges(budget);
          if (hits.length > 0) {
            const location = interp.currentStopLocation(0);
            this.#pauseAtLocation(location);
            const watchAnswers = [...this.#drainPendingNotices(), ...hits];
            this.#appendDisplays(watchAnswers, budget);
            return {
              state: 'paused',
              ...(location !== undefined && { location }),
              answers: watchAnswers,
            };
          }
        }
      }

      const frames = interp.debugFrames();
      if (frames.length === 0) continue;
      const top = frames[0] as DebugFrameView;
      const depth = frames.length;
      const stopKey = `${depth}:${top.fn.file ?? ''}:${top.fn.name}:${top.pc}`;
      const stopRange = top.stops.get(top.pc);

      if (this.#skipStopKey !== undefined) {
        if (stopKey === this.#skipStopKey) continue;
        this.#skipStopKey = undefined;
      }

      // Track leaving a line where a breakpoint already fired so one line with multiple statements
      // fires once per visit (still re-firing on a loop jumping backward to the same line).
      if (stopRange !== undefined && this.#lastBpLineKey !== undefined) {
        const lineKey = `${depth}:${top.fn.file ?? ''}:${top.fn.name}:${stopRange.file}:${stopRange.start.line}`;
        if (lineKey !== this.#lastBpLineKey || top.pc < this.#lastBpPc) {
          this.#lastBpLineKey = undefined;
          this.#lastBpPc = -1;
        }
      }

      // `start` stops at the very first stop inside `main`.
      if (
        this.#mode?.kind === 'start' &&
        top.fn === this.#program?.main &&
        stopRange !== undefined
      ) {
        this.#pauseAtLocation(stopRange);
        const frame = this.#buildBacktraceFrame(0, stopRange);
        const answers: DebugAnswer[] = this.#drainPendingNotices();
        if (frame !== undefined) {
          answers.push({
            kind: 'stopped',
            reason: 'start',
            frame,
            sourceLine: this.#getSourceLine(stopRange),
          });
        }
        this.#appendDisplays(answers, createPrintBudget(this.#limits));
        return { state: 'paused', location: stopRange, answers };
      }

      // Check enabled line breakpoints.
      if (stopRange !== undefined) {
        const lineKey = `${depth}:${top.fn.file ?? ''}:${top.fn.name}:${stopRange.file}:${stopRange.start.line}`;
        if (lineKey !== this.#lastBpLineKey) {
          const bp = this.#findMatchingBreakpoint(stopRange.file, stopRange.start.line, top.fn);
          if (bp !== undefined) {
            this.#lastBpLineKey = lineKey;
            this.#lastBpPc = top.pc;
            this.#pauseAtLocation(stopRange);
            const frame = this.#buildBacktraceFrame(0, stopRange);
            const answers: DebugAnswer[] = this.#drainPendingNotices();
            if (frame !== undefined) {
              answers.push({
                kind: 'breakpoint_hit',
                id: bp.id,
                frame,
                sourceLine: this.#getSourceLine(stopRange),
              });
            }
            this.#appendDisplays(answers, createPrintBudget(this.#limits));
            return { state: 'paused', location: stopRange, answers };
          }
        }
      }

      // Check active stepping modes (`finish`, `step`, `next`).
      const mode = this.#mode;
      if (mode?.kind === 'finish' && depth < mode.targetDepth) {
        const location = interp.currentStopLocation(0);
        const retInfo = this.#pendingFinishReturn;
        this.#pauseAtLocation(location);
        const budget = createPrintBudget(this.#limits);
        const frame = this.#buildBacktraceFrame(0, location);
        const answers: DebugAnswer[] = this.#drainPendingNotices();
        let returnInfo: FinishReturnInfo | undefined;
        if (retInfo !== undefined) {
          if (isVoid(retInfo.type)) {
            returnInfo = { fn: cutText(retInfo.fn.name, this.#limits.text) };
          } else {
            const formatted = formatRuntimeValue(
              retInfo.value,
              retInfo.type,
              interp.memory,
              budget,
              this.#limits,
            );
            const historyIndex = this.#recordHistoryFromRuntime(
              retInfo.type,
              retInfo.value,
              formatted.value,
              formatted.truncated,
            );
            returnInfo = {
              fn: cutText(retInfo.fn.name, this.#limits.text),
              ...(historyIndex !== undefined && { historyIndex }),
              value: formatted.value,
              ...(formatted.truncated && { truncated: true }),
            };
          }
        }
        if (frame !== undefined) {
          answers.push({
            kind: 'stopped',
            reason: 'finish',
            frame,
            ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
            ...(returnInfo !== undefined && { returnInfo }),
          });
        }
        this.#appendDisplays(answers, budget);
        return {
          state: 'paused',
          ...(location !== undefined && { location }),
          answers,
        };
      }

      if (mode?.kind === 'step') {
        const returned = depth < mode.startDepth;
        const enteredOrLineChanged =
          stopRange !== undefined &&
          (depth > mode.startDepth ||
            stopRange.file !== mode.startFile ||
            stopRange.start.line !== mode.startLine);
        if (returned || enteredOrLineChanged) {
          mode.remaining--;
          const location = stopRange ?? interp.currentStopLocation(0);
          if (mode.remaining <= 0) {
            this.#pauseAtLocation(location);
            const frame = this.#buildBacktraceFrame(0, location);
            const answers: DebugAnswer[] = this.#drainPendingNotices();
            if (frame !== undefined) {
              answers.push({
                kind: 'stopped',
                reason: 'step',
                frame,
                ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
              });
            }
            this.#appendDisplays(answers, createPrintBudget(this.#limits));
            return {
              state: 'paused',
              ...(location !== undefined && { location }),
              answers,
            };
          }
          mode.startDepth = depth;
          mode.startFile = location?.file ?? mode.startFile;
          mode.startLine = location?.start.line ?? mode.startLine;
        }
      }

      if (mode?.kind === 'next') {
        const returned = depth < mode.startDepth;
        const lineChanged =
          depth === mode.startDepth &&
          stopRange !== undefined &&
          (stopRange.file !== mode.startFile || stopRange.start.line !== mode.startLine);
        if (returned || lineChanged) {
          mode.remaining--;
          const location = stopRange ?? interp.currentStopLocation(0);
          if (mode.remaining <= 0) {
            this.#pauseAtLocation(location);
            const frame = this.#buildBacktraceFrame(0, location);
            const answers: DebugAnswer[] = this.#drainPendingNotices();
            if (frame !== undefined) {
              answers.push({
                kind: 'stopped',
                reason: 'next',
                frame,
                ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
              });
            }
            this.#appendDisplays(answers, createPrintBudget(this.#limits));
            return {
              state: 'paused',
              ...(location !== undefined && { location }),
              answers,
            };
          }
          mode.startDepth = depth;
          mode.startFile = location?.file ?? mode.startFile;
          mode.startLine = location?.start.line ?? mode.startLine;
        }
      }
    }

    this.#phase = 'running';
    return { state: 'running' };
  }

  /** Executes one command typed at the `(gdb)` prompt. */
  command(rawText: string): DebugCommandResult {
    const parsed = parseCommand(rawText, this.#limits.text);
    if (!parsed.ok) {
      this.#lastCommand = undefined;
      return this.#pausedResult([{ kind: 'error', error: parsed.error }]);
    }

    let cmd = parsed.command;
    if (cmd.kind === 'empty') {
      if (this.#lastCommand === undefined) return this.#pausedResult([]);
      cmd = this.#lastCommand;
      if (cmd.kind === 'x' && this.#repeatExamine !== undefined) {
        return this.#execRepeatExamine(this.#repeatExamine);
      }
      if (cmd.kind === 'list') {
        return this.#execList({ kind: 'default' });
      }
    } else if (REPEATABLE_COMMANDS.has(cmd.kind)) {
      this.#lastCommand = cmd;
    } else {
      this.#lastCommand = undefined;
    }

    return this.#dispatch(cmd);
  }

  #dispatch(cmd: ParsedCommand): DebugCommandResult {
    switch (cmd.kind) {
      case 'empty':
        return this.#pausedResult([]);
      case 'quit':
        return { kind: 'quit' };
      case 'help':
        return this.#pausedResult([
          cmd.topic !== undefined
            ? { kind: 'help', topic: cmd.topic }
            : { kind: 'help', topics: HELP_TOPICS },
        ]);
      case 'run':
        return this.#startProgram({ kind: 'continue' });
      case 'start':
        return this.#startProgram({ kind: 'start' });
      case 'kill':
        return this.#killProgram();
      case 'continue':
        return this.#resume({ kind: 'continue' });
      case 'step':
        return this.#resumeStep('step', cmd.count);
      case 'next':
        return this.#resumeStep('next', cmd.count);
      case 'finish':
        return this.#resumeFinish();
      case 'break':
        return this.#execBreak(cmd.location);
      case 'watch':
        return this.#execWatch(cmd.expr);
      case 'delete':
        return this.#execDelete(cmd.ids);
      case 'info':
        return this.#execInfo(cmd.subcommand);
      case 'print':
        return this.#execPrint(cmd.expr, cmd.format);
      case 'display':
        return this.#execDisplay(cmd.expr, cmd.format);
      case 'undisplay':
        return this.#execUndisplay(cmd.ids);
      case 'set':
        return this.#execSet(cmd.target, cmd.value);
      case 'x':
        return this.#execExamine(cmd.spec, cmd.expr);
      case 'ptype':
        return this.#execPtype(cmd.expr);
      case 'backtrace':
        return this.#execBacktrace(cmd.count);
      case 'frame':
        return this.#execFrame(cmd.index);
      case 'up':
        return this.#execRelativeFrame(cmd.count);
      case 'down':
        return this.#execRelativeFrame(-cmd.count);
      case 'list':
        return this.#execList(cmd.spec);
    }
  }

  #startProgram(mode: RunMode): DebugCommandResult {
    if (this.#program === undefined) return this.#errorResult('no_program');
    this.#drainOutput();
    this.#cleanupLocalWatchpoints();
    this.#input = new InputStream();
    this.#programSteps = new Steps(this.#limits.steps);
    this.#programSteps.used = this.#beforeRunSteps;
    this.#interpreter = new Interpreter(
      this.#program,
      this.#programSteps,
      this.#limits,
      this.#input,
    );
    this.#faulted = false;
    this.#selectedFrame = 0;
    this.#lastStopLocation = undefined;
    this.#skipStopKey = undefined;
    this.#lastBpLineKey = undefined;
    this.#lastBpPc = -1;
    this.#pendingFinishReturn = undefined;
    this.#watchCheckPending = false;
    this.#watchCleanupPending = false;
    this.#pendingNotices = [];
    this.#repeatExamine = undefined;
    this.#mode = mode;
    this.#rebindGlobalWatchpoints();
    this.#phase = 'running';
    return { kind: 'running', answers: [{ kind: 'program_starting' }] };
  }

  #killProgram(): DebugCommandResult {
    if (this.#interpreter === undefined) return this.#errorResult('not_running');
    this.#drainOutput();
    this.#cleanupLocalWatchpoints();
    this.#interpreter = undefined;
    this.#programSteps = undefined;
    this.#faulted = false;
    this.#mode = undefined;
    this.#selectedFrame = 0;
    this.#lastStopLocation = undefined;
    this.#skipStopKey = undefined;
    this.#lastBpLineKey = undefined;
    this.#pendingFinishReturn = undefined;
    this.#pendingNotices = [];
    this.#repeatExamine = undefined;
    this.#phase = 'paused';
    return this.#pausedResult([{ kind: 'program_killed' }]);
  }

  #resume(mode: RunMode): DebugCommandResult {
    if (this.#interpreter === undefined) return this.#errorResult('not_running');
    if (this.#faulted) return this.#killProgram();
    this.#mode = mode;
    this.#skipStopKey = this.#currentStopKey();
    this.#selectedFrame = 0;
    this.#phase = 'running';
    return { kind: 'running', answers: [] };
  }

  #resumeStep(kind: 'step' | 'next', count: number): DebugCommandResult {
    if (this.#interpreter === undefined) return this.#errorResult('not_running');
    if (this.#faulted) return this.#killProgram();
    const frames = this.#interpreter.debugFrames();
    const loc = this.#interpreter.currentStopLocation(0);
    return this.#resume({
      kind,
      remaining: count,
      startDepth: frames.length,
      startFile: loc?.file ?? this.#files[0]?.name ?? '',
      startLine: loc?.start.line ?? 1,
    });
  }

  #resumeFinish(): DebugCommandResult {
    if (this.#interpreter === undefined) return this.#errorResult('not_running');
    if (this.#faulted) return this.#killProgram();
    const frames = this.#interpreter.debugFrames();
    const targetDepth = frames.length - this.#selectedFrame;
    if (targetDepth <= 1) return this.#errorResult('cannot_finish_main');
    this.#pendingFinishReturn = undefined;
    return this.#resume({ kind: 'finish', targetDepth });
  }

  #resolveFunction(
    name: string,
    file?: string,
  ): { ok: true; fn: FunctionSymbol } | { ok: false; error: DebugError } {
    const program = this.#program;
    if (program === undefined) return { ok: false, error: { code: 'no_program', args: {} } };
    if (file !== undefined) {
      if (!this.#sourceLines.has(file)) {
        return {
          ok: false,
          error: { code: 'no_source_line', args: { file: cutText(file, this.#limits.text) } },
        };
      }
      const inFile = program.allFunctions.filter(
        (fn) => fn.name === name && fn.definition !== undefined && fn.file === file,
      );
      const matches =
        inFile.length > 0
          ? inFile
          : program.allFunctions.filter(
              (fn) =>
                fn.name === name &&
                fn.definition !== undefined &&
                fn.definition.declarator.nameRange.file === file,
            );
      if (matches.length === 0) {
        return {
          ok: false,
          error: {
            code: 'unknown_function',
            args: { name: cutText(`${file}:${name}`, this.#limits.text) },
          },
        };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          error: {
            code: 'ambiguous_function',
            args: {
              name: cutText(name, this.#limits.text),
              files: cutText(matches.map((fn) => fn.file ?? '').join(', '), this.#limits.text),
            },
          },
        };
      }
      return { ok: true, fn: matches[0] as FunctionSymbol };
    }
    const defined = program.allFunctions.filter(
      (fn) => fn.name === name && fn.definition !== undefined,
    );
    if (defined.length === 0) {
      return {
        ok: false,
        error: { code: 'unknown_function', args: { name: cutText(name, this.#limits.text) } },
      };
    }
    const ext = defined.find((fn) => fn.storage !== 'static');
    if (ext !== undefined) return { ok: true, fn: ext };
    const currentTu = this.#currentTuFile();
    if (currentTu !== undefined) {
      const local = defined.find((fn) => fn.file === currentTu);
      if (local !== undefined) return { ok: true, fn: local };
    }
    const currentFile = this.#currentFile();
    if (currentFile !== undefined) {
      const byRangeFile = defined.find(
        (fn) => fn.definition?.declarator.nameRange.file === currentFile,
      );
      if (byRangeFile !== undefined) return { ok: true, fn: byRangeFile };
    }
    if (defined.length === 1) return { ok: true, fn: defined[0] as FunctionSymbol };
    return {
      ok: false,
      error: {
        code: 'ambiguous_function',
        args: {
          name: cutText(name, this.#limits.text),
          files: cutText(defined.map((fn) => fn.file ?? '').join(', '), this.#limits.text),
        },
      },
    };
  }

  #execBreak(location?: LocationSpec): DebugCommandResult {
    if (this.#program === undefined) return this.#errorResult('no_program');
    let targetStop: LineStop | undefined;
    let fnName: string | undefined;
    let targetFn: FunctionSymbol | undefined;

    if (location === undefined) {
      const current = this.#interpreter?.currentStopLocation(this.#selectedFrame);
      if (current === undefined) return this.#errorResult('not_running');
      targetStop = this.#resolveLineStop(current.file, current.start.line);
    } else if (location.kind === 'function') {
      const resolved = this.#resolveFunction(location.name, location.file);
      if (!resolved.ok) return this.#pausedResult([{ kind: 'error', error: resolved.error }]);
      targetFn = resolved.fn;
      targetStop = this.#funcFirstStop.get(resolved.fn);
      fnName = cutText(resolved.fn.name, this.#limits.text);
    } else {
      const fileName = location.file ?? this.#currentFile();
      if (fileName === undefined || !this.#sourceLines.has(fileName)) {
        return this.#errorResult('no_source_line', {
          file: cutText(fileName ?? '', this.#limits.text),
          line: location.line,
        });
      }
      targetStop = this.#resolveLineStop(fileName, location.line);
      if (targetStop === undefined) {
        return this.#errorResult('no_source_line', {
          file: cutText(fileName, this.#limits.text),
          line: location.line,
        });
      }
    }

    if (targetStop === undefined) {
      return this.#errorResult('no_source_line', {});
    }

    const bp: BreakpointEntry = {
      id: this.#nextBreakId++,
      kind: 'breakpoint',
      enabled: true,
      file: targetStop.file,
      line: targetStop.line,
      range: targetStop.range,
      ...(fnName !== undefined && { function: fnName }),
      ...(targetFn !== undefined && { targetFn }),
    };
    this.#breaks.push(bp);
    return this.#pausedResult([
      {
        kind: 'breakpoint_set',
        id: bp.id,
        kindTag: 'breakpoint',
        range: bp.range,
      },
    ]);
  }

  #execWatch(expr: string): DebugCommandResult {
    const ctx = this.#evalContext();
    if (ctx === undefined || ctx.interpreter === undefined) {
      return this.#errorResult('not_running');
    }
    const lvRes = evaluateLValue(expr, ctx);
    if (!lvRes.ok) return this.#pausedResult([{ kind: 'error', error: lvRes.error }]);
    const lv = lvRes.value;
    if (!isScalar(lv.type)) {
      return this.#errorResult('not_scalar_watch', {});
    }
    const size = sizeOf(lv.type);
    const cells = ctx.interpreter.memory.readBytesChecked(lv.block, lv.offset, size);
    if (cells === undefined) {
      return this.#errorResult('memory_out_of_bounds', {
        size: lv.block.size,
        offset: Number(lv.offset),
      });
    }
    const tuFile = this.#currentTuFile();
    const wp: WatchpointEntry = {
      id: this.#nextBreakId++,
      kind: 'watchpoint',
      enabled: true,
      expr,
      isGlobal: lv.kind === 'global',
      ...(tuFile !== undefined && { tuFile }),
      block: lv.block,
      offset: lv.offset,
      size,
      type: lv.type,
      lastCells: cells,
    };
    this.#breaks.push(wp);
    return this.#pausedResult([
      {
        kind: 'breakpoint_set',
        id: wp.id,
        kindTag: 'watchpoint',
        expr: cutText(expr, this.#limits.text),
      },
    ]);
  }

  #execDelete(ids?: readonly number[]): DebugCommandResult {
    if (ids === undefined) {
      const removed = this.#breaks.map((b) => b.id);
      this.#breaks.length = 0;
      return this.#pausedResult([{ kind: 'deleted', ids: removed }]);
    }
    const answers: DebugAnswer[] = [];
    const deleted: number[] = [];
    for (const id of ids) {
      const idx = this.#breaks.findIndex((b) => b.id === id);
      if (idx === -1) {
        answers.push({ kind: 'error', error: { code: 'no_breakpoint', args: { id } } });
      } else {
        this.#breaks.splice(idx, 1);
        deleted.push(id);
      }
    }
    if (deleted.length > 0) answers.push({ kind: 'deleted', ids: deleted });
    return this.#pausedResult(answers);
  }

  #execInfo(sub: 'breakpoints' | 'locals' | 'args'): DebugCommandResult {
    if (sub === 'breakpoints') {
      const items: BreakpointInfo[] = this.#breaks.map((b) =>
        b.kind === 'breakpoint'
          ? {
              id: b.id,
              kind: 'breakpoint',
              enabled: b.enabled,
              range: b.range,
              ...(b.function !== undefined && { function: b.function }),
            }
          : {
              id: b.id,
              kind: 'watchpoint',
              enabled: b.enabled,
              expr: cutText(b.expr, this.#limits.text),
            },
      );
      return this.#pausedResult([{ kind: 'breakpoints', items }]);
    }

    const interp = this.#interpreter;
    const program = this.#program;
    if (interp === undefined || program === undefined) return this.#errorResult('not_running');
    const frames = interp.debugFrames();
    const frame = frames[this.#selectedFrame];
    if (frame === undefined) return this.#errorResult('no_frame', {});
    const loc = interp.currentStopLocation(this.#selectedFrame);
    const vars =
      sub === 'args'
        ? frameParameterVariables(frame)
        : activeLocalVariables(program, frame, loc?.file, loc?.start);

    const budget = createPrintBudget(this.#limits);
    const entries: NamedValue[] = [];
    let truncated = false;
    for (const sym of vars) {
      if (budget.remaining <= 0) {
        truncated = true;
        break;
      }
      const block =
        sym.storage === 'static' ? interp.staticBlock(sym.slot) : frame.blocks[sym.slot];
      if (block === undefined || !block.alive) continue;
      const formatted = formatValueFromMemory(
        block,
        0n,
        sym.type,
        interp.memory,
        budget,
        this.#limits,
      );
      if (formatted.value.kind === 'truncated') {
        truncated = true;
        break;
      }
      entries.push({
        name: cutText(sym.name, this.#limits.text),
        value: formatted.value,
        ...(formatted.truncated && { truncated: true }),
      });
      if (formatted.truncated) {
        truncated = true;
        break;
      }
    }
    return this.#pausedResult([
      {
        kind: sub,
        entries,
        ...(truncated && { truncated: true }),
      },
    ]);
  }

  #execPrint(expr: string, format?: PrintFormat): DebugCommandResult {
    const ctx = this.#evalContext();
    if (ctx === undefined) return this.#errorResult('no_program');
    const res = evaluateExpression(expr, ctx);
    if (!res.ok) return this.#pausedResult([{ kind: 'error', error: res.error }]);
    const budget = createPrintBudget(this.#limits);
    const formatted = this.#formatEvalResult(res.value, budget, format);
    if (
      formatted.error !== undefined &&
      (formatted.value.kind === 'void' ||
        (formatted.value.kind === 'array' && formatted.value.elements.length === 0))
    ) {
      return this.#pausedResult([{ kind: 'error', error: formatted.error }]);
    }
    const historyIndex = this.#recordHistoryFromEval(res.value, formatted.truncated);
    const answers: DebugAnswer[] = [
      {
        kind: 'value',
        ...(historyIndex !== undefined && { historyIndex }),
        value: formatted.value,
        ...(formatted.truncated && { truncated: true }),
      },
    ];
    if (formatted.error !== undefined) {
      answers.push({ kind: 'error', error: formatted.error });
    }
    return this.#pausedResult(answers);
  }

  #execDisplay(expr: string, format?: PrintFormat): DebugCommandResult {
    const entry: DisplayEntry = {
      id: this.#nextDisplayId++,
      expr,
      ...(format !== undefined && { format }),
    };
    this.#displays.push(entry);
    const answer = this.#evaluateDisplay(entry, createPrintBudget(this.#limits));
    return this.#pausedResult([
      {
        kind: 'display_set',
        id: entry.id,
        expr: cutText(entry.expr, this.#limits.text),
        ...(answer.value !== undefined && { value: answer.value }),
        ...(answer.error !== undefined && { error: answer.error }),
        ...(answer.truncated && { truncated: true }),
      },
    ]);
  }

  #execUndisplay(ids?: readonly number[]): DebugCommandResult {
    if (ids === undefined) {
      this.#displays.length = 0;
      return this.#pausedResult([{ kind: 'undisplayed' }]);
    }
    const answers: DebugAnswer[] = [];
    for (const id of ids) {
      const idx = this.#displays.findIndex((d) => d.id === id);
      if (idx === -1) {
        answers.push({ kind: 'error', error: { code: 'no_display', args: { id } } });
      } else {
        this.#displays.splice(idx, 1);
        answers.push({ kind: 'undisplayed', id });
      }
    }
    return this.#pausedResult(answers);
  }

  #execSet(target: string, value: string): DebugCommandResult {
    const ctx = this.#evalContext();
    if (ctx === undefined || ctx.interpreter === undefined) {
      return this.#errorResult('not_running');
    }
    const assigned = assignLValue(target, value, ctx);
    if (!assigned.ok) return this.#pausedResult([{ kind: 'error', error: assigned.error }]);
    // Silently sync watchpoints covering the bytes just written so `set var` takes effect cleanly.
    const { lvalue } = assigned.value;
    const writeSize = sizeOf(lvalue.type);
    for (const entry of this.#breaks) {
      if (entry.kind !== 'watchpoint' || entry.block !== lvalue.block) continue;
      if (
        entry.offset < lvalue.offset + BigInt(writeSize) &&
        lvalue.offset < entry.offset + BigInt(entry.size)
      ) {
        const refreshed = ctx.interpreter.memory.readBytesChecked(
          entry.block,
          entry.offset,
          entry.size,
        );
        if (refreshed !== undefined) entry.lastCells = refreshed;
      }
    }
    return this.#pausedResult([]);
  }

  #execExamine(
    raw: { readonly count?: number; readonly format?: PrintFormat; readonly unit?: ExamineUnit },
    expr: string,
  ): DebugCommandResult {
    const ctx = this.#evalContext();
    if (ctx === undefined || ctx.interpreter === undefined) {
      return this.#errorResult('not_running');
    }
    const format = raw.format ?? this.#lastExamineSpec.format;
    const unit = raw.unit ?? (format === 's' || format === 'c' ? 'b' : this.#lastExamineSpec.unit);
    const count = raw.count ?? 1;
    this.#lastExamineSpec = { format, unit };
    const spec: ExamineSpec = { count, format, unit };

    const res = evaluateExpression(expr, ctx);
    if (!res.ok) return this.#pausedResult([{ kind: 'error', error: res.error }]);
    const ev = res.value;
    let ptrBlock: Block | null = null;
    let ptrOffset = 0n;
    let ptrInvalid = false;
    let ptrAddr = 0n;
    let ptrFn: FunctionSymbol | undefined;
    if (ev.type.kind === 'array' && ev.lvalue !== undefined) {
      ptrBlock = ev.lvalue.block;
      ptrOffset = ev.lvalue.offset;
      ptrAddr = ev.lvalue.block.address + ev.lvalue.offset;
    } else if (ev.type.kind === 'function') {
      const ptr =
        ev.value !== undefined && typeof ev.value === 'object' && ev.value.kind === 'pointer'
          ? ev.value
          : undefined;
      if (ptr === undefined) return this.#errorResult('unwritten_value');
      ptrBlock = ptr.block;
      ptrOffset = ptr.offset;
      ptrInvalid = Boolean(ptr.invalid);
      ptrAddr = ptr.address;
      ptrFn = ptr.fn;
    } else if (ev.type.kind === 'pointer') {
      const ptr =
        ev.value !== undefined && typeof ev.value === 'object' && ev.value.kind === 'pointer'
          ? ev.value
          : ev.lvalue !== undefined
            ? (() => {
                const read = ctx.interpreter.memory.readScalarDebug(
                  ev.lvalue.block,
                  ev.lvalue.offset,
                  ev.type,
                );
                return read?.kind === 'value' &&
                  typeof read.value === 'object' &&
                  read.value !== null &&
                  read.value.kind === 'pointer'
                  ? read.value
                  : undefined;
              })()
            : undefined;
      if (ptr === undefined) return this.#errorResult('unwritten_value');
      ptrBlock = ptr.block;
      ptrOffset = ptr.offset;
      ptrInvalid = Boolean(ptr.invalid);
      ptrAddr = ptr.address;
      ptrFn = ptr.fn;
    } else {
      return this.#errorResult('not_pointer', {});
    }

    const pointer = {
      kind: 'pointer' as const,
      block: ptrBlock,
      offset: ptrOffset,
      address: ptrAddr,
      ...(ptrInvalid && { invalid: true }),
      ...(ptrFn !== undefined && { fn: ptrFn }),
    };
    const dumped = examineMemory(
      ctx.interpreter.memory,
      pointer,
      spec,
      createPrintBudget(this.#limits),
      this.#limits,
    );
    if (ptrBlock !== null) {
      this.#repeatExamine = { block: ptrBlock, offset: dumped.nextOffset, spec };
    } else {
      this.#repeatExamine = undefined;
    }
    return this.#pausedResult([
      {
        kind: 'examine',
        lines: dumped.lines,
        ...(dumped.truncated && { truncated: true }),
        ...(dumped.error !== undefined && { error: dumped.error }),
      },
    ]);
  }

  #execRepeatExamine(rep: RepeatExamine): DebugCommandResult {
    const interp = this.#interpreter;
    if (interp === undefined) return this.#errorResult('not_running');
    const pointer = {
      kind: 'pointer' as const,
      block: rep.block,
      offset: rep.offset,
      address: rep.block.address + rep.offset,
    };
    const dumped = examineMemory(
      interp.memory,
      pointer,
      rep.spec,
      createPrintBudget(this.#limits),
      this.#limits,
    );
    this.#repeatExamine = { ...rep, offset: dumped.nextOffset };
    return this.#pausedResult([
      {
        kind: 'examine',
        lines: dumped.lines,
        ...(dumped.truncated && { truncated: true }),
        ...(dumped.error !== undefined && { error: dumped.error }),
      },
    ]);
  }

  #execPtype(expr: string): DebugCommandResult {
    const ctx = this.#evalContext();
    if (ctx === undefined) return this.#errorResult('no_program');
    const res = resolvePtype(expr, ctx);
    if (!res.ok) return this.#pausedResult([{ kind: 'error', error: res.error }]);
    return this.#pausedResult([
      {
        kind: 'ptype',
        typeText: res.value.typeText,
        ...(res.value.body !== undefined && { body: res.value.body }),
        ...(res.value.truncated && { truncated: true }),
      },
    ]);
  }

  #execBacktrace(count?: number): DebugCommandResult {
    const interp = this.#interpreter;
    if (interp === undefined) return this.#errorResult('not_running');
    const views = interp.debugFrames();
    const total = views.length;
    const cap = Math.min(this.#limits.frames, count ?? this.#limits.frames);
    const frames: BacktraceFrame[] = [];
    for (let i = 0; i < total && frames.length < cap; i++) {
      const f = this.#buildBacktraceFrame(i);
      if (f !== undefined) frames.push(f);
    }
    return this.#pausedResult([
      {
        kind: 'backtrace',
        frames,
        total,
        selected: this.#selectedFrame,
      },
    ]);
  }

  #execFrame(index?: number): DebugCommandResult {
    const interp = this.#interpreter;
    if (interp === undefined) return this.#errorResult('not_running');
    const views = interp.debugFrames();
    if (index !== undefined) {
      if (index < 0 || index >= views.length) return this.#errorResult('no_frame', { index });
      this.#selectedFrame = index;
    }
    const frame = this.#buildBacktraceFrame(this.#selectedFrame);
    if (frame === undefined) return this.#errorResult('no_frame', {});
    const loc = frame.range;
    if (loc !== undefined) {
      this.#listFile = loc.file;
      this.#listCenter = loc.start.line;
      this.#listLastStart = undefined;
      this.#listLastEnd = undefined;
    }
    return this.#pausedResult([
      {
        kind: 'frame',
        frame,
        ...(loc !== undefined && { sourceLine: this.#getSourceLine(loc) }),
      },
    ]);
  }

  #execRelativeFrame(delta: number): DebugCommandResult {
    const interp = this.#interpreter;
    if (interp === undefined) return this.#errorResult('not_running');
    const views = interp.debugFrames();
    const next = Math.max(0, Math.min(views.length - 1, this.#selectedFrame + delta));
    if (next === this.#selectedFrame && delta !== 0) {
      return this.#errorResult('no_frame', {});
    }
    return this.#execFrame(next);
  }

  #execList(spec: {
    readonly kind: 'default' | 'prev' | 'location' | 'range';
    readonly location?: LocationSpec;
    readonly start?: number;
    readonly end?: number;
    readonly file?: string;
  }): DebugCommandResult {
    let file = this.#listFile ?? this.#defaultFile ?? this.#files[0]?.name;
    let start = 1;
    let end = 1;

    if (spec.kind === 'location' && spec.location !== undefined) {
      if (spec.location.kind === 'function') {
        const resolved = this.#resolveFunction(spec.location.name, spec.location.file);
        if (!resolved.ok) return this.#pausedResult([{ kind: 'error', error: resolved.error }]);
        const fn = resolved.fn;
        file = (fn.definition as NonNullable<typeof fn.definition>).declarator.nameRange.file;
        const center = (fn.definition as NonNullable<typeof fn.definition>).declarator.nameRange
          .start.line;
        start = Math.max(1, center - 4);
        end = start + LIST_WINDOW - 1;
      } else {
        file = spec.location.file ?? file;
        start = Math.max(1, spec.location.line - 4);
        end = start + LIST_WINDOW - 1;
      }
    } else if (spec.kind === 'range') {
      file = spec.file ?? file;
      start = Math.max(1, spec.start ?? 1);
      end = Math.max(start, spec.end ?? start);
    } else if (spec.kind === 'prev') {
      const anchor = this.#listLastStart ?? this.#listCenter;
      end = Math.max(1, anchor - 1);
      start = Math.max(1, end - LIST_WINDOW + 1);
    } else if (this.#listLastEnd !== undefined) {
      start = this.#listLastEnd + 1;
      end = start + LIST_WINDOW - 1;
    } else {
      start = Math.max(1, this.#listCenter - 4);
      end = start + LIST_WINDOW - 1;
    }

    if (file === undefined) return this.#errorResult('no_source_line', {});
    const allLines = this.#sourceLines.get(file);
    if (allLines === undefined) {
      return this.#errorResult('no_source_line', { file: cutText(file, this.#limits.text) });
    }
    const clampedStart = Math.max(1, Math.min(start, allLines.length));
    const clampedEnd = Math.min(allLines.length, end);
    const activeLoc = this.#interpreter?.currentStopLocation(this.#selectedFrame);
    const lines: ListLine[] = [];
    if (start <= allLines.length) {
      for (let lineNum = clampedStart; lineNum <= clampedEnd; lineNum++) {
        const text = cutText(allLines[lineNum - 1] ?? '', this.#limits.text);
        const current = activeLoc?.file === file && activeLoc.start.line === lineNum;
        lines.push({
          line: lineNum,
          text,
          ...(current && { current: true }),
        });
      }
    }
    this.#listFile = file;
    this.#listLastStart = clampedStart;
    this.#listLastEnd = clampedEnd;
    return this.#pausedResult([{ kind: 'list', lines }]);
  }

  #currentTuFile(): string | undefined {
    if (this.#interpreter !== undefined) {
      return this.#interpreter.debugFrames()[this.#selectedFrame]?.fn.file ?? this.#defaultFile;
    }
    if (this.#listFile !== undefined && this.#macrosByFile.has(this.#listFile)) {
      return this.#listFile;
    }
    return this.#defaultFile;
  }

  #evalContext(overrideTuFile?: string): DebugEvalContext | undefined {
    if (this.#program === undefined) return undefined;
    const tuFile = overrideTuFile ?? this.#currentTuFile();
    return {
      program: this.#program,
      ...(this.#interpreter !== undefined && { interpreter: this.#interpreter }),
      frameIndex: this.#selectedFrame,
      ...(tuFile !== undefined && { tuFile }),
      history: this.#history,
      macros: (tuFile !== undefined ? this.#macrosByFile.get(tuFile) : undefined) ?? new Map(),
      limits: this.#limits,
    };
  }

  #formatEvalResult(
    ev: ReturnType<typeof evaluateExpression> extends infer R
      ? R extends { ok: true; value: infer V }
        ? V
        : never
      : never,
    budget: PrintBudget,
    format?: PrintFormat,
  ): {
    value: ReturnType<typeof formatRuntimeValue>['value'];
    truncated: boolean;
    error?: DebugError;
  } {
    const memory = this.#interpreter?.memory;
    if (ev.type.kind === 'function') {
      const ptr =
        ev.value !== undefined && typeof ev.value === 'object' && ev.value.kind === 'pointer'
          ? ev.value
          : undefined;
      if (ptr === undefined) {
        if (budget.remaining <= 0) return { value: { kind: 'truncated' }, truncated: true };
        budget.remaining--;
        return { value: { kind: 'unwritten' }, truncated: false };
      }
      const dummyMem = (memory ?? new InterpreterMemoryFallback()) as NonNullable<typeof memory>;
      return formatPointerValue(ptr, pointerType(ev.type), dummyMem, budget, this.#limits, format);
    }
    if (ev.unwritten) {
      if (budget.remaining <= 0) return { value: { kind: 'truncated' }, truncated: true };
      budget.remaining--;
      return { value: { kind: 'unwritten' }, truncated: false };
    }
    if (ev.isSlice !== undefined) {
      if (memory === undefined) {
        return {
          value: { kind: 'array', elements: [] },
          truncated: false,
          error: { code: 'not_running', args: {} },
        };
      }
      return formatSliceFromMemory(
        ev.isSlice.block,
        ev.isSlice.offset,
        ev.isSlice.elementType,
        ev.isSlice.count,
        memory,
        budget,
        this.#limits,
        format,
      );
    }
    if (ev.lvalue !== undefined) {
      const dummyMem = memory ?? new InterpreterMemoryFallback();
      return formatValueFromMemory(
        ev.lvalue.block,
        ev.lvalue.offset,
        ev.type,
        dummyMem as NonNullable<typeof memory>,
        budget,
        this.#limits,
        format,
      );
    }
    if (memory === undefined) {
      return formatRuntimeValue(
        ev.value,
        ev.type,
        new InterpreterMemoryFallback() as NonNullable<typeof memory>,
        budget,
        this.#limits,
        format,
      );
    }
    return formatRuntimeValue(ev.value, ev.type, memory, budget, this.#limits, format);
  }

  #recordHistoryFromEval(
    ev: ReturnType<typeof evaluateExpression> extends infer R
      ? R extends { ok: true; value: infer V }
        ? V
        : never
      : never,
    truncated: boolean,
  ): number | undefined {
    if (isVoid(ev.type)) return undefined;
    const index = this.#history.length + 1;
    if (truncated) {
      this.#history.push({ index, type: ev.type, truncated: true });
      return index;
    }
    if (ev.unwritten) {
      this.#history.push({ index, type: ev.type, truncated: false, unwritten: true });
      return index;
    }
    if (ev.isSlice !== undefined) {
      const total = sizeOf(ev.isSlice.elementType) * Number(ev.isSlice.count);
      const cells = this.#readCellsSafe(ev.isSlice.block, ev.isSlice.offset, total);
      this.#history.push({
        index,
        type: ev.type,
        truncated: false,
        ...(cells !== undefined && { cells }),
      });
      return index;
    }
    if (ev.lvalue !== undefined) {
      if (isRecord(ev.type) || ev.type.kind === 'array') {
        const cells = this.#readCellsSafe(ev.lvalue.block, ev.lvalue.offset, sizeOf(ev.type));
        this.#history.push({
          index,
          type: ev.type,
          truncated: false,
          ...(cells !== undefined && { cells }),
        });
        return index;
      }
      const read = this.#interpreter?.memory.readScalarDebug(
        ev.lvalue.block,
        ev.lvalue.offset,
        ev.type,
      );
      if (read?.kind === 'unwritten') {
        this.#history.push({ index, type: ev.type, truncated: false, unwritten: true });
      } else {
        this.#history.push({ index, type: ev.type, truncated: false, value: read?.value });
      }
      return index;
    }
    this.#history.push({ index, type: ev.type, truncated: false, value: ev.value });
    return index;
  }

  #recordHistoryFromRuntime(
    type: Type,
    value: unknown,
    formattedValue: { readonly kind: string },
    truncated: boolean,
  ): number | undefined {
    if (isVoid(type)) return undefined;
    const index = this.#history.length + 1;
    if (truncated) {
      this.#history.push({ index, type, truncated: true });
      return index;
    }
    if (formattedValue.kind === 'unwritten') {
      this.#history.push({ index, type, truncated: false, unwritten: true });
      return index;
    }
    if (isAggregateValue(value as HistoryEntry['value'])) {
      this.#history.push({
        index,
        type,
        truncated: false,
        cells: (value as { cells: readonly RawCell[] }).cells,
      });
      return index;
    }
    this.#history.push({ index, type, truncated: false, value: value as HistoryEntry['value'] });
    return index;
  }

  #readCellsSafe(block: Block, offset: bigint, length: number): readonly RawCell[] | undefined {
    if (!block.alive || length < 0 || offset < 0n || offset + BigInt(length) > BigInt(block.size)) {
      return undefined;
    }
    const start = Number(offset);
    const out: RawCell[] = new Array(length);
    for (let i = 0; i < length; i++) out[i] = block.readRaw(start + i);
    return out;
  }

  #evaluateDisplay(
    entry: DisplayEntry,
    budget: PrintBudget,
  ): Extract<DebugAnswer, { kind: 'display_value' }> {
    const ctx = this.#evalContext();
    const exprLabel = cutText(entry.expr, this.#limits.text);
    if (ctx === undefined) {
      return {
        kind: 'display_value',
        id: entry.id,
        expr: exprLabel,
        error: { code: 'no_program', args: {} },
      };
    }
    const res = evaluateExpression(entry.expr, ctx);
    if (!res.ok) {
      return { kind: 'display_value', id: entry.id, expr: exprLabel, error: res.error };
    }
    const formatted = this.#formatEvalResult(res.value, budget, entry.format);
    return {
      kind: 'display_value',
      id: entry.id,
      expr: exprLabel,
      value: formatted.value,
      ...(formatted.truncated && { truncated: true }),
      ...(formatted.error !== undefined && { error: formatted.error }),
    };
  }

  #appendDisplays(answers: DebugAnswer[], budget: PrintBudget): void {
    for (const entry of this.#displays) {
      answers.push(this.#evaluateDisplay(entry, budget));
    }
  }

  #drainPendingNotices(): DebugAnswer[] {
    if (this.#pendingNotices.length === 0) return [];
    const out = this.#pendingNotices;
    this.#pendingNotices = [];
    return out;
  }

  #cleanupDeadWatchpoints(): DebugAnswer[] {
    const deleted: DebugAnswer[] = [];
    for (let i = this.#breaks.length - 1; i >= 0; i--) {
      const entry = this.#breaks[i] as BreakEntry;
      if (entry.kind !== 'watchpoint') continue;
      if (entry.block === undefined || !entry.block.alive) {
        this.#breaks.splice(i, 1);
        deleted.push({ kind: 'watchpoint_deleted', id: entry.id, reason: 'scope_left' });
      }
    }
    return deleted.reverse();
  }

  #cleanupLocalWatchpoints(): void {
    for (let i = this.#breaks.length - 1; i >= 0; i--) {
      const entry = this.#breaks[i] as BreakEntry;
      if (entry.kind === 'watchpoint' && !entry.isGlobal) {
        this.#breaks.splice(i, 1);
      } else if (entry.kind === 'watchpoint' && entry.isGlobal) {
        entry.block = undefined;
      }
    }
  }

  #rebindGlobalWatchpoints(): void {
    if (this.#program === undefined || this.#interpreter === undefined) return;
    for (let i = this.#breaks.length - 1; i >= 0; i--) {
      const entry = this.#breaks[i] as BreakEntry;
      if (entry.kind !== 'watchpoint' || !entry.isGlobal) continue;
      const ctx = this.#evalContext(entry.tuFile);
      if (ctx === undefined || ctx.interpreter === undefined) return;
      const lv = evaluateLValue(entry.expr, ctx);
      if (!lv.ok || !isScalar(lv.value.type)) {
        this.#breaks.splice(i, 1);
        continue;
      }
      const size = sizeOf(lv.value.type);
      const cells = ctx.interpreter.memory.readBytesChecked(lv.value.block, lv.value.offset, size);
      if (cells === undefined) {
        this.#breaks.splice(i, 1);
        continue;
      }
      entry.block = lv.value.block;
      entry.offset = lv.value.offset;
      entry.size = size;
      entry.type = lv.value.type;
      entry.lastCells = cells;
    }
  }

  #checkWatchpointChanges(budget: PrintBudget): DebugAnswer[] {
    const interp = this.#interpreter;
    if (interp === undefined) return [];
    const hits: DebugAnswer[] = [];
    const location = interp.currentStopLocation(0);
    const frame = this.#buildBacktraceFrame(0, location);
    for (const entry of this.#breaks) {
      if (entry.kind !== 'watchpoint' || !entry.enabled) continue;
      if (entry.block === undefined || entry.type === undefined || !entry.block.alive) continue;
      const cells = interp.memory.readBytesChecked(entry.block, entry.offset, entry.size);
      if (cells === undefined) continue;
      if (rawCellsEqual(cells, entry.lastCells)) continue;
      const oldBlock = createEphemeralBlock(entry.lastCells, entry.block.address);
      const oldRes = formatValueFromMemory(
        oldBlock,
        0n,
        entry.type,
        interp.memory,
        budget,
        this.#limits,
      );
      const newRes = formatValueFromMemory(
        entry.block,
        entry.offset,
        entry.type,
        interp.memory,
        budget,
        this.#limits,
      );
      entry.lastCells = cells;
      if (frame !== undefined) {
        hits.push({
          kind: 'watchpoint_hit',
          id: entry.id,
          expr: cutText(entry.expr, this.#limits.text),
          oldValue: oldRes.value,
          newValue: newRes.value,
          frame,
          ...(location !== undefined && { sourceLine: this.#getSourceLine(location) }),
          ...((oldRes.truncated || newRes.truncated) && { truncated: true }),
        });
      }
    }
    return hits;
  }

  #pauseAtLocation(location?: Range): void {
    this.#phase = 'paused';
    this.#mode = undefined;
    this.#selectedFrame = 0;
    this.#pendingFinishReturn = undefined;
    this.#lastStopLocation = location;
    if (location !== undefined) {
      this.#listFile = location.file;
      this.#listCenter = location.start.line;
      this.#listLastStart = undefined;
      this.#listLastEnd = undefined;
    }
  }

  #currentStopKey(): string | undefined {
    const frames = this.#interpreter?.debugFrames();
    const top = frames?.[0];
    if (frames === undefined || top === undefined) return undefined;
    return `${frames.length}:${top.fn.file ?? ''}:${top.fn.name}:${top.pc}`;
  }

  #currentFile(): string | undefined {
    return (
      this.#interpreter?.currentStopLocation(this.#selectedFrame)?.file ??
      this.#listFile ??
      this.#defaultFile ??
      this.#files[0]?.name
    );
  }

  #resolveLineStop(file: string, line: number): LineStop | undefined {
    let next: LineStop | undefined;
    for (const stop of this.#lineStops) {
      if (stop.file !== file) continue;
      if (stop.line === line) return stop;
      if (stop.line > line) {
        next = stop;
        break;
      }
    }
    return next;
  }

  #findMatchingBreakpoint(
    file: string,
    line: number,
    fn?: FunctionSymbol,
  ): BreakpointEntry | undefined {
    for (const entry of this.#breaks) {
      if (
        entry.kind === 'breakpoint' &&
        entry.enabled &&
        entry.file === file &&
        entry.line === line
      ) {
        if (entry.targetFn !== undefined && fn !== undefined && entry.targetFn !== fn) continue;
        return entry;
      }
    }
    return undefined;
  }

  #buildBacktraceFrame(index: number, overrideRange?: Range): BacktraceFrame | undefined {
    const interp = this.#interpreter;
    if (interp === undefined) return undefined;
    const views = interp.debugFrames();
    const view = views[index];
    if (view === undefined) return undefined;
    const range = overrideRange ?? interp.currentStopLocation(index);
    return {
      index,
      function: cutText(view.fn.name, this.#limits.text),
      ...(range !== undefined && { range }),
    };
  }

  #getSourceLine(range: Range): string {
    const lines = this.#sourceLines.get(range.file);
    const raw = lines?.[range.start.line - 1] ?? '';
    return cutText(raw, this.#limits.text);
  }

  #pausedResult(answers: readonly DebugAnswer[]): DebugCommandResult {
    return {
      kind: 'paused',
      ...(this.#lastStopLocation !== undefined && { location: this.#lastStopLocation }),
      answers,
    };
  }

  #errorResult(
    code: DebugError['code'],
    args: Readonly<Record<string, string | number>> = {},
  ): DebugCommandResult {
    return this.#pausedResult([{ kind: 'error', error: { code, args } }]);
  }
}

/** Minimal read-only memory adapter used when formatting string literals before `run`. */
class InterpreterMemoryFallback {
  readRawChecked(block: Block, offset: bigint): RawCell | undefined {
    if (!block.alive || offset < 0n || offset >= BigInt(block.size)) return undefined;
    return block.readRaw(Number(offset));
  }
}
