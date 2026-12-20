// The Worker loop: runs the engine in slices of steps, yielding between them so a `stop` is handled
// before the next slice, and sends the output of each slice as text (design/architecture.md,
// design/debugger.md#messages).
import { type DebugAnswer, DebugSession, LIMITS, type Range, Run } from 'engine';
import { ENGINE_INTERNAL, type FromWorker, type RunEnded, type ToWorker } from './protocol';

/** Steps per slice: about 10 ms on the reference (provisional, design/limits.md#worker-tuning). */
export const SLICE_STEPS = 50_000;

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

type Active = ActiveRun | ActiveDebug;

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
    if (active.kind === 'debug') {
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

  /** The last output, with the bytes of an incomplete character as U+FFFD, then `ended`. */
  #end(active: Active, ended: RunEnded): void {
    this.#active = undefined;
    this.#output(active, active.decoder.decode());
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
