// UI state for the memory view modal session (design/memory-view.md).
import type { Diagnostic, MemoryPauseState, MemorySnapshot, Range, SourceInput } from 'engine';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  chooseMemoryDetail,
  chooseMemoryIo,
  choosePlaySpeed,
  type MemoryDetailLevel,
  type PlaySpeed,
  storedMemoryDetail,
  storedMemoryIo,
  storedPlaySpeed,
} from './preferences';
import type { MemoryViewOptions } from './runner';
import type { DiagnosticRunReplay, RunControl } from './useRun';

type ViewPhase = 'closed' | 'opening' | 'open' | 'closing';
export type MemoryStepOrigin = 'init' | 'manual' | 'play' | 'kill';

/** Delay before showing "Running" for an in-flight step so fast steps never flicker. */
const LONG_STEP_DELAY_MS = 100;

export function useMemoryView(
  runner: RunControl,
  onPreRunDiagnostic: (diagnostic: Diagnostic) => void,
) {
  const [phase, setPhase] = useState<ViewPhase>('closed');
  const [files, setFiles] = useState<readonly SourceInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [longStep, setLongStep] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playSpeed, setPlaySpeedState] = useState<PlaySpeed>(storedPlaySpeed);
  const [detailLevel, setDetailLevelState] = useState<MemoryDetailLevel>(storedMemoryDetail);
  const [io, setIo] = useState<boolean>(storedMemoryIo);
  const [waitingInput, setWaitingInput] = useState(false);
  const [sessionOutput, setSessionOutput] = useState('');
  const [outputLength, setOutputLength] = useState(0);
  const [canStepBackState, setCanStepBackState] = useState(false);
  const [killing, setKilling] = useState(false);
  const [location, setLocation] = useState<Range>();
  const [snapshot, setSnapshot] = useState<MemorySnapshot>();
  const [previousSnapshot, setPreviousSnapshot] = useState<MemorySnapshot>();
  const [pauseSeq, setPauseSeq] = useState(0);
  const [stepOrigin, setStepOrigin] = useState<MemoryStepOrigin>('init');
  const [pauseState, setPauseState] = useState<MemoryPauseState>();

  const phaseRef = useRef<ViewPhase>('closed');
  const busyRef = useRef(false);
  const playingRef = useRef(false);
  const playSpeedRef = useRef<PlaySpeed>(playSpeed);
  const ioRef = useRef<boolean>(io);
  const waitingInputRef = useRef(false);
  const killingRef = useRef(false);
  const snapshotRef = useRef<MemorySnapshot>(undefined);
  const pendingOriginRef = useRef<MemoryStepOrigin>('init');
  const pauseStateRef = useRef<MemoryPauseState>(undefined);
  const filesRef = useRef<SourceInput[]>([]);
  const pendingRestartRef = useRef<MemoryViewOptions>(undefined);
  const playTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const longStepTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onPreRunRef = useRef(onPreRunDiagnostic);
  onPreRunRef.current = onPreRunDiagnostic;

  const clearPlayTimer = useCallback(() => {
    clearTimeout(playTimerRef.current);
    playTimerRef.current = undefined;
  }, []);

  const stopPlaying = useCallback(() => {
    clearPlayTimer();
    playingRef.current = false;
    setPlaying(false);
  }, [clearPlayTimer]);

  const setViewPhase = useCallback((next: ViewPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const setViewBusy = useCallback((next: boolean) => {
    busyRef.current = next;
    setBusy(next);
    clearTimeout(longStepTimerRef.current);
    longStepTimerRef.current = undefined;
    if (next) {
      longStepTimerRef.current = setTimeout(() => {
        longStepTimerRef.current = undefined;
        if (busyRef.current) setLongStep(true);
      }, LONG_STEP_DELAY_MS);
    } else {
      setLongStep(false);
    }
  }, []);

  const setViewWaitingInput = useCallback((next: boolean) => {
    waitingInputRef.current = next;
    setWaitingInput(next);
  }, []);

  const setViewKilling = useCallback((next: boolean) => {
    killingRef.current = next;
    setKilling(next);
  }, []);

  useEffect(
    () => () => {
      clearTimeout(playTimerRef.current);
      clearTimeout(longStepTimerRef.current);
    },
    [],
  );

  const dispatchStepForward = useCallback(
    (origin: 'manual' | 'play') => {
      if (
        phaseRef.current !== 'open' ||
        busyRef.current ||
        waitingInputRef.current ||
        pauseStateRef.current?.kind !== 'running'
      ) {
        return;
      }
      pendingOriginRef.current = origin;
      setViewBusy(true);
      runner.step('forward');
    },
    [runner, setViewBusy],
  );

  const scheduleNextPlayStep = useCallback(() => {
    clearPlayTimer();
    playTimerRef.current = setTimeout(() => {
      playTimerRef.current = undefined;
      if (playingRef.current) dispatchStepForward('play');
    }, playSpeedRef.current * 1000);
  }, [clearPlayTimer, dispatchStepForward]);

  const launchSession = useCallback(
    (options: MemoryViewOptions, keepOpen: boolean) => {
      const sessionFiles: SourceInput[] = options.files.map((file) => ({
        name: file.name,
        text: file.text,
      }));
      filesRef.current = sessionFiles;
      setFiles(sessionFiles);
      ioRef.current = options.io;
      setIo(options.io);
      stopPlaying();
      setViewKilling(false);
      setViewWaitingInput(false);
      setSessionOutput('');
      setOutputLength(0);
      setCanStepBackState(false);
      pendingOriginRef.current = 'init';
      snapshotRef.current = undefined;
      setPreviousSnapshot(undefined);
      if (!keepOpen) {
        setViewPhase('opening');
        setLocation(undefined);
        setSnapshot(undefined);
        pauseStateRef.current = undefined;
        setPauseState(undefined);
      }
      setViewBusy(true);

      runner.view(
        { ...options, files: sessionFiles },
        {
          output: (text) => {
            if (pendingRestartRef.current !== undefined) return;
            setSessionOutput((prev) => prev + text);
          },
          waitingInput: () => {
            if (
              phaseRef.current === 'closing' ||
              phaseRef.current === 'closed' ||
              pendingRestartRef.current !== undefined
            ) {
              return;
            }
            stopPlaying();
            clearTimeout(longStepTimerRef.current);
            longStepTimerRef.current = undefined;
            setLongStep(false);
            setViewWaitingInput(true);
          },
          paused: (pause) => {
            if (
              phaseRef.current === 'closing' ||
              phaseRef.current === 'closed' ||
              pendingRestartRef.current !== undefined
            ) {
              return;
            }
            setViewWaitingInput(false);
            setViewKilling(false);
            setViewPhase('open');
            setViewBusy(false);
            setCanStepBackState(pause.canStepBack);
            setOutputLength(pause.outputLength);
            setLocation(pause.location);
            setPreviousSnapshot(snapshotRef.current);
            snapshotRef.current = pause.memory;
            setSnapshot(pause.memory);
            setStepOrigin(pendingOriginRef.current);
            setPauseSeq((n) => n + 1);
            pauseStateRef.current = pause.state;
            setPauseState(pause.state);
            if (pause.state.kind !== 'running') {
              stopPlaying();
            } else if (playingRef.current) {
              scheduleNextPlayStep();
            }
          },
          ended: (end) => {
            const restart = pendingRestartRef.current;
            if (restart !== undefined) {
              pendingRestartRef.current = undefined;
              launchSession(restart, true);
              return;
            }
            const wasOpening = phaseRef.current === 'opening';
            stopPlaying();
            setViewKilling(false);
            setViewWaitingInput(false);
            setSessionOutput('');
            setOutputLength(0);
            setCanStepBackState(false);
            setViewPhase('closed');
            setViewBusy(false);
            setFiles([]);
            setLocation(undefined);
            pendingOriginRef.current = 'init';
            snapshotRef.current = undefined;
            setPreviousSnapshot(undefined);
            setSnapshot(undefined);
            pauseStateRef.current = undefined;
            setPauseState(undefined);
            if (wasOpening && end.reason === 'diagnostic') {
              onPreRunRef.current(end.diagnostic);
            }
          },
        },
      );
    },
    [
      runner,
      stopPlaying,
      setViewKilling,
      setViewWaitingInput,
      setViewPhase,
      setViewBusy,
      scheduleNextPlayStep,
    ],
  );

  const startView = useCallback(
    (sourceFiles: readonly SourceInput[]) => {
      if (phaseRef.current !== 'closed') return;
      launchSession(
        {
          files: sourceFiles.map((file) => ({ name: file.name, text: file.text })),
          io: storedMemoryIo(),
          input: [],
          endInput: false,
          toDiagnostic: false,
        },
        false,
      );
    },
    [launchSession],
  );

  const startViewFromDiagnostic = useCallback(
    (replay: DiagnosticRunReplay) => {
      if (phaseRef.current !== 'closed') return;
      const nextIo = replay.readInput || storedMemoryIo();
      launchSession(
        {
          files: replay.files.map((file) => ({ name: file.name, text: file.text })),
          io: nextIo,
          input: [...replay.input],
          endInput: replay.endInput,
          toDiagnostic: true,
        },
        false,
      );
    },
    [launchSession],
  );

  const toggleIo = useCallback(
    (next: boolean) => {
      if (phaseRef.current !== 'open') return;
      chooseMemoryIo(next);
      stopPlaying();
      setViewWaitingInput(false);
      ioRef.current = next;
      setIo(next);
      setViewBusy(true);
      pendingRestartRef.current = {
        files: filesRef.current,
        io: next,
        input: [],
        endInput: false,
        toDiagnostic: false,
      };
      runner.stop();
    },
    [runner, stopPlaying, setViewWaitingInput, setViewBusy],
  );

  const sendInput = useCallback(
    (text: string) => {
      if (phaseRef.current !== 'open' || !waitingInputRef.current) return;
      pendingOriginRef.current = 'manual';
      setViewWaitingInput(false);
      setViewBusy(true);
      runner.sendInput(text);
    },
    [runner, setViewWaitingInput, setViewBusy],
  );

  const endInput = useCallback(() => {
    if (phaseRef.current !== 'open' || !waitingInputRef.current) return;
    pendingOriginRef.current = 'manual';
    setViewWaitingInput(false);
    setViewBusy(true);
    runner.endInput();
  }, [runner, setViewWaitingInput, setViewBusy]);

  const play = useCallback(() => {
    if (
      phaseRef.current !== 'open' ||
      waitingInputRef.current ||
      pauseStateRef.current?.kind !== 'running' ||
      playingRef.current
    ) {
      return;
    }
    playingRef.current = true;
    setPlaying(true);
    if (!busyRef.current) dispatchStepForward('play');
  }, [dispatchStepForward]);

  const pause = useCallback(() => {
    stopPlaying();
  }, [stopPlaying]);

  const stepForward = useCallback(() => {
    stopPlaying();
    dispatchStepForward('manual');
  }, [stopPlaying, dispatchStepForward]);

  const stepBack = useCallback(() => {
    stopPlaying();
    if (
      phaseRef.current !== 'open' ||
      busyRef.current ||
      waitingInputRef.current ||
      !canStepBackState
    ) {
      return;
    }
    pendingOriginRef.current = 'manual';
    setViewBusy(true);
    runner.step('back');
  }, [runner, stopPlaying, canStepBackState, setViewBusy]);

  const setPlaySpeed = useCallback(
    (speed: PlaySpeed) => {
      choosePlaySpeed(speed);
      playSpeedRef.current = speed;
      setPlaySpeedState(speed);
      if (playingRef.current && !busyRef.current && !waitingInputRef.current) {
        scheduleNextPlayStep();
      }
    },
    [scheduleNextPlayStep],
  );

  const setDetailLevel = useCallback((level: MemoryDetailLevel) => {
    chooseMemoryDetail(level);
    setDetailLevelState(level);
  }, []);

  const stopProgram = useCallback(() => {
    if (
      phaseRef.current !== 'open' ||
      killingRef.current ||
      (!busyRef.current && !waitingInputRef.current && pauseStateRef.current?.kind !== 'running')
    ) {
      return;
    }
    stopPlaying();
    pendingOriginRef.current = 'kill';
    setViewWaitingInput(false);
    setViewKilling(true);
    setViewBusy(true);
    runner.kill();
  }, [runner, stopPlaying, setViewWaitingInput, setViewKilling, setViewBusy]);

  const close = useCallback(() => {
    if (phaseRef.current !== 'open' && phaseRef.current !== 'opening') return;
    pendingRestartRef.current = undefined;
    stopPlaying();
    setViewWaitingInput(false);
    setViewKilling(false);
    setViewPhase('closing');
    setViewBusy(false);
    runner.stop();
  }, [runner, stopPlaying, setViewWaitingInput, setViewKilling, setViewPhase, setViewBusy]);

  return {
    open: phase === 'open',
    viewing: phase !== 'closed',
    files,
    busy,
    longStep,
    playing,
    playSpeed,
    detailLevel,
    io,
    waitingInput,
    visibleOutput: waitingInput ? sessionOutput : sessionOutput.slice(0, outputLength),
    canStepBack: !busy && !waitingInput && canStepBackState,
    canStop: !killing && (busy || waitingInput || pauseState?.kind === 'running'),
    location,
    snapshot,
    previousSnapshot,
    pauseSeq,
    stepOrigin,
    pauseState,
    startView,
    startViewFromDiagnostic,
    toggleIo,
    sendInput,
    endInput,
    play,
    pause,
    stepBack,
    stepForward,
    setPlaySpeed,
    setDetailLevel,
    stopProgram,
    close,
  };
}
