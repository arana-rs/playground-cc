// The state of the runs and debug sessions: the status the top bar shows and the entries the
// console shows.
import type { DebugAnswer, Diagnostic, LeakReport, Range, SourceInput } from 'engine';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryViewOptions, RunCallbacks } from './runner';
import type { RunEnded } from './worker/protocol';

/** What the UI needs of the Runner. */
export interface DiagnosticRunReplay {
  readonly files: readonly SourceInput[];
  readonly input: readonly string[];
  readonly endInput: boolean;
  readonly readInput: boolean;
}

export interface RunControl {
  run(files: SourceInput[], callbacks: RunCallbacks): void;
  debug(files: SourceInput[], callbacks: RunCallbacks): void;
  view(options: MemoryViewOptions, callbacks: RunCallbacks): void;
  step(direction: 'forward' | 'back'): void;
  kill(): void;
  sendCommand(text: string): void;
  sendInput(text: string): void;
  endInput(): void;
  stop(): void;
}

/**
 * How long a run lasts before the Run button turns into Stop, so a short run does not flash it
 * (design/frontend-screens.md#desktop).
 */
export const STOP_DELAY_MS = 1000;

/**
 * Brief delay before showing "Running" for an in-flight debugger command so synchronous commands
 * like `print` do not flicker between Paused and Running.
 */
const COMMAND_RUNNING_DELAY_MS = 25;

export type RunStatus =
  | { kind: 'ready' }
  /** `stoppable` once a plain run has lasted {@link STOP_DELAY_MS}; `debug` during a debug session. */
  | { kind: 'running'; stoppable: boolean; waitingInput: boolean; debug?: boolean }
  | { kind: 'paused'; location?: Range; focusLocation?: boolean }
  | { kind: 'exited'; status: number; leaks?: LeakReport }
  | { kind: 'stopped' }
  | { kind: 'diagnostic'; diagnostic: Diagnostic };

export type ConsoleEntry =
  | { readonly kind: 'output'; readonly chunks: readonly string[] }
  | { readonly kind: 'input'; readonly text: string }
  | { readonly kind: 'command'; readonly text: string }
  | { readonly kind: 'answer'; readonly item: DebugAnswer };

function ended(end: RunEnded): RunStatus {
  switch (end.reason) {
    case 'exit':
      return {
        kind: 'exited',
        status: end.status,
        ...(end.leaks !== undefined && { leaks: end.leaks }),
      };
    case 'stopped':
      return { kind: 'stopped' };
    case 'diagnostic':
      return { kind: 'diagnostic', diagnostic: end.diagnostic };
  }
}

/**
 * The size past which new output starts a new chunk, so a write re-renders only the last chunk and
 * a large output never re-renders whole.
 */
export const CHUNK_SIZE = 4096;

/** Appends text to the output's chunks, as a new array; empty text changes nothing. */
export function append(chunks: readonly string[], text: string): readonly string[] {
  if (text === '') return chunks;
  const last = chunks.at(-1);
  if (last !== undefined && last.length < CHUNK_SIZE) return [...chunks.slice(0, -1), last + text];
  return [...chunks, text];
}

function appendOutput(entries: readonly ConsoleEntry[], text: string): readonly ConsoleEntry[] {
  if (text === '') return entries;
  const last = entries.at(-1);
  if (last !== undefined && last.kind === 'output') {
    return [...entries.slice(0, -1), { kind: 'output', chunks: append(last.chunks, text) }];
  }
  return [...entries, { kind: 'output', chunks: [text] }];
}

function appendAnswers(
  entries: readonly ConsoleEntry[],
  items: readonly DebugAnswer[],
): readonly ConsoleEntry[] {
  if (items.length === 0) return entries;
  return [...entries, ...items.map((item): ConsoleEntry => ({ kind: 'answer', item }))];
}

export function useRun(runner: RunControl) {
  const [status, setStatus] = useState<RunStatus>({ kind: 'ready' });
  /** Program output chunks interleaved with input echoes, commands, and debugger answers. */
  const [entries, setEntries] = useState<readonly ConsoleEntry[]>([]);
  const [inputClosed, setInputClosed] = useState(false);
  /** Runtime diagnostic reported during the current debug pause, if any. */
  const [debugDiagnostic, setDebugDiagnostic] = useState<Diagnostic>();
  /** Replay data captured when a plain Run ends with a runtime diagnostic (with stack). */
  const [diagnosticReplay, setDiagnosticReplay] = useState<DiagnosticRunReplay>();
  const activeRunReplayRef = useRef<{
    files: SourceInput[];
    input: string[];
    endInput: boolean;
    readInput: boolean;
  }>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const commandTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const commandInFlight = useRef(false);
  const stopAnswerRef = useRef(false);

  const clearCommandTimer = useCallback(() => {
    clearTimeout(commandTimer.current);
    commandTimer.current = undefined;
  }, []);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
      clearTimeout(commandTimer.current);
    },
    [],
  );

  const start = useCallback(
    (files: readonly SourceInput[]) => {
      clearCommandTimer();
      commandInFlight.current = false;
      stopAnswerRef.current = false;
      setDebugDiagnostic(undefined);
      setDiagnosticReplay(undefined);
      const snapshot: SourceInput[] = files.map((file) => ({ name: file.name, text: file.text }));
      activeRunReplayRef.current = {
        files: snapshot,
        input: [],
        endInput: false,
        readInput: false,
      };
      setEntries([]);
      setInputClosed(false);
      setStatus({ kind: 'running', stoppable: false, waitingInput: false });
      clearTimeout(timer.current);
      timer.current = setTimeout(
        () =>
          setStatus((now) =>
            now.kind === 'running' && !now.debug ? { ...now, stoppable: true } : now,
          ),
        STOP_DELAY_MS,
      );
      runner.run(snapshot, {
        output: (text) => setEntries((before) => appendOutput(before, text)),
        waitingInput: () => {
          if (activeRunReplayRef.current !== undefined) {
            activeRunReplayRef.current.readInput = true;
          }
          setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: true } : now));
        },
        ended: (end) => {
          clearTimeout(timer.current);
          clearCommandTimer();
          commandInFlight.current = false;
          const replay = activeRunReplayRef.current;
          activeRunReplayRef.current = undefined;
          if (
            replay !== undefined &&
            end.reason === 'diagnostic' &&
            end.diagnostic.stack !== undefined
          ) {
            setDiagnosticReplay({
              files: replay.files,
              input: [...replay.input],
              endInput: replay.endInput,
              readInput: replay.readInput,
            });
          }
          setStatus(ended(end));
        },
      });
    },
    [runner, clearCommandTimer],
  );

  const startDebug = useCallback(
    (files: readonly SourceInput[]) => {
      clearTimeout(timer.current);
      clearCommandTimer();
      commandInFlight.current = false;
      stopAnswerRef.current = false;
      setDebugDiagnostic(undefined);
      activeRunReplayRef.current = undefined;
      setDiagnosticReplay(undefined);
      setEntries([]);
      setInputClosed(false);
      setStatus({ kind: 'running', stoppable: false, waitingInput: false, debug: true });
      const snapshot: SourceInput[] = files.map((file) => ({ name: file.name, text: file.text }));
      runner.debug(snapshot, {
        output: (text) => {
          clearCommandTimer();
          if (commandInFlight.current) {
            setStatus((now) =>
              now.kind === 'paused'
                ? { kind: 'running', stoppable: false, waitingInput: false, debug: true }
                : now,
            );
          }
          setEntries((before) => appendOutput(before, text));
        },
        waitingInput: () => {
          clearCommandTimer();
          setStatus({ kind: 'running', stoppable: false, waitingInput: true, debug: true });
        },
        answers: (items) => {
          for (const item of items) {
            if (item.kind === 'program_starting') {
              clearCommandTimer();
              setDebugDiagnostic(undefined);
              setInputClosed(false);
              if (commandInFlight.current) {
                setStatus({ kind: 'running', stoppable: false, waitingInput: false, debug: true });
              }
            } else if (item.kind === 'program_killed') {
              setDebugDiagnostic(undefined);
            } else if (item.kind === 'diagnostic') {
              stopAnswerRef.current = true;
              setDebugDiagnostic(item.diagnostic);
            } else if (
              item.kind === 'breakpoint_hit' ||
              item.kind === 'watchpoint_hit' ||
              item.kind === 'stopped' ||
              item.kind === 'frame'
            ) {
              stopAnswerRef.current = true;
            }
          }
          setEntries((before) => appendAnswers(before, items));
        },
        prompt: (location) => {
          clearCommandTimer();
          commandInFlight.current = false;
          const focus = stopAnswerRef.current;
          stopAnswerRef.current = false;
          setInputClosed(false);
          setStatus({
            kind: 'paused',
            ...(location !== undefined && { location }),
            ...(focus && { focusLocation: true }),
          });
        },
        ended: (end) => {
          clearTimeout(timer.current);
          clearCommandTimer();
          commandInFlight.current = false;
          stopAnswerRef.current = false;
          setDebugDiagnostic(undefined);
          setStatus(ended(end));
        },
      });
    },
    [runner, clearCommandTimer],
  );

  const sendCommand = useCallback(
    (text: string) => {
      setEntries((before) => [...before, { kind: 'command', text }]);
      setInputClosed(false);
      commandInFlight.current = true;
      clearCommandTimer();
      commandTimer.current = setTimeout(() => {
        commandTimer.current = undefined;
        if (commandInFlight.current) {
          setStatus((now) =>
            now.kind === 'paused'
              ? { kind: 'running', stoppable: false, waitingInput: false, debug: true }
              : now,
          );
        }
      }, COMMAND_RUNNING_DELAY_MS);
      runner.sendCommand(text);
    },
    [runner, clearCommandTimer],
  );

  const sendInput = useCallback(
    (text: string) => {
      if (activeRunReplayRef.current !== undefined) {
        activeRunReplayRef.current.input.push(text);
        activeRunReplayRef.current.readInput = true;
      }
      setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: false } : now));
      setEntries((before) => [...before, { kind: 'input', text: `${text}\n` }]);
      runner.sendInput(text);
    },
    [runner],
  );

  const endInput = useCallback(() => {
    if (status.kind === 'paused') {
      sendCommand('quit');
      return;
    }
    if (activeRunReplayRef.current !== undefined) {
      activeRunReplayRef.current.endInput = true;
      activeRunReplayRef.current.readInput = true;
    }
    setInputClosed(true);
    setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: false } : now));
    runner.endInput();
  }, [runner, status.kind, sendCommand]);

  const stop = useCallback(() => runner.stop(), [runner]);
  const pause = useCallback(() => runner.stop(), [runner]);

  const showDiagnostic = useCallback(
    (diagnostic: Diagnostic) => {
      clearTimeout(timer.current);
      clearCommandTimer();
      commandInFlight.current = false;
      stopAnswerRef.current = false;
      setDebugDiagnostic(undefined);
      activeRunReplayRef.current = undefined;
      setDiagnosticReplay(undefined);
      setEntries([]);
      setInputClosed(false);
      setStatus({ kind: 'diagnostic', diagnostic });
    },
    [clearCommandTimer],
  );

  const debugging =
    status.kind === 'paused' || (status.kind === 'running' && Boolean(status.debug));
  const paused = status.kind === 'paused';

  return {
    status,
    entries,
    inputClosed,
    debugDiagnostic,
    diagnosticReplay,
    debugging,
    paused,
    commandInFlight,
    start,
    startDebug,
    sendCommand,
    sendInput,
    endInput,
    stop,
    pause,
    showDiagnostic,
  };
}
