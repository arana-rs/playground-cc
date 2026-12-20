// Modal window for the memory view (design/memory-view.md).
// M4 adds the I/O switch and collapsible Console section (output sliced by outputLength, stdin
// field + End of input when waiting) on top of M3's temporal controls and diagnostic highlighting.
import type { MemoryBlock, MemoryBox, MemoryPauseState, MemorySnapshot, Range } from 'engine';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Pause,
  Play,
  Square,
  StepBack,
  StepForward,
  Terminal,
  X,
} from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { formatNumber, messageOf } from '../diagnostics';
import { m } from '../paraglide/messages';
import { PLAY_SPEEDS, type PlaySpeed } from '../preferences';
import { Visible } from './Console';
import { Divider } from './Divider';
import { Editor } from './Editor';
import { Button } from './ui/button';

const CODE_SPLIT_START = 38;
const CODE_SPLIT_MIN = 15;
const CODE_SPLIT_MAX = 75;

function statusLabel(
  waitingInput: boolean,
  longStep: boolean,
  playing: boolean,
  pauseState: MemoryPauseState,
): string {
  if (waitingInput) return m.status_waiting_input();
  if (longStep) return m.status_running();
  if (playing) return m.status_playing();
  switch (pauseState.kind) {
    case 'running':
      return m.status_paused();
    case 'exit':
      return m.status_exited({ status: formatNumber(pauseState.status) });
    case 'stopped':
      return m.status_stopped();
    case 'diagnostic':
      return m.status_diagnostic();
  }
}

function MemoryStrip({
  className,
  stripRef,
  children,
}: {
  className: string;
  stripRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const localRef = useRef<HTMLDivElement>(null);
  const targetRef = stripRef ?? localRef;

  useEffect(() => {
    const el = targetRef.current;
    if (el === null) return;
    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const delta =
        event.deltaMode === 1
          ? event.deltaY * 24
          : event.deltaMode === 2
            ? event.deltaY * el.clientWidth
            : event.deltaY;
      const maxScroll = el.scrollWidth - el.clientWidth;
      const canScroll =
        (delta > 0 && el.scrollLeft < maxScroll - 1) || (delta < 0 && el.scrollLeft > 0);
      if (!canScroll) return;
      event.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [targetRef]);

  return (
    <div ref={targetRef} className={`mem-strip overflow-x-auto ${className}`}>
      {children}
    </div>
  );
}

function MemorySection({
  title,
  open,
  alert = false,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  alert?: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={`flex w-full items-center gap-1 rounded px-1 py-1 text-left text-xs font-semibold uppercase tracking-wide outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring ${alert ? 'text-destructive hover:text-destructive' : 'text-muted-foreground hover:text-foreground'}`}
      >
        {open ? (
          <ChevronDown aria-hidden="true" className="size-3.5" />
        ) : (
          <ChevronRight aria-hidden="true" className="size-3.5" />
        )}
        {title}
      </button>
      {open && <div className="mt-2 space-y-2.5 pl-1">{children}</div>}
    </section>
  );
}

type CellJoin = 'single' | 'first' | 'middle' | 'last';

function joinPosition(index: number, length: number): CellJoin {
  if (length <= 1) return 'single';
  if (index === 0) return 'first';
  if (index === length - 1) return 'last';
  return 'middle';
}

function joinCornerClass(join: CellJoin): string {
  switch (join) {
    case 'single':
      return 'rounded';
    case 'first':
      return 'rounded-l';
    case 'middle':
      return 'rounded-none';
    case 'last':
      return 'rounded-r';
  }
}

const LABEL_PART_RE = /\[\d+\]|\[\d*…$|\.[A-Za-z_]\w*…?/g;

function MemoryLabel({ label }: { label: string }) {
  const parts: { start: number; text: string; kind: 'base' | 'index' | 'field' }[] = [];
  let cursor = 0;
  for (const match of label.matchAll(LABEL_PART_RE)) {
    const start = match.index;
    const text = match[0];
    if (start > cursor) {
      parts.push({ start: cursor, text: label.slice(cursor, start), kind: 'base' });
    }
    parts.push({ start, text, kind: text.startsWith('[') ? 'index' : 'field' });
    cursor = start + text.length;
  }
  if (cursor < label.length) {
    parts.push({ start: cursor, text: label.slice(cursor), kind: 'base' });
  }
  return (
    <>
      {parts.map((part) => {
        if (part.kind === 'index') {
          return (
            <span key={`${part.start}-${part.text}`} className="mem-label-index">
              {part.text}
            </span>
          );
        }
        if (part.kind === 'field') {
          return (
            <span key={`${part.start}-${part.text}`} className="mem-label-field">
              {part.text}
            </span>
          );
        }
        return <Fragment key={`${part.start}-${part.text}`}>{part.text}</Fragment>;
      })}
    </>
  );
}

function MemoryCell({
  box,
  join = 'single',
  diagnostic = false,
}: {
  box: MemoryBox;
  join?: CellJoin;
  diagnostic?: boolean;
}) {
  const cornerClass = joinCornerClass(join);
  const overlapClass = join === 'middle' || join === 'last' ? '-ml-px' : '';

  if (box.kind === 'ellipsis') {
    const remainingText =
      box.remaining !== undefined
        ? m.memory_remaining_elements({ count: box.remaining })
        : box.size > 0
          ? m.memory_remaining_bytes({ count: box.size })
          : m.memory_ellipsis_label();
    return (
      <div className={`flex w-40 shrink-0 flex-col gap-1 ${overlapClass}`}>
        <div aria-hidden="true" className="h-5 px-1.5 font-mono text-[13px] leading-5">
          {'\u00a0'}
        </div>
        <div
          className={`flex h-12 w-full items-center justify-center ${cornerClass} border border-dashed px-2 text-center text-xs leading-tight ${diagnostic ? 'mem-box-diagnostic relative z-10 text-destructive' : 'border-border bg-background text-muted-foreground'}`}
          title={remainingText}
        >
          <span>{remainingText}</span>
        </div>
        <div aria-hidden="true" className="h-5 px-1.5 font-mono text-sm leading-5">
          {'\u00a0'}
        </div>
      </div>
    );
  }

  const invalid = box.pointer?.kind === 'invalid';
  const unwritten = box.kind === 'unwritten';
  const zeroRun = box.kind === 'zero';
  const valueTitle = invalid
    ? `${box.value} (${m.memory_invalid_pointer()})`
    : zeroRun
      ? `${box.value} (${m.memory_bytes({ count: box.size })})`
      : box.value;

  const boxTone = diagnostic
    ? invalid
      ? 'mem-box-diagnostic relative z-10 text-destructive'
      : unwritten
        ? 'mem-box-diagnostic relative z-10 text-muted-foreground italic'
        : 'mem-box-diagnostic relative z-10 mem-value'
    : invalid
      ? 'relative z-10 border-destructive bg-background text-destructive'
      : unwritten
        ? 'bg-background text-muted-foreground italic'
        : 'bg-background mem-value';

  return (
    <div className={`flex w-40 shrink-0 flex-col gap-1 ${overlapClass}`}>
      <div
        className="mem-address h-5 truncate px-1.5 text-center font-mono text-[13px] font-medium leading-5"
        title={box.address}
      >
        {box.address ?? '\u00a0'}
      </div>
      <div
        className={`flex h-12 w-full items-center justify-center ${cornerClass} border px-2 font-mono text-base font-medium ${boxTone}`}
        title={valueTitle}
      >
        <span className="truncate">{box.value}</span>
      </div>
      <div
        className="mem-label h-5 truncate px-1.5 text-center font-mono text-sm font-semibold leading-5"
        title={box.label}
      >
        <MemoryLabel label={box.label} />
      </div>
    </div>
  );
}

function EmptySlot() {
  return (
    <div className="flex w-40 shrink-0 flex-col gap-1">
      <div aria-hidden="true" className="h-5 font-mono text-[13px] leading-5">
        {'\u00a0'}
      </div>
      <div className="flex h-12 w-full items-center justify-center rounded border border-dashed border-border bg-background/80 px-2 text-xs italic text-muted-foreground">
        {m.memory_section_empty()}
      </div>
      <div aria-hidden="true" className="h-5 font-mono text-sm leading-5">
        {'\u00a0'}
      </div>
    </div>
  );
}

function DeadBox({
  block,
  stateLabel,
  diagnostic = false,
}: {
  block: MemoryBlock;
  stateLabel: string;
  diagnostic?: boolean;
}) {
  return (
    <div
      data-diagnostic-block={diagnostic ? 'true' : undefined}
      className={`flex w-40 shrink-0 flex-col gap-1 ${diagnostic ? '' : 'opacity-65'}`}
    >
      <div
        className="mem-address h-5 truncate px-1.5 text-center font-mono text-[13px] font-medium leading-5"
        title={block.address}
      >
        {block.address}
      </div>
      <div
        className={`flex h-12 w-full items-center justify-center rounded border px-2 text-xs italic ${diagnostic ? 'mem-box-diagnostic border-solid font-medium text-destructive' : 'border-dashed border-border bg-background/80 text-muted-foreground'}`}
        title={stateLabel}
      >
        <span className="truncate">{stateLabel}</span>
      </div>
      <div
        className="mem-label h-5 truncate px-1.5 text-center font-mono text-sm font-semibold leading-5"
        title={block.name}
      >
        {block.name ?? '\u00a0'}
      </div>
    </div>
  );
}

function groupDeadLocals(blocks: readonly MemoryBlock[]) {
  const groups: {
    ownerFunction: string | undefined;
    blocks: MemoryBlock[];
  }[] = [];
  for (const block of blocks) {
    const prev = groups[groups.length - 1];
    if (prev !== undefined && prev.ownerFunction === block.ownerFunction) {
      prev.blocks.push(block);
    } else {
      groups.push({ ownerFunction: block.ownerFunction, blocks: [block] });
    }
  }
  return groups;
}

export function MemoryViewModal({
  code,
  busy,
  longStep,
  playing,
  playSpeed,
  io,
  waitingInput,
  visibleOutput,
  canStepBack,
  canStop,
  location,
  snapshot,
  pauseState,
  onPlay,
  onPause,
  onStepBack,
  onStepForward,
  onPlaySpeed,
  onToggleIo,
  onSendInput,
  onEndInput,
  onStop,
  onClose,
}: {
  code: string;
  busy: boolean;
  longStep: boolean;
  playing: boolean;
  playSpeed: PlaySpeed;
  io: boolean;
  waitingInput: boolean;
  visibleOutput: string;
  canStepBack: boolean;
  canStop: boolean;
  location?: Range;
  snapshot: MemorySnapshot;
  pauseState: MemoryPauseState;
  onPlay: () => void;
  onPause: () => void;
  onStepBack: () => void;
  onStepForward: () => void;
  onPlaySpeed: (speed: PlaySpeed) => void;
  onToggleIo: (enabled: boolean) => void;
  onSendInput: (text: string) => void;
  onEndInput: () => void;
  onStop: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const splitArea = useRef<HTMLDivElement>(null);
  const stackStripRef = useRef<HTMLDivElement>(null);
  const prevStackGrowth = useRef({ frames: 0, activeBoxes: 0 });
  const heapStripRef = useRef<HTMLDivElement>(null);
  const prevHeapCount = useRef(0);
  const consoleInputRef = useRef<HTMLInputElement>(null);
  const consoleOutputRef = useRef<HTMLPreElement>(null);
  const [codeSplit, setCodeSplit] = useState(CODE_SPLIT_START);
  const [staticOpen, setStaticOpen] = useState(false);
  const [stackOpen, setStackOpen] = useState(true);
  const [heapOpen, setHeapOpen] = useState(true);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [inputDraft, setInputDraft] = useState('');

  const frameCount = snapshot.stack.frames.length;
  const activeBoxCount = (snapshot.stack.frames[0]?.blocks ?? []).reduce(
    (sum, b) => sum + b.boxes.length,
    0,
  );

  useEffect(() => {
    const prev = prevStackGrowth.current;
    if (
      frameCount > prev.frames ||
      (frameCount === prev.frames && activeBoxCount > prev.activeBoxes)
    ) {
      if (stackStripRef.current) {
        stackStripRef.current.scrollLeft = stackStripRef.current.scrollWidth;
      }
    }
    prevStackGrowth.current = { frames: frameCount, activeBoxes: activeBoxCount };
  }, [frameCount, activeBoxCount]);

  const heapBlockCount = snapshot.heap.blocks.length;

  useEffect(() => {
    if (heapBlockCount > prevHeapCount.current && heapStripRef.current) {
      heapStripRef.current.scrollLeft = heapStripRef.current.scrollWidth;
    }
    prevHeapCount.current = heapBlockCount;
  }, [heapBlockCount]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const diagnosticBlockId = snapshot.diagnosticBlockId;
  const staticHasDiagnostic =
    diagnosticBlockId !== undefined &&
    snapshot.staticData.blocks.some((block) => block.id === diagnosticBlockId);
  const stackHasDiagnostic =
    diagnosticBlockId !== undefined &&
    (snapshot.stack.frames.some((frame) =>
      frame.blocks.some((block) => block.id === diagnosticBlockId),
    ) ||
      snapshot.stack.deadLocals.some((block) => block.id === diagnosticBlockId));
  const heapHasDiagnostic =
    diagnosticBlockId !== undefined &&
    snapshot.heap.blocks.some((block) => block.id === diagnosticBlockId);

  useEffect(() => {
    if (diagnosticBlockId === undefined) return;
    if (staticHasDiagnostic) setStaticOpen(true);
    if (stackHasDiagnostic) setStackOpen(true);
    if (heapHasDiagnostic) setHeapOpen(true);
  }, [diagnosticBlockId, staticHasDiagnostic, stackHasDiagnostic, heapHasDiagnostic]);

  useEffect(() => {
    if (!waitingInput) return;
    setConsoleOpen(true);
    setInputDraft('');
    consoleInputRef.current?.focus();
  }, [waitingInput]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll console output to bottom as text grows.
  useLayoutEffect(() => {
    const el = consoleOutputRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [visibleOutput]);

  const canStepForward = !busy && !waitingInput && pauseState.kind === 'running';
  const orderedFrames = snapshot.stack.frames
    .map((frame, i) => ({
      frame,
      depth: snapshot.stack.frames.length - 1 - i,
      active: i === 0,
    }))
    .reverse();
  const deadLocalGroups = groupDeadLocals(snapshot.stack.deadLocals);

  const globalBlocks = snapshot.staticData.blocks.filter((block) => block.kind === 'global');
  const stringBlocks = snapshot.staticData.blocks.filter((block) => block.kind === 'string');
  const hasStaticCaptions = stringBlocks.length > 0;

  const stackEmpty =
    orderedFrames.length === 0 &&
    snapshot.stack.deadLocals.length === 0 &&
    snapshot.stack.moreFrames === 0 &&
    snapshot.stack.moreBlocks === 0;
  const staticEmpty =
    snapshot.staticData.blocks.length === 0 && snapshot.staticData.moreBlocks === 0;
  const heapEmpty = snapshot.heap.blocks.length === 0 && snapshot.heap.moreBlocks === 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 md:p-3">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex h-full w-full flex-col overflow-hidden bg-background shadow-lg md:h-[96dvh] md:w-[96vw] md:rounded-md md:border"
      >
        <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
          <h2 id={titleId} className="mr-1 text-sm font-semibold">
            {m.memory_title()}
          </h2>
          <Button
            variant={playing ? 'secondary' : 'outline'}
            size="icon"
            className="size-8"
            aria-label={playing ? m.memory_pause() : m.memory_play()}
            title={playing ? m.memory_pause() : m.memory_play()}
            disabled={!playing && !canStepForward}
            onClick={playing ? onPause : onPlay}
          >
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>
          <Button
            variant="outline"
            size="icon"
            className="size-8"
            aria-label={m.memory_step_back()}
            title={m.memory_step_back()}
            disabled={!canStepBack}
            onClick={onStepBack}
          >
            <StepBack aria-hidden="true" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            className="size-8"
            aria-label={m.memory_step_forward()}
            title={m.memory_step_forward()}
            disabled={!canStepForward}
            onClick={onStepForward}
          >
            <StepForward aria-hidden="true" />
          </Button>
          <select
            aria-label={m.memory_speed()}
            title={m.memory_speed()}
            value={String(playSpeed)}
            onChange={(event) => {
              const matched = PLAY_SPEEDS.find((speed) => String(speed) === event.target.value);
              if (matched !== undefined) onPlaySpeed(matched);
            }}
            className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {PLAY_SPEEDS.map((speed) => (
              <option key={speed} value={String(speed)}>
                {m.memory_speed_seconds({ seconds: formatNumber(speed) })}
              </option>
            ))}
          </select>
          <Button
            variant={io ? 'secondary' : 'outline'}
            size="sm"
            role="switch"
            aria-checked={io}
            aria-label={m.memory_io_label()}
            title={m.memory_io_label()}
            className="h-8 gap-1.5 px-2.5 text-xs"
            onClick={() => onToggleIo(!io)}
          >
            <Terminal aria-hidden="true" className="size-3.5" />
            <span>{m.memory_io()}</span>
          </Button>
          <Button
            variant={canStop && busy && !waitingInput ? 'destructive' : 'outline'}
            size="icon"
            className={
              canStop && !(busy && !waitingInput)
                ? 'size-8 text-destructive hover:text-destructive'
                : 'size-8'
            }
            aria-label={m.stop()}
            title={m.stop()}
            disabled={!canStop}
            onClick={onStop}
          >
            <Square aria-hidden="true" />
          </Button>
          <span
            data-waiting={waitingInput ? 'true' : undefined}
            className={`ml-1 text-sm ${waitingInput ? 'font-medium text-foreground' : !longStep && pauseState.kind === 'diagnostic' ? 'font-medium text-destructive' : 'text-muted-foreground'}`}
          >
            {statusLabel(waitingInput, longStep, playing, pauseState)}
          </span>
          {location !== undefined && (
            <span className="font-mono text-xs text-muted-foreground">
              {`${location.file}:${location.start.line}:${location.start.column}`}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-8"
            aria-label={m.memory_close()}
            title={m.memory_close()}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </header>

        <div ref={splitArea} className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 shrink-0 flex-col" style={{ height: `${codeSplit}%` }}>
            <div className="min-h-0 flex-1">
              <Editor
                initial={code}
                label={m.memory_code_label()}
                readOnly={true}
                marker={undefined}
                pausedLine={location?.start.line}
                onChange={() => {}}
              />
            </div>
            {pauseState.kind === 'diagnostic' && (
              <div
                data-diagnostic-banner
                className="flex shrink-0 items-center gap-2 border-t bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                <AlertCircle aria-hidden="true" className="size-4 shrink-0" />
                <span>
                  <Visible text={messageOf(pauseState.diagnostic)} />
                </span>
              </div>
            )}
          </div>

          <Divider
            orientation="horizontal"
            percent={codeSplit}
            onChange={setCodeSplit}
            area={splitArea}
            min={CODE_SPLIT_MIN}
            max={CODE_SPLIT_MAX}
            label={m.memory_divider_label()}
          />

          <div className="min-h-0 flex-1 space-y-3 overflow-auto bg-console p-3">
            <MemorySection
              title={m.memory_section_static()}
              open={staticOpen}
              alert={staticHasDiagnostic && !staticOpen}
              onToggle={() => setStaticOpen((open) => !open)}
            >
              {staticEmpty ? (
                <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
              ) : (
                <MemoryStrip className="rounded border bg-background/60">
                  <div className="relative inline-flex min-w-full items-stretch gap-6 px-6 py-3">
                    <div
                      aria-hidden="true"
                      className={`mem-tape pointer-events-none absolute inset-x-0 ${hasStaticCaptions ? 'top-[72px]' : 'top-[48px]'} z-0`}
                    />
                    {globalBlocks.map((block) => {
                      const isDiagnostic = block.id === diagnosticBlockId;
                      return (
                        <div
                          key={block.id}
                          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                          className="relative z-10 flex shrink-0 flex-col gap-2"
                        >
                          {hasStaticCaptions && (
                            <div aria-hidden="true" className="h-4">
                              {'\u00a0'}
                            </div>
                          )}
                          <div className="flex items-start">
                            {block.boxes.map((box, boxIndex) => (
                              <MemoryCell
                                key={`${block.id}-${box.kind}-${box.offset}-${box.label}`}
                                box={box}
                                join={joinPosition(boxIndex, block.boxes.length)}
                                diagnostic={isDiagnostic}
                              />
                            ))}
                          </div>
                        </div>
                      );
                    })}

                    {stringBlocks.map((block) => {
                      const isDiagnostic = block.id === diagnosticBlockId;
                      return (
                        <div
                          key={block.id}
                          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                          className="relative z-10 flex shrink-0 flex-col gap-2"
                        >
                          <div className="flex h-4 w-fit items-center gap-2 whitespace-nowrap text-xs">
                            <span
                              className={`font-medium ${isDiagnostic ? 'text-destructive' : 'text-foreground'}`}
                            >
                              {m.memory_string_literal()}
                            </span>
                            {block.location !== undefined && (
                              <span className="text-muted-foreground">
                                {m.memory_line({ line: formatNumber(block.location.start.line) })}
                              </span>
                            )}
                          </div>
                          <div className="flex items-start">
                            {block.boxes.map((box, boxIndex) => (
                              <MemoryCell
                                key={`${block.id}-${box.kind}-${box.offset}-${box.label}`}
                                box={box}
                                join={joinPosition(boxIndex, block.boxes.length)}
                                diagnostic={isDiagnostic}
                              />
                            ))}
                          </div>
                        </div>
                      );
                    })}

                    {snapshot.staticData.moreBlocks > 0 && (
                      <div className="relative z-10 flex shrink-0 flex-col gap-2">
                        {hasStaticCaptions && (
                          <div aria-hidden="true" className="h-4">
                            {'\u00a0'}
                          </div>
                        )}
                        <div className="flex shrink-0 flex-col gap-1">
                          <div aria-hidden="true" className="h-5">
                            {'\u00a0'}
                          </div>
                          <div className="flex h-12 items-center rounded border border-dashed border-border bg-background/80 px-3 text-xs text-muted-foreground">
                            {m.memory_more_blocks({ count: snapshot.staticData.moreBlocks })}
                          </div>
                          <div aria-hidden="true" className="h-5">
                            {'\u00a0'}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </MemoryStrip>
              )}
            </MemorySection>

            <MemorySection
              title={m.memory_section_stack()}
              open={stackOpen}
              alert={stackHasDiagnostic && !stackOpen}
              onToggle={() => setStackOpen((open) => !open)}
            >
              {stackEmpty ? (
                <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
              ) : (
                <>
                  {(orderedFrames.length > 0 || snapshot.stack.moreFrames > 0) && (
                    <MemoryStrip
                      stripRef={stackStripRef}
                      className="rounded border bg-background/60"
                    >
                      <div className="relative inline-flex min-w-full items-stretch gap-4 px-6 py-3">
                        <div
                          aria-hidden="true"
                          className="mem-tape pointer-events-none absolute inset-x-0 top-[72px] z-0"
                        />
                        {snapshot.stack.moreFrames > 0 && (
                          <Fragment>
                            <div className="relative z-10 flex shrink-0 flex-col gap-2">
                              <div aria-hidden="true" className="h-4">
                                {'\u00a0'}
                              </div>
                              <div className="flex shrink-0 flex-col gap-1">
                                <div aria-hidden="true" className="h-5">
                                  {'\u00a0'}
                                </div>
                                <div className="flex h-12 items-center rounded border border-dashed border-border bg-background/80 px-3 text-xs text-muted-foreground">
                                  {m.memory_more_frames({ count: snapshot.stack.moreFrames })}
                                </div>
                                <div aria-hidden="true" className="h-5">
                                  {'\u00a0'}
                                </div>
                              </div>
                            </div>
                            {orderedFrames.length > 0 && (
                              <div
                                aria-hidden="true"
                                className="relative z-10 my-0.5 shrink-0 self-stretch border-l-2 border-dashed border-border"
                              />
                            )}
                          </Fragment>
                        )}
                        {orderedFrames.map(({ frame, depth, active }, pos) => (
                          <Fragment key={`${depth}-${frame.function}`}>
                            {pos > 0 && (
                              <div
                                aria-hidden="true"
                                className="mem-scope-divider relative z-10 my-0.5 shrink-0 self-stretch rounded-full"
                              />
                            )}
                            <div className="relative z-10 flex shrink-0 flex-col gap-2">
                              <div className="flex h-4 w-fit items-center gap-1.5 text-xs">
                                <span
                                  aria-hidden="true"
                                  className={`size-1.5 shrink-0 rounded-full ${active ? 'mem-scope-dot' : 'bg-muted-foreground/45'}`}
                                />
                                <span
                                  className={`font-mono font-semibold ${active ? 'mem-scope-active' : 'text-foreground'}`}
                                >
                                  {frame.function}
                                </span>
                                {frame.location !== undefined && (
                                  <span className="text-muted-foreground">
                                    {m.memory_line({
                                      line: formatNumber(frame.location.start.line),
                                    })}
                                  </span>
                                )}
                              </div>
                              {frame.blocks.length === 0 && !frame.omittedBlocks ? (
                                <EmptySlot />
                              ) : (
                                <div className="flex items-start gap-5">
                                  {frame.blocks.map((block) => {
                                    const isDiagnostic = block.id === diagnosticBlockId;
                                    return (
                                      <div
                                        key={block.id}
                                        data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                                        className="flex items-start"
                                      >
                                        {block.boxes.map((box, boxIndex) => (
                                          <MemoryCell
                                            key={`${block.id}-${box.kind}-${box.offset}-${box.label}`}
                                            box={box}
                                            join={joinPosition(boxIndex, block.boxes.length)}
                                            diagnostic={isDiagnostic}
                                          />
                                        ))}
                                      </div>
                                    );
                                  })}
                                  {frame.omittedBlocks !== undefined && frame.omittedBlocks > 0 && (
                                    <div className="flex shrink-0 flex-col gap-1">
                                      <div aria-hidden="true" className="h-5">
                                        {'\u00a0'}
                                      </div>
                                      <div className="flex h-12 items-center rounded border border-dashed bg-background/80 px-3 text-xs text-muted-foreground">
                                        {m.memory_more_blocks({ count: frame.omittedBlocks })}
                                      </div>
                                      <div aria-hidden="true" className="h-5">
                                        {'\u00a0'}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </Fragment>
                        ))}
                      </div>
                    </MemoryStrip>
                  )}

                  {deadLocalGroups.length > 0 && (
                    <MemoryStrip className="rounded border border-dashed bg-background/40">
                      <div className="relative inline-flex min-w-full items-stretch gap-4 px-6 py-3">
                        <div
                          aria-hidden="true"
                          className="mem-tape pointer-events-none absolute inset-x-0 top-[72px] z-0 opacity-60"
                        />
                        {deadLocalGroups.map((group, pos) => (
                          <Fragment
                            key={`${group.ownerFunction ?? 'local'}-${group.blocks[0]?.id ?? 0}`}
                          >
                            {pos > 0 && (
                              <div
                                aria-hidden="true"
                                className="relative z-10 my-0.5 shrink-0 self-stretch border-l-2 border-dashed border-border"
                              />
                            )}
                            <div className="relative z-10 flex shrink-0 flex-col gap-2">
                              <div className="flex h-4 w-fit items-center gap-2 text-xs text-muted-foreground">
                                {group.ownerFunction !== undefined && (
                                  <span className="font-mono font-semibold">
                                    {group.ownerFunction}
                                  </span>
                                )}
                                <span className="italic">{m.memory_out_of_scope()}</span>
                              </div>
                              <div className="flex items-start gap-4">
                                {group.blocks.map((block) => (
                                  <DeadBox
                                    key={block.id}
                                    block={block}
                                    stateLabel={m.memory_out_of_scope()}
                                    diagnostic={block.id === diagnosticBlockId}
                                  />
                                ))}
                              </div>
                            </div>
                          </Fragment>
                        ))}
                      </div>
                    </MemoryStrip>
                  )}

                  {snapshot.stack.moreBlocks > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {m.memory_more_blocks({ count: snapshot.stack.moreBlocks })}
                    </p>
                  )}
                </>
              )}
            </MemorySection>

            <MemorySection
              title={m.memory_section_heap()}
              open={heapOpen}
              alert={heapHasDiagnostic && !heapOpen}
              onToggle={() => setHeapOpen((open) => !open)}
            >
              {heapEmpty ? (
                <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
              ) : (
                <MemoryStrip stripRef={heapStripRef} className="rounded border bg-background/60">
                  <div className="relative inline-flex min-w-full items-stretch gap-6 px-6 py-3">
                    <div
                      aria-hidden="true"
                      className="mem-tape pointer-events-none absolute inset-x-0 top-[72px] z-0"
                    />
                    {snapshot.heap.blocks.map((block) => {
                      const allocator = block.allocator ?? 'malloc';
                      const isDiagnostic = block.id === diagnosticBlockId;
                      const caption = (
                        <div className="flex h-4 w-fit items-center gap-2 whitespace-nowrap text-xs">
                          <span
                            className={`font-mono font-semibold ${isDiagnostic ? 'text-destructive' : !block.alive ? 'text-muted-foreground' : 'text-foreground'}`}
                          >
                            {allocator}
                          </span>
                          <span className="text-muted-foreground">
                            {m.memory_bytes({ count: block.size })}
                          </span>
                          {block.location !== undefined && (
                            <span className="text-muted-foreground">
                              {m.memory_line({ line: formatNumber(block.location.start.line) })}
                            </span>
                          )}
                          {!block.alive && (
                            <span className="italic text-muted-foreground">{m.memory_freed()}</span>
                          )}
                        </div>
                      );

                      if (!block.alive) {
                        return (
                          <div
                            key={block.id}
                            data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                            className="relative z-10 flex shrink-0 flex-col gap-2"
                          >
                            {caption}
                            <DeadBox
                              block={block}
                              stateLabel={m.memory_freed()}
                              diagnostic={isDiagnostic}
                            />
                          </div>
                        );
                      }

                      if (block.size === 0) {
                        return (
                          <div
                            key={block.id}
                            data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                            className={`relative z-10 flex shrink-0 flex-col gap-2 ${isDiagnostic ? 'rounded outline-2 outline-offset-2 outline-destructive' : ''}`}
                          >
                            {caption}
                            <div className="flex w-40 shrink-0 flex-col gap-1">
                              <div
                                className="mem-address h-5 truncate px-1.5 text-center font-mono text-[13px] font-medium leading-5"
                                title={block.address}
                              >
                                {block.address}
                              </div>
                              <div aria-hidden="true" className="h-12" />
                              <div aria-hidden="true" className="h-5" />
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={block.id}
                          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                          className="relative z-10 flex shrink-0 flex-col gap-2"
                        >
                          {caption}
                          <div className="flex items-start">
                            {block.boxes.map((box, boxIndex) => (
                              <MemoryCell
                                key={`${block.id}-${box.kind}-${box.offset}-${box.label}`}
                                box={box}
                                join={joinPosition(boxIndex, block.boxes.length)}
                                diagnostic={isDiagnostic}
                              />
                            ))}
                          </div>
                        </div>
                      );
                    })}

                    {snapshot.heap.moreBlocks > 0 && (
                      <div className="relative z-10 flex shrink-0 flex-col gap-2">
                        <div aria-hidden="true" className="h-4">
                          {'\u00a0'}
                        </div>
                        <div className="flex shrink-0 flex-col gap-1">
                          <div aria-hidden="true" className="h-5">
                            {'\u00a0'}
                          </div>
                          <div className="flex h-12 items-center rounded border border-dashed border-border bg-background/80 px-3 text-xs text-muted-foreground">
                            {m.memory_more_blocks({ count: snapshot.heap.moreBlocks })}
                          </div>
                          <div aria-hidden="true" className="h-5">
                            {'\u00a0'}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </MemoryStrip>
              )}
            </MemorySection>

            {io && (
              <MemorySection
                title={m.console_label()}
                open={consoleOpen}
                onToggle={() => setConsoleOpen((open) => !open)}
              >
                {visibleOutput === '' && !waitingInput ? (
                  <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
                ) : (
                  <div className="overflow-hidden rounded border bg-background/60">
                    {visibleOutput !== '' && (
                      <pre
                        ref={consoleOutputRef}
                        className="max-h-48 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-sm [tab-size:8]"
                      >
                        <Visible text={visibleOutput} />
                      </pre>
                    )}
                    {waitingInput && (
                      <form
                        data-waiting="true"
                        className={`flex items-center gap-2 bg-accent/50 px-3 py-2 ${visibleOutput !== '' ? 'border-t' : ''}`}
                        onSubmit={(event) => {
                          event.preventDefault();
                          onSendInput(inputDraft);
                          setInputDraft('');
                        }}
                      >
                        <input
                          ref={consoleInputRef}
                          type="text"
                          value={inputDraft}
                          aria-label={m.console_input_label()}
                          placeholder={m.console_input_placeholder()}
                          className="min-w-0 flex-1 rounded-md border border-primary bg-background px-2.5 py-1.5 font-mono text-sm outline-none ring-1 ring-ring focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                          onChange={(event) => setInputDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (
                              event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey &&
                              !event.shiftKey &&
                              event.key.toLowerCase() === 'd'
                            ) {
                              event.preventDefault();
                              onEndInput();
                            }
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          title={m.keys_eof()}
                          aria-keyshortcuts="Control+D"
                          onClick={onEndInput}
                        >
                          {m.console_end_input()}
                        </Button>
                      </form>
                    )}
                  </div>
                )}
              </MemorySection>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
