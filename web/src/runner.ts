// The UI's side of the Worker protocol (design/worker-protocol.md, design/debugger.md#messages,
// design/memory-view.md#messages): one Worker per tab, one run or session at a time, run ids, the
// Stop timeout, and a Worker that fails to load or crashes.
import type { DebugAnswer, MemoryPauseState, MemorySnapshot, Range, SourceInput } from 'engine';
import { ENGINE_INTERNAL, type FromWorker, type RunEnded, type ToWorker } from './worker/protocol';

/** How long a Stop may take before the Worker is terminated (provisional, design/limits.md). */
export const STOP_TIMEOUT_MS = 2000;

export interface MemoryViewOptions {
  files: SourceInput[];
  io: boolean;
  input: string[];
  endInput: boolean;
  toDiagnostic: boolean;
}

export interface MemoryViewPause {
  location?: Range;
  memory: MemorySnapshot;
  outputLength: number;
  canStepBack: boolean;
  state: MemoryPauseState;
}

export interface RunCallbacks {
  output: (text: string) => void;
  waitingInput?: () => void;
  answers?: (items: readonly DebugAnswer[]) => void;
  prompt?: (location?: Range) => void;
  paused?: (pause: MemoryViewPause) => void;
  /** The run's or session's end; called once, last. */
  ended: (ended: RunEnded) => void;
}

interface Active {
  runId: number;
  callbacks: RunCallbacks;
  /** Input / end-of-input messages sent by the UI during this run or session (monotonic). */
  sent: number;
  stopTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}

export class Runner {
  readonly #createWorker: () => Worker;
  #worker: Worker | undefined;
  #active: Active | undefined;
  #lastRunId = 0;

  /** Creates the tab's Worker at once, so it loads while the user writes. */
  constructor(createWorker: () => Worker) {
    this.#createWorker = createWorker;
    this.#worker = this.#spawn();
  }

  get running(): boolean {
    return this.#active !== undefined;
  }

  /** Starts a run; the previous run or session must have ended. */
  run(files: SourceInput[], callbacks: RunCallbacks): void {
    this.#start({ type: 'run', files }, callbacks);
  }

  /** Starts a debug session; the previous run or session must have ended. */
  debug(files: SourceInput[], callbacks: RunCallbacks): void {
    this.#start({ type: 'debug', files }, callbacks);
  }

  /** Starts a memory view session; the previous run or session must have ended. */
  view(options: MemoryViewOptions, callbacks: RunCallbacks): void {
    if (this.#active !== undefined) throw new Error('a run is active');
    this.#worker ??= this.#spawn();
    const runId = ++this.#lastRunId;
    this.#active = { runId, callbacks, sent: 0 };
    this.#post({ type: 'view', runId, ...options });
  }

  /** Steps forward or backward in the active memory view session. */
  step(direction: 'forward' | 'back'): void {
    const active = this.#active;
    if (active === undefined) return;
    this.#post({ type: 'step', runId: active.runId, direction });
  }

  /** Kills the running program inside the active memory view session while keeping the session. */
  kill(): void {
    const active = this.#active;
    if (active === undefined || active.killTimer !== undefined || active.stopTimer !== undefined) {
      return;
    }
    this.#post({ type: 'kill', runId: active.runId });
    active.killTimer = setTimeout(() => {
      this.#discard();
      this.#finish({ reason: 'stopped' });
    }, STOP_TIMEOUT_MS);
  }

  /** Sends one command line typed at the `(gdb)` prompt to the active debug session. */
  sendCommand(text: string): void {
    const active = this.#active;
    if (active === undefined) return;
    this.#post({ type: 'command', runId: active.runId, text });
  }

  /** Sends one line of input (without `\n`; the Worker appends it) to the active run. */
  sendInput(text: string): void {
    const active = this.#active;
    if (active === undefined) return;
    active.sent++;
    this.#post({ type: 'input', runId: active.runId, text });
  }

  /** Closes `stdin` (EOF) for the active run. */
  endInput(): void {
    const active = this.#active;
    if (active === undefined) return;
    active.sent++;
    this.#post({ type: 'end_input', runId: active.runId });
  }

  /**
   * Stops the active run (or pauses the active debug session); past the timeout, terminates the
   * Worker and ends the run or session as stopped.
   */
  stop(): void {
    const active = this.#active;
    if (active === undefined || active.stopTimer !== undefined) return;
    clearTimeout(active.killTimer);
    active.killTimer = undefined;
    this.#post({ type: 'stop', runId: active.runId });
    active.stopTimer = setTimeout(() => {
      this.#discard();
      this.#finish({ reason: 'stopped' });
    }, STOP_TIMEOUT_MS);
  }

  #start(start: { type: 'run' | 'debug'; files: SourceInput[] }, callbacks: RunCallbacks): void {
    if (this.#active !== undefined) throw new Error('a run is active');
    // A terminated or discarded Worker is replaced only now, so one that cannot load never
    // restarts in a loop.
    this.#worker ??= this.#spawn();
    const runId = ++this.#lastRunId;
    this.#active = { runId, callbacks, sent: 0 };
    this.#post({ type: start.type, runId, files: start.files });
  }

  #spawn(): Worker {
    const worker = this.#createWorker();
    worker.onmessage = (event: MessageEvent<FromWorker>) => {
      if (worker === this.#worker) this.#receive(event.data);
    };
    worker.onerror = () => {
      if (worker !== this.#worker) return;
      this.#discard();
      if (this.#active !== undefined) {
        this.#finish({ reason: 'diagnostic', diagnostic: ENGINE_INTERNAL });
      }
    };
    return worker;
  }

  #receive(message: FromWorker): void {
    // Late messages of an earlier run or session are dropped.
    const active = this.#active;
    if (active === undefined || message.runId !== active.runId) return;
    switch (message.type) {
      case 'output':
        active.callbacks.output(message.text);
        return;
      case 'waiting_input':
        if (message.received >= active.sent) active.callbacks.waitingInput?.();
        return;
      case 'answers':
        active.callbacks.answers?.(message.items);
        return;
      case 'prompt':
        // In a debug session, `prompt` answers `stop` (pause), so clear the timeout.
        clearTimeout(active.stopTimer);
        active.stopTimer = undefined;
        active.callbacks.prompt?.(message.location);
        return;
      case 'paused':
        // In a memory view session, `paused` answers `kill`, never `stop` (Close).
        clearTimeout(active.killTimer);
        active.killTimer = undefined;
        active.callbacks.paused?.({
          ...(message.location !== undefined && { location: message.location }),
          memory: message.memory,
          outputLength: message.outputLength,
          canStepBack: message.canStepBack,
          state: message.state,
        });
        return;
      case 'ended': {
        const { type: _type, runId: _runId, ...ended } = message;
        this.#finish(ended);
        return;
      }
    }
  }

  #post(message: ToWorker): void {
    this.#worker?.postMessage(message);
  }

  #discard(): void {
    this.#worker?.terminate();
    this.#worker = undefined;
  }

  #finish(ended: RunEnded): void {
    const active = this.#active;
    if (active === undefined) return;
    clearTimeout(active.stopTimer);
    clearTimeout(active.killTimer);
    this.#active = undefined;
    active.callbacks.ended(ended);
  }
}
