// The state of the runs: the status the top bar shows and the output the console shows.
import type { Diagnostic, LeakReport, SourceInput } from 'engine';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunCallbacks } from './runner';
import type { RunEnded } from './worker/protocol';

/** What the UI needs of the Runner. */
export interface RunControl {
  run(files: SourceInput[], callbacks: RunCallbacks): void;
  sendInput(text: string): void;
  endInput(): void;
  stop(): void;
}

/**
 * How long a run lasts before the Run button turns into Stop, so a short run does not flash it
 * (design/frontend-screens.md#desktop).
 */
export const STOP_DELAY_MS = 1000;

export type RunStatus =
  | { kind: 'ready' }
  /** `stoppable` once the run has lasted {@link STOP_DELAY_MS}. */
  | { kind: 'running'; stoppable: boolean; waitingInput: boolean }
  | { kind: 'exited'; status: number; leaks?: LeakReport }
  | { kind: 'stopped' }
  | { kind: 'diagnostic'; diagnostic: Diagnostic };

export type ConsoleEntry =
  | { readonly kind: 'output'; readonly chunks: readonly string[] }
  | { readonly kind: 'input'; readonly text: string };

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

export function useRun(runner: RunControl) {
  const [status, setStatus] = useState<RunStatus>({ kind: 'ready' });
  /** Program output chunks interleaved with user input echoes. */
  const [entries, setEntries] = useState<readonly ConsoleEntry[]>([]);
  const [inputClosed, setInputClosed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const start = useCallback(
    (code: string) => {
      setEntries([]);
      setInputClosed(false);
      setStatus({ kind: 'running', stoppable: false, waitingInput: false });
      clearTimeout(timer.current);
      timer.current = setTimeout(
        () => setStatus((now) => (now.kind === 'running' ? { ...now, stoppable: true } : now)),
        STOP_DELAY_MS,
      );
      runner.run([{ name: 'main.c', text: code }], {
        output: (text) => setEntries((before) => appendOutput(before, text)),
        waitingInput: () =>
          setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: true } : now)),
        ended: (end) => {
          clearTimeout(timer.current);
          setStatus(ended(end));
        },
      });
    },
    [runner],
  );
  const sendInput = useCallback(
    (text: string) => {
      setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: false } : now));
      setEntries((before) => [...before, { kind: 'input', text: `${text}\n` }]);
      runner.sendInput(text);
    },
    [runner],
  );
  const endInput = useCallback(() => {
    setInputClosed(true);
    setStatus((now) => (now.kind === 'running' ? { ...now, waitingInput: false } : now));
    runner.endInput();
  }, [runner]);
  const stop = useCallback(() => runner.stop(), [runner]);

  return { status, entries, inputClosed, start, sendInput, endInput, stop };
}
