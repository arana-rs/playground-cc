// The messages between the UI and the Worker loop (design/worker-protocol.md, design/debugger.md).
// Each one is a plain object with a `type`, and every message about a run or session carries its
// `runId`.
import type {
  DebugAnswer,
  Diagnostic,
  LeakReport,
  MemoryPauseState,
  MemorySnapshot,
  Range,
  SourceInput,
} from 'engine';

/** UI to Worker: start a run, debug session, or memory view session; send commands/steps/stdin; stop / pause. */
export type ToWorker =
  | { type: 'run'; runId: number; files: SourceInput[] }
  | { type: 'debug'; runId: number; files: SourceInput[] }
  | {
      type: 'view';
      runId: number;
      files: SourceInput[];
      io: boolean;
      input: string[];
      endInput: boolean;
      toDiagnostic: boolean;
    }
  | { type: 'step'; runId: number; direction: 'forward' | 'back' }
  | { type: 'kill'; runId: number }
  | { type: 'command'; runId: number; text: string }
  | { type: 'input'; runId: number; text: string }
  | { type: 'end_input'; runId: number }
  | { type: 'stop'; runId: number };

/** How a run ended: on its own, with a diagnostic, or stopped. */
export type RunEnded =
  | { reason: 'exit'; status: number; leaks?: LeakReport }
  | { reason: 'diagnostic'; diagnostic: Diagnostic }
  | { reason: 'stopped' };

/** Worker to UI: output, input wait, debugger answers / prompt, memory view pause, then the run's or session's end. */
export type FromWorker =
  | { type: 'output'; runId: number; text: string }
  | { type: 'waiting_input'; runId: number; received: number }
  | { type: 'answers'; runId: number; items: readonly DebugAnswer[] }
  | { type: 'prompt'; runId: number; location?: Range }
  | {
      type: 'paused';
      runId: number;
      location?: Range;
      memory: MemorySnapshot;
      outputLength: number;
      canStepBack: boolean;
      state: MemoryPauseState;
    }
  | ({ type: 'ended'; runId: number } & RunEnded);

/** The diagnostic of a failure in the engine or the Worker, never in the program (design/errors.md). */
export const ENGINE_INTERNAL: Diagnostic = { code: 'engine.internal', args: {} };
