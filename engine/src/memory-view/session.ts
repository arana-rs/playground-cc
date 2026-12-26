// Resumable, line-stepping session for the memory view (design/memory-view.md).
// Shares the same compilation pipeline and step counter as `Run` so limits hit at the same point.
import type { Program } from '../checker';
import { DiagnosticError, type Range } from '../diagnostic';
import { InputStream } from '../input';
import { type DebugFrameView, Interpreter } from '../interpreter';
import { LIMITS, type Limits } from '../limits';
import type { Block } from '../memory';
import { type CompilationTask, createCompilation, cutArgs, type SourceInput } from '../run';
import { SourceFile } from '../source';
import { Steps } from '../steps';
import { buildMemorySnapshot } from './snapshot';
import type { MemoryPauseState, MemoryViewStepResult } from './types';

export interface MemoryViewSessionOptions {
  readonly files: readonly SourceInput[];
  readonly limits?: Readonly<Limits>;
  readonly io?: boolean;
  /** Pre-seeded stdin lines (without trailing `\n`), applied when `io` is true. */
  readonly input?: readonly string[];
  /** Whether EOF was already signaled on stdin, applied when `io` is true. */
  readonly endInput?: boolean;
  readonly targetPause?: number;
  /** Advance from step 0 until the first diagnostic, counting pauses on the way. */
  readonly toDiagnostic?: boolean;
}

type SessionMode =
  | { readonly kind: 'start' }
  | {
      readonly kind: 'step';
      readonly startDepth: number;
      readonly startFile: string;
      readonly startLine: number;
    };

export class MemoryViewSession {
  readonly #files: SourceFile[];
  readonly #limits: Readonly<Limits>;
  readonly #steps: Steps;
  readonly #input = new InputStream();
  #compilation: CompilationTask | undefined;
  #program: Program | undefined;
  #interpreter: Interpreter | undefined;
  #phase: 'loading' | 'running' | 'paused' | 'waiting_input' | 'ended_program' | 'ended' =
    'loading';
  #mode: SessionMode | undefined;
  #lastStopLocation: Range | undefined;
  #skipStopKey: string | undefined;
  #pauseIndex = 0;
  #targetPause: number;
  #toDiagnostic: boolean;
  #lastPauseState: MemoryPauseState = { kind: 'running' };
  #lastDiagnosticBlock: Block | undefined;

  constructor(options: MemoryViewSessionOptions) {
    this.#files = options.files.map((f) => new SourceFile(f.name, f.text));
    this.#limits = options.limits ?? LIMITS;
    this.#steps = new Steps(this.#limits.steps);
    this.#targetPause = Math.max(0, options.targetPause ?? 0);
    this.#toDiagnostic = Boolean(options.toDiagnostic);
    if (!options.io) {
      this.#input.close();
    } else {
      for (const line of options.input ?? []) {
        this.#input.push(`${line}\n`);
      }
      if (options.endInput) this.#input.close();
    }
  }

  get pauseIndex(): number {
    return this.#pauseIndex;
  }

  /** Appends text (with newline included by caller) to `stdin` and resumes if waiting. */
  sendInput(text: string): void {
    this.#input.push(text);
    if (this.#phase === 'waiting_input') this.#phase = 'running';
  }

  /** Signals EOF on `stdin` and resumes if waiting. */
  endInput(): void {
    this.#input.close();
    if (this.#phase === 'waiting_input') this.#phase = 'running';
  }

  /** Ends the program while keeping the session unable to step forward further. */
  kill(): void {
    this.#phase = 'ended_program';
    this.#mode = undefined;
    this.#skipStopKey = undefined;
    this.#lastPauseState = { kind: 'stopped' };
  }

  /** Returns program output written since the last call, as bytes. */
  takeOutput(): Uint8Array {
    return this.#interpreter?.takeOutput() ?? new Uint8Array(0);
  }

  /** Advances compilation or execution by up to `maxSteps` steps until a pause or end. */
  advance(maxSteps: number): MemoryViewStepResult {
    if (this.#phase === 'loading') {
      return this.#advanceLoading(maxSteps);
    }
    if (this.#phase === 'running') {
      return this.#advanceRunning(maxSteps);
    }
    if (this.#phase === 'waiting_input') {
      return { state: 'waiting_input' };
    }
    return {
      state: 'paused',
      ...(this.#lastStopLocation !== undefined && { location: this.#lastStopLocation }),
      memory: buildMemorySnapshot(this.#interpreter, this.#limits, this.#lastDiagnosticBlock),
      pauseState: this.#lastPauseState,
    };
  }

  /** Requests stepping forward to the next line, function entry, or function return. */
  stepForward(): boolean {
    if (this.#phase !== 'paused' || this.#interpreter === undefined) return false;
    const frames = this.#interpreter.debugFrames();
    if (frames.length === 0) return false;
    const location = this.#lastStopLocation ?? this.#interpreter.currentStopLocation(0);
    this.#targetPause = this.#pauseIndex + 1;
    this.#mode = {
      kind: 'step',
      startDepth: frames.length,
      startFile: location?.file ?? '',
      startLine: location?.start.line ?? -1,
    };
    this.#phase = 'running';
    return true;
  }

  #advanceLoading(maxSteps: number): MemoryViewStepResult {
    const startUsed = this.#steps.used;
    try {
      this.#compilation ??= createCompilation(this.#files, this.#steps, this.#limits);
      this.#compilation.setPauseAt(startUsed + maxSteps);
      const result = this.#compilation.generator.next();
      if (!result.done) return { state: 'loading' };
      this.#program = result.value.program;
      this.#interpreter = new Interpreter(
        result.value.program,
        this.#steps,
        this.#limits,
        this.#input,
      );
      this.#mode = { kind: 'start' };
      this.#phase = 'running';
    } catch (error) {
      if (!(error instanceof DiagnosticError)) throw error;
      this.#phase = 'ended';
      return { state: 'ended', diagnostic: cutArgs(error.diagnostic, this.#limits.text) };
    }

    const remaining = maxSteps - (this.#steps.used - startUsed);
    if (remaining <= 0) return { state: 'running' };
    return this.#advanceRunning(remaining);
  }

  #advanceRunning(maxSteps: number): MemoryViewStepResult {
    const interp = this.#interpreter;
    if (interp === undefined) return { state: 'running' };

    const pauseAt = this.#steps.used + maxSteps;
    const iterCap = Math.max(maxSteps, 1);
    let iters = 0;

    while (this.#steps.used < pauseAt && iters < iterCap) {
      iters++;
      const step = interp.stepOne();

      if (step.kind === 'waiting_input') {
        this.#phase = 'waiting_input';
        return { state: 'waiting_input' };
      }

      if (step.kind === 'ended') {
        if (this.#mode?.kind === 'step') this.#pauseIndex++;
        this.#phase = 'ended_program';
        this.#mode = undefined;
        this.#lastStopLocation = undefined;
        this.#skipStopKey = undefined;
        this.#lastDiagnosticBlock = undefined;
        this.#lastPauseState = { kind: 'exit', status: step.status };
        return {
          state: 'paused',
          memory: buildMemorySnapshot(interp, this.#limits),
          pauseState: this.#lastPauseState,
        };
      }

      if (step.kind === 'diagnostic') {
        if (this.#mode?.kind === 'step') this.#pauseIndex++;
        this.#phase = 'ended_program';
        this.#mode = undefined;
        const diagnostic = cutArgs(step.diagnostic, this.#limits.text);
        this.#lastStopLocation = diagnostic.range;
        this.#skipStopKey = undefined;
        this.#lastDiagnosticBlock = step.diagnosticBlock;
        this.#lastPauseState = { kind: 'diagnostic', diagnostic };
        return {
          state: 'paused',
          ...(diagnostic.range !== undefined && { location: diagnostic.range }),
          memory: buildMemorySnapshot(interp, this.#limits, step.diagnosticBlock),
          pauseState: this.#lastPauseState,
        };
      }

      // Never pause in the middle of an aggregate initialization task or library call.
      if (interp.isBusy()) continue;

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

      if (this.#mode?.kind === 'start') {
        if (top.fn === this.#program?.main && stopRange !== undefined) {
          this.#lastStopLocation = stopRange;
          this.#skipStopKey = stopKey;
          if (this.#toDiagnostic || this.#pauseIndex < this.#targetPause) {
            this.#mode = {
              kind: 'step',
              startDepth: depth,
              startFile: stopRange.file,
              startLine: stopRange.start.line,
            };
            continue;
          }
          this.#phase = 'paused';
          this.#mode = undefined;
          this.#lastDiagnosticBlock = undefined;
          this.#lastPauseState = { kind: 'running' };
          return {
            state: 'paused',
            location: stopRange,
            memory: buildMemorySnapshot(interp, this.#limits),
            pauseState: this.#lastPauseState,
          };
        }
        continue;
      }

      if (this.#mode?.kind === 'step') {
        const returned = depth < this.#mode.startDepth;
        const enteredOrLineChanged =
          stopRange !== undefined &&
          (depth > this.#mode.startDepth ||
            stopRange.file !== this.#mode.startFile ||
            stopRange.start.line !== this.#mode.startLine);
        if (returned || enteredOrLineChanged) {
          this.#pauseIndex++;
          const location = stopRange ?? interp.currentStopLocation(0);
          this.#lastStopLocation = location;
          this.#skipStopKey = stopKey;
          if (this.#toDiagnostic || this.#pauseIndex < this.#targetPause) {
            this.#mode = {
              kind: 'step',
              startDepth: depth,
              startFile: location?.file ?? '',
              startLine: location?.start.line ?? -1,
            };
            continue;
          }
          this.#phase = 'paused';
          this.#mode = undefined;
          this.#lastDiagnosticBlock = undefined;
          this.#lastPauseState = { kind: 'running' };
          return {
            state: 'paused',
            ...(location !== undefined && { location }),
            memory: buildMemorySnapshot(interp, this.#limits),
            pauseState: this.#lastPauseState,
          };
        }
      }
    }

    return { state: 'running' };
  }
}
