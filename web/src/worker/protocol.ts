// The messages between the UI and the Worker loop (design/worker-protocol.md, design/debugger.md).
// Each one is a plain object with a `type`, and every message about a run or session carries its
// `runId`.
import type { DebugAnswer, Diagnostic, LeakReport, Range, SourceInput } from 'engine';

/** UI to Worker: start a run or debug session, send stdin / debugger commands, or stop / pause. */
export type ToWorker =
  | { type: 'run'; runId: number; files: SourceInput[] }
  | { type: 'debug'; runId: number; files: SourceInput[] }
  | { type: 'command'; runId: number; text: string }
  | { type: 'input'; runId: number; text: string }
  | { type: 'end_input'; runId: number }
  | { type: 'stop'; runId: number };

/** How a run ended: on its own, with a diagnostic, or stopped. */
export type RunEnded =
  | { reason: 'exit'; status: number; leaks?: LeakReport }
  | { reason: 'diagnostic'; diagnostic: Diagnostic }
  | { reason: 'stopped' };

/** Worker to UI: output, input wait, debugger answers / prompt, then the run's or session's end. */
export type FromWorker =
  | { type: 'output'; runId: number; text: string }
  | { type: 'waiting_input'; runId: number; received: number }
  | { type: 'answers'; runId: number; items: readonly DebugAnswer[] }
  | { type: 'prompt'; runId: number; location?: Range }
  | ({ type: 'ended'; runId: number } & RunEnded);

/** The diagnostic of a failure in the engine or the Worker, never in the program (design/errors.md). */
export const ENGINE_INTERNAL: Diagnostic = { code: 'engine.internal', args: {} };
