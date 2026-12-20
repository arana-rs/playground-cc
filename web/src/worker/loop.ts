// The Worker loop: runs the engine in slices of steps, yielding between them so a `stop` is handled
// before the next slice, and sends the output of each slice as text (design/architecture.md,
// design/debugger.md#messages, design/memory-view.md#messages).
import {
  type DebugAnswer,
  DebugSession,
  LIMITS,
  type MemoryPauseState,
  type MemorySnapshot,
  MemoryViewSession,
  type Range,
  Run,
  type SourceInput,
} from 'engine';
import { ENGINE_INTERNAL, type FromWorker, type RunEnded, type ToWorker } from './protocol';

/** Steps per slice: about 10 ms on the reference (provisional, design/limits.md#worker-tuning). */
export const SLICE_STEPS = 50_000;

const EMPTY_SNAPSHOT: MemorySnapshot = {
  stack: { frames: [], deadLocals: [], moreFrames: 0, moreBlocks: 0 },
  heap: { blocks: [], moreBlocks: 0 },
  staticData: { blocks: [], moreBlocks: 0 },
};

interface ActiveRun {
  kind: 'run';
  runId: number;
  run: Run;
  /** Decodes the output as streaming UTF-8, so a character split across slices arrives whole. */
  decoder: TextDecoder;
  /** Number of `input` and `end_input` messages applied to this run so far. */
  received: number;
  /** True when `run.advance` paused waiting for `stdin` and no slice is scheduled. */
  waiting: boolean;
}

type DebugMode = 'loading' | 'prompt' | 'running';

interface ActiveDebug {
  kind: 'debug';
  runId: number;
  session: DebugSession;
  mode: DebugMode;
  location?: Range;
  /** Decodes the output as streaming UTF-8, reset whenever a fresh program execution starts. */
  decoder: TextDecoder;
  /** Monotonic count of `input` and `end_input` messages applied across the whole session. */
  received: number;
  /** True when `session.advance` paused waiting for `stdin` and no slice is scheduled. */
  waiting: boolean;
  /** Incremented whenever a pending slice is invalidated (e.g., on pause). */
  sliceToken: number;
}

interface ActiveView {
  kind: 'view';
  runId: number;
  files: SourceInput[];
  session: MemoryViewSession;
  mode: 'running' | 'paused';
  io: boolean;
  inputLines: string[];
  inputEnded: boolean;
  decoder: TextDecoder;
  /** UTF-16 code units decoded in the current session run (reset on Step back replay). */
  currentOutputLength: number;
  /** UTF-16 code units already emitted to the UI (monotonic so output is sent once per session). */
  sentOutputLength: number;
  received: number;
  waiting: boolean;
  sliceToken: number;
  /** Completed pause index (never a list of snapshots). */
  pauseIndex: number;
  /** Last completed pause, kept in O(1) so `kill` mid-step keeps its drawing immediately. */
  lastPause?: {
    location?: Range;
    memory: MemorySnapshot;
    outputLength: number;
    canStepBack: boolean;
    state: MemoryPauseState;
  };
}

type Active = ActiveRun | ActiveDebug | ActiveView;

export interface WorkerLoopOptions {
  /** Sends a message to the UI. */
  post: (message: FromWorker) => void;
  /** Runs a task after the messages already waiting, as a new task of the event loop. */
  schedule: (task: () => void) => void;
  /** Reports an exception thrown by the engine, a bug in it. */
  report?: (error: unknown) => void;
  slice?: number;
}

export class WorkerLoop {
  readonly #options: WorkerLoopOptions;
  #active: Active | undefined;

  constructor(options: WorkerLoopOptions) {
    this.#options = options;
  }

  handle(message: ToWorker): void {
    switch (message.type) {
      case 'run':
        this.#startRun(message.runId, message.files);
        return;
      case 'debug':
        this.#startDebug(message.runId, message.files);
        return;
      case 'view':
        this.#startView(message);
        return;
      case 'step': {
        const active = this.#active;
        if (active?.kind !== 'view' || active.runId !== message.runId) return;
        if (active.mode !== 'paused' || active.waiting) return;
        if (message.direction === 'forward') {
          if (active.session.stepForward()) {
            active.mode = 'running';
            this.#scheduleSlice(active);
          }
          return;
        }
        if (active.pauseIndex <= 0) return;
        this.#stepBackView(active, active.pauseIndex - 1);
        return;
      }
      case 'kill': {
        const active = this.#active;
        if (active?.kind !== 'view' || active.runId !== message.runId) return;
        this.#killView(active);
        return;
      }
      case 'command': {
        const active = this.#active;
        if (active?.kind !== 'debug' || active.runId !== message.runId) return;
        if (active.mode !== 'prompt') return;
        this.#command(active, message.text);
        return;
      }
      case 'input': {
        const active = this.#active;
        if (active?.runId !== message.runId) return;
        if (active.kind === 'view') {
          active.received++;
          if (!active.io || active.mode !== 'running' || active.inputEnded) return;
          active.inputLines.push(message.text);
          active.session.sendInput(`${message.text}\n`);
          this.#resumeIfWaiting(active);
          return;
        }
        if (active.kind === 'debug') {
          if (active.mode !== 'running') return;
          active.received++;
          active.session.sendInput(`${message.text}\n`);
        } else {
          active.received++;
          active.run.sendInput(`${message.text}\n`);
        }
        this.#resumeIfWaiting(active);
        return;
      }
      case 'end_input': {
        const active = this.#active;
        if (active?.runId !== message.runId) return;
        if (active.kind === 'view') {
          active.received++;
          if (!active.io || active.mode !== 'running' || active.inputEnded) return;
          active.inputEnded = true;
          active.session.endInput();
          this.#resumeIfWaiting(active);
          return;
        }
        if (active.kind === 'debug') {
          if (active.mode !== 'running') return;
          active.received++;
          active.session.endInput();
        } else {
          active.received++;
          active.run.endInput();
        }
        this.#resumeIfWaiting(active);
        return;
      }
      case 'stop': {
        const active = this.#active;
        // A `stop` that crossed the `ended` of its run or session is dropped.
        if (active?.runId !== message.runId) return;
        if (active.kind === 'debug') {
          this.#stopDebug(active);
        } else if (active.kind === 'view') {
          active.sliceToken++;
          this.#end(active, { reason: 'stopped' });
        } else {
          this.#end(active, { reason: 'stopped' });
        }
        return;
      }
    }
  }

  #resumeIfWaiting(active: Active): void {
    if (!active.waiting) return;
    active.waiting = false;
    this.#scheduleSlice(active);
  }

  #scheduleSlice(active: Active): void {
    if (active.kind === 'debug' || active.kind === 'view') {
      const token = ++active.sliceToken;
      this.#options.schedule(() => {
        if (active.sliceToken === token) this.#slice(active);
      });
      return;
    }
    this.#options.schedule(() => this.#slice(active));
  }

  #startRun(runId: number, files: Extract<ToWorker, { type: 'run' }>['files']): void {
    // A new run replaces any other: its slices stop.
    this.#active = undefined;
    const decoder = new TextDecoder();
    let run: Run;
    try {
      run = new Run({ files, limits: LIMITS });
    } catch (error) {
      this.#options.report?.(error);
      this.#options.post({
        type: 'ended',
        runId,
        reason: 'diagnostic',
        diagnostic: ENGINE_INTERNAL,
      });
      return;
    }
    const active: ActiveRun = { kind: 'run', runId, run, decoder, received: 0, waiting: false };
    this.#active = active;
    this.#options.schedule(() => this.#slice(active));
  }

  #startDebug(runId: number, files: Extract<ToWorker, { type: 'debug' }>['files']): void {
    this.#active = undefined;
    const decoder = new TextDecoder();
    let session: DebugSession;
    try {
      session = new DebugSession({ files, limits: LIMITS });
    } catch (error) {
      this.#options.report?.(error);
      this.#options.post({
        type: 'ended',
        runId,
        reason: 'diagnostic',
        diagnostic: ENGINE_INTERNAL,
      });
      return;
    }
    const active: ActiveDebug = {
      kind: 'debug',
      runId,
      session,
      mode: 'loading',
      decoder,
      received: 0,
      waiting: false,
      sliceToken: 0,
    };
    this.#active = active;
    this.#scheduleSlice(active);
  }

  #startView(message: Extract<ToWorker, { type: 'view' }>): void {
    this.#active = undefined;
    const decoder = new TextDecoder();
    let session: MemoryViewSession;
    try {
      session = new MemoryViewSession({
        files: message.files,
        limits: LIMITS,
        io: message.io,
        input: message.input,
        endInput: message.endInput,
        toDiagnostic: message.toDiagnostic,
      });
    } catch (error) {
      this.#options.report?.(error);
      this.#options.post({
        type: 'ended',
        runId: message.runId,
        reason: 'diagnostic',
        diagnostic: ENGINE_INTERNAL,
      });
      return;
    }
    const active: ActiveView = {
      kind: 'view',
      runId: message.runId,
      files: message.files,
      session,
      mode: 'running',
      io: message.io,
      inputLines: [...message.input],
      inputEnded: message.endInput,
      decoder,
      currentOutputLength: 0,
      sentOutputLength: 0,
      received: 0,
      waiting: false,
      sliceToken: 0,
      pauseIndex: 0,
    };
    this.#active = active;
    this.#scheduleSlice(active);
  }

  #stepBackView(active: ActiveView, targetPause: number): void {
    let session: MemoryViewSession;
    try {
      session = new MemoryViewSession({
        files: active.files,
        limits: LIMITS,
        io: active.io,
        input: active.inputLines,
        endInput: active.inputEnded,
        targetPause,
      });
    } catch (error) {
      this.#options.report?.(error);
      this.#end(active, { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL });
      return;
    }
    active.session = session;
    active.decoder = new TextDecoder();
    active.currentOutputLength = 0;
    active.waiting = false;
    active.mode = 'running';
    this.#scheduleSlice(active);
  }

  #killView(active: ActiveView): void {
    if (
      active.mode === 'paused' &&
      active.lastPause !== undefined &&
      active.lastPause.state.kind !== 'running'
    ) {
      this.#options.post({
        type: 'paused',
        runId: active.runId,
        ...(active.lastPause.location !== undefined && { location: active.lastPause.location }),
        memory: active.lastPause.memory,
        outputLength: active.lastPause.outputLength,
        canStepBack: active.lastPause.canStepBack,
        state: active.lastPause.state,
      });
      return;
    }
    active.sliceToken++;
    active.waiting = false;
    active.mode = 'paused';
    active.session.kill();
    const stoppedPause = {
      ...(active.lastPause?.location !== undefined && { location: active.lastPause.location }),
      memory: active.lastPause?.memory ?? EMPTY_SNAPSHOT,
      outputLength: active.lastPause?.outputLength ?? 0,
      canStepBack: active.pauseIndex > 0,
      state: { kind: 'stopped' } as const,
    };
    active.lastPause = stoppedPause;
    this.#options.post({
      type: 'paused',
      runId: active.runId,
      ...stoppedPause,
    });
  }

  #command(active: ActiveDebug, text: string): void {
    let result: ReturnType<DebugSession['command']>;
    try {
      result = active.session.command(text);
    } catch (error) {
      this.#options.report?.(error);
      this.#end(active, { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL });
      return;
    }
    if (result.kind === 'quit') {
      this.#end(active, { reason: 'stopped' });
      return;
    }
    if (result.kind === 'paused') {
      active.location = result.location;
      this.#answers(active, result.answers);
      this.#prompt(active, result.location);
      return;
    }
    if (result.answers.some((item) => item.kind === 'program_starting')) {
      active.decoder = new TextDecoder();
    }
    this.#answers(active, result.answers);
    active.waiting = false;
    active.mode = 'running';
    this.#scheduleSlice(active);
  }

  #stopDebug(active: ActiveDebug): void {
    if (active.mode === 'loading') {
      this.#end(active, { reason: 'stopped' });
      return;
    }
    if (active.mode === 'prompt') {
      this.#prompt(active, active.location);
      return;
    }
    try {
      this.#output(active, active.decoder.decode(active.session.takeOutput(), { stream: true }));
      const result = active.session.pause();
      active.waiting = false;
      active.sliceToken++;
      if (result.kind === 'quit') {
        this.#end(active, { reason: 'stopped' });
        return;
      }
      if (result.kind === 'paused') {
        active.mode = 'prompt';
        active.location = result.location;
        this.#answers(active, result.answers);
        this.#prompt(active, result.location);
        return;
      }
      // Unexpectedly still running; emit prompt so Stop never hangs.
      active.mode = 'prompt';
      this.#prompt(active, active.location);
    } catch (error) {
      this.#options.report?.(error);
      this.#end(active, { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL });
    }
  }

  #slice(active: Active): void {
    // Stopped, or replaced by another run/session, since this slice was scheduled.
    if (this.#active !== active) return;
    if (active.kind === 'debug') {
      if (active.mode === 'prompt') return;
      this.#sliceDebug(active);
      return;
    }
    if (active.kind === 'view') {
      if (active.mode === 'paused') return;
      this.#sliceView(active);
      return;
    }
    let ended: RunEnded | undefined;
    let waiting = false;
    try {
      const state = active.run.advance(this.#options.slice ?? SLICE_STEPS);
      if (state.state === 'ended') ended = state.end;
      else if (state.state === 'waiting_input') waiting = true;
      // The last slice's output and the flush of an incomplete character go in one message.
      this.#output(active, active.decoder.decode(active.run.takeOutput(), { stream: !ended }));
    } catch (error) {
      this.#options.report?.(error);
      ended = { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL };
      // What the slice wrote before the failure still reaches the console, if it can be taken.
      try {
        this.#output(active, active.decoder.decode(active.run.takeOutput(), { stream: true }));
      } catch {}
    }
    if (ended !== undefined) {
      this.#end(active, ended);
    } else if (waiting) {
      active.waiting = true;
      this.#options.post({ type: 'waiting_input', runId: active.runId, received: active.received });
    } else {
      this.#options.schedule(() => this.#slice(active));
    }
  }

  #sliceDebug(active: ActiveDebug): void {
    let ended: RunEnded | undefined;
    let waiting = false;
    let paused: { location?: Range; answers: readonly DebugAnswer[] } | undefined;
    try {
      const state = active.session.advance(this.#options.slice ?? SLICE_STEPS);
      if (state.state === 'ended') {
        ended = state.end;
      } else if (state.state === 'waiting_input') {
        waiting = true;
      } else if (state.state === 'paused') {
        paused = {
          ...(state.location !== undefined && { location: state.location }),
          answers: state.answers,
        };
      }
      const exited = paused?.answers.some((item) => item.kind === 'program_exited') ?? false;
      this.#output(
        active,
        active.decoder.decode(active.session.takeOutput(), { stream: !ended && !exited }),
      );
    } catch (error) {
      this.#options.report?.(error);
      ended = { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL };
      try {
        this.#output(active, active.decoder.decode(active.session.takeOutput(), { stream: true }));
      } catch {}
    }
    if (ended !== undefined) {
      this.#end(active, ended);
    } else if (paused !== undefined) {
      active.waiting = false;
      active.mode = 'prompt';
      active.location = paused.location;
      this.#answers(active, paused.answers);
      this.#prompt(active, paused.location);
    } else if (waiting) {
      active.waiting = true;
      this.#options.post({ type: 'waiting_input', runId: active.runId, received: active.received });
    } else {
      this.#scheduleSlice(active);
    }
  }

  #emitViewOutput(active: ActiveView, bytes: Uint8Array, flush: boolean): void {
    if (!active.io) return;
    if (bytes.length === 0 && !flush) return;
    const decoded = active.decoder.decode(bytes, { stream: !flush });
    if (decoded.length === 0) return;
    const prevLength = active.currentOutputLength;
    active.currentOutputLength = prevLength + decoded.length;
    if (active.currentOutputLength > active.sentOutputLength) {
      const skip = Math.max(0, active.sentOutputLength - prevLength);
      const fresh = skip === 0 ? decoded : decoded.slice(skip);
      active.sentOutputLength = active.currentOutputLength;
      this.#output(active, fresh);
    }
  }

  #sliceView(active: ActiveView): void {
    let ended: RunEnded | undefined;
    let waiting = false;
    let paused:
      | {
          location?: Range;
          memory: Extract<FromWorker, { type: 'paused' }>['memory'];
          state: Extract<FromWorker, { type: 'paused' }>['state'];
        }
      | undefined;
    try {
      const result = active.session.advance(this.#options.slice ?? SLICE_STEPS);
      const chunk = active.session.takeOutput();
      const flush =
        result.state === 'paused' &&
        (result.pauseState.kind === 'exit' || result.pauseState.kind === 'diagnostic');
      this.#emitViewOutput(active, chunk, flush);
      if (result.state === 'ended') {
        ended = { reason: 'diagnostic', diagnostic: result.diagnostic };
      } else if (result.state === 'waiting_input') {
        waiting = true;
      } else if (result.state === 'paused') {
        paused = {
          ...(result.location !== undefined && { location: result.location }),
          memory: result.memory,
          state: result.pauseState,
        };
      }
    } catch (error) {
      this.#options.report?.(error);
      ended = { reason: 'diagnostic', diagnostic: ENGINE_INTERNAL };
      try {
        this.#emitViewOutput(active, active.session.takeOutput(), false);
      } catch {}
    }
    if (ended !== undefined) {
      this.#end(active, ended);
    } else if (paused !== undefined) {
      active.waiting = false;
      active.mode = 'paused';
      active.pauseIndex = active.session.pauseIndex;
      const pausePayload = {
        ...(paused.location !== undefined && { location: paused.location }),
        memory: paused.memory,
        outputLength: active.currentOutputLength,
        canStepBack: active.pauseIndex > 0,
        state: paused.state,
      };
      active.lastPause = pausePayload;
      this.#options.post({
        type: 'paused',
        runId: active.runId,
        ...pausePayload,
      });
    } else if (waiting) {
      active.waiting = true;
      this.#options.post({ type: 'waiting_input', runId: active.runId, received: active.received });
    } else {
      this.#scheduleSlice(active);
    }
  }

  /** The last output, with the bytes of an incomplete character as U+FFFD, then `ended`. */
  #end(active: Active, ended: RunEnded): void {
    this.#active = undefined;
    if (active.kind !== 'view') {
      this.#output(active, active.decoder.decode());
    }
    this.#options.post({ type: 'ended', runId: active.runId, ...ended });
  }

  #output(active: Active, text: string): void {
    if (text !== '') this.#options.post({ type: 'output', runId: active.runId, text });
  }

  #answers(active: ActiveDebug, items: readonly DebugAnswer[]): void {
    if (items.length > 0) this.#options.post({ type: 'answers', runId: active.runId, items });
  }

  #prompt(active: ActiveDebug, location?: Range): void {
    this.#options.post({
      type: 'prompt',
      runId: active.runId,
      ...(location !== undefined && { location }),
    });
  }
}
