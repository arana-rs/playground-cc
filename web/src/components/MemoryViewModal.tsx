// Modal window for the memory view (design/memory-view.md).
// M5 adds Minimal/Detailed inspection (typedef-preserving types and struct padding), pointer target
// highlighting without arrows, hover/focus details, change diffing, focus trap + single-tab-stop
// grid keyboard navigation, full aria-labels, live region announcements, and phone wrapping.
import type {
  MemoryBlock,
  MemoryBox,
  MemoryPauseState,
  MemorySnapshot,
  Range,
  SourceInput,
} from 'engine';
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
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { formatNumber, messageOf } from '../diagnostics';
import {
  boxCellId,
  buildGridRows,
  buildMemoryIndex,
  type CellChangeKind,
  type CellMeta,
  deadBlockCellId,
  diffChangedBoxes,
  type PointerTargetLabels,
  resolvePointerTarget,
  type SectionKind,
  visibleBoxesOf,
  zeroBlockCellId,
} from '../memoryViewModel';
import { m } from '../paraglide/messages';
import {
  MEMORY_DETAIL_LEVELS,
  type MemoryDetailLevel,
  PLAY_SPEEDS,
  type PlaySpeed,
} from '../preferences';
import type { MemoryStepOrigin } from '../useMemoryView';
import { Visible } from './Console';
import { Divider } from './Divider';
import { Editor } from './Editor';
import { ReadOnlyFileTabs } from './FileTabs';
import { Button } from './ui/button';

const CODE_SPLIT_START = 40;
const CODE_SPLIT_MIN = 20;
const CODE_SPLIT_MAX = 75;

const TABBABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function getTabbableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)].filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
  );
}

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

function ellipsisText(box: MemoryBox): string {
  if (box.remaining !== undefined) return m.memory_remaining_elements({ count: box.remaining });
  if (box.size > 0) return m.memory_remaining_bytes({ count: box.size });
  return m.memory_ellipsis_label();
}

function ellipsisAriaText(box: MemoryBox): string {
  if (box.remaining !== undefined) {
    return m.memory_ellipsis_aria_elements({ count: box.remaining });
  }
  if (box.size > 0) return m.memory_ellipsis_aria_bytes({ count: box.size });
  return m.memory_ellipsis_label();
}

function paddingLabelText(box: MemoryBox): string {
  return box.label !== '' ? `${m.memory_padding()} (${box.label})` : m.memory_padding();
}

function changeBoxClass(kind: CellChangeKind): string {
  switch (kind) {
    case 'initialized':
      return 'mem-box-initialized';
    case 'modified':
      return 'mem-box-modified';
    case 'deleted':
      return 'mem-box-deleted';
    case 'dangling':
      return 'mem-box-dangling';
  }
}

function changeDotClass(kind: CellChangeKind): string {
  switch (kind) {
    case 'initialized':
      return 'mem-dot-initialized';
    case 'modified':
      return 'mem-dot-modified';
    case 'deleted':
      return 'mem-dot-deleted';
    case 'dangling':
      return 'mem-dot-dangling';
  }
}

function changeStateLabel(kind: CellChangeKind): string {
  switch (kind) {
    case 'initialized':
      return m.memory_state_initialized();
    case 'modified':
      return m.memory_state_changed();
    case 'deleted':
      return m.memory_state_deleted();
    case 'dangling':
      return m.memory_state_dangling();
  }
}

function stripConst(type: string): string {
  return type
    .replace(/\bconst\b/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\*\s+\*/g, '**')
    .trim();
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

function GridRow({
  label,
  className,
  children,
}: {
  label: string;
  className: string;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: roving tabindex places focus on gridcell children per WAI-ARIA APG grid pattern.
    // biome-ignore lint/a11y/useSemanticElements: memory strips and wrapping cards cannot use HTML <tr> layout.
    <div role="row" aria-label={label} className={className}>
      {children}
    </div>
  );
}

function TapeRowsBackdrop({
  captioned = false,
  detailed = false,
  dimmed = false,
}: {
  captioned?: boolean;
  detailed?: boolean;
  dimmed?: boolean;
}) {
  return (
    <div
      aria-hidden="true"
      className={`mem-tape-rows pointer-events-none absolute inset-0 z-0 ${captioned ? 'mem-tape-rows-captioned' : ''} ${detailed ? 'mem-tape-rows-detailed' : ''} ${dimmed ? 'opacity-60' : ''}`}
    />
  );
}

function MemoryTapeCard({
  captioned = false,
  detailed = false,
  dimmed = false,
  dashed = false,
  active = false,
  header,
  children,
}: {
  captioned?: boolean;
  detailed?: boolean;
  dimmed?: boolean;
  dashed?: boolean;
  active?: boolean;
  header?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={`rounded border ${dashed ? 'border-dashed bg-background/40' : 'bg-background/60'} ${header !== undefined ? 'py-2.5' : 'py-3'} ${active ? 'border-l-2 border-l-[var(--mem-scope-active)]' : ''}`}
    >
      {header}
      <div className={`relative ${header !== undefined ? 'mt-2' : ''}`}>
        <TapeRowsBackdrop captioned={captioned} detailed={detailed} dimmed={dimmed} />
        {children}
      </div>
    </div>
  );
}

function MemoryCaption({
  title,
  titleClassName = 'text-foreground',
  dotClassName,
  meta,
  className = '',
}: {
  title?: string;
  titleClassName?: string;
  dotClassName?: string;
  meta?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex h-4 w-fit items-center gap-2 whitespace-nowrap text-xs ${className}`}>
      {dotClassName !== undefined && (
        <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${dotClassName}`} />
      )}
      {title !== undefined && (
        <span className={`font-mono font-semibold ${titleClassName}`}>{title}</span>
      )}
      {meta}
    </div>
  );
}

function MemorySection({
  title,
  open,
  alert = false,
  pointerTarget = false,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  alert?: boolean;
  pointerTarget?: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const tone = pointerTarget
    ? 'mem-section-target'
    : alert
      ? 'text-destructive hover:bg-accent/50 hover:text-destructive'
      : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground';
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        data-pointer-target={pointerTarget ? 'true' : undefined}
        onClick={onToggle}
        className={`flex w-full items-center gap-1 rounded px-1 py-1 text-left text-xs font-semibold uppercase tracking-wide outline-none focus-visible:ring-2 focus-visible:ring-ring ${tone}`}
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
  const scopeSep = label.indexOf('::');
  const prefixLen = scopeSep !== -1 ? scopeSep + 2 : 0;
  if (prefixLen > 0) {
    parts.push({ start: 0, text: label.slice(0, prefixLen), kind: 'base' });
  }
  const rest = label.slice(prefixLen);
  let cursor = 0;
  for (const match of rest.matchAll(LABEL_PART_RE)) {
    const start = match.index;
    const text = match[0];
    if (start > cursor) {
      parts.push({ start: prefixLen + cursor, text: rest.slice(cursor, start), kind: 'base' });
    }
    parts.push({
      start: prefixLen + start,
      text,
      kind: text.startsWith('[') ? 'index' : 'field',
    });
    cursor = start + text.length;
  }
  if (cursor < rest.length) {
    parts.push({ start: prefixLen + cursor, text: rest.slice(cursor), kind: 'base' });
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

interface CellInteractionProps {
  cellId: string;
  tabIndex: number;
  ariaLabel: string;
  registerRef: (id: string, el: HTMLDivElement | null) => void;
  onHover: (id: string | null) => void;
  onCellFocus: (id: string) => void;
  onCellBlur: (id: string) => void;
  onCellClick: (id: string) => void;
  onCellKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>, id: string) => void;
}

function MemoryCellFrame({
  address,
  valueBox,
  label,
  labelTitle,
  labelClassName = 'mem-label font-semibold',
  detailed = false,
  detail,
  detailTitle,
  detailClassName = 'text-muted-foreground',
  autoWidth = false,
  className = '',
  changeKind,
  diagnostic = false,
  pointerTarget = false,
  interaction,
}: {
  address?: string;
  valueBox: ReactNode | null;
  label?: ReactNode;
  labelTitle?: string;
  labelClassName?: string;
  detailed?: boolean;
  detail?: ReactNode;
  detailTitle?: string;
  detailClassName?: string;
  autoWidth?: boolean;
  className?: string;
  changeKind?: CellChangeKind;
  diagnostic?: boolean;
  pointerTarget?: boolean;
  interaction?: CellInteractionProps;
}) {
  const widthClass = autoWidth ? '' : 'w-28';
  const inner = (
    <>
      <div
        aria-hidden={address === undefined ? true : undefined}
        className="mem-address h-5 truncate px-0.5 text-center font-mono text-[11px] font-medium leading-5"
        title={address}
      >
        {address ?? '\u00a0'}
      </div>
      {valueBox === null ? <div aria-hidden="true" className="h-12" /> : valueBox}
      <div
        aria-hidden={label === undefined ? true : undefined}
        className={`h-5 truncate px-0.5 text-center font-mono text-xs leading-5 ${labelClassName}`}
        title={labelTitle}
      >
        {label ?? '\u00a0'}
      </div>
      {detailed && (
        <div
          aria-hidden={detail === undefined ? true : undefined}
          className={`h-4 truncate px-0.5 text-center font-mono text-[10px] leading-4 ${detailClassName}`}
          title={detailTitle}
        >
          {detail ?? '\u00a0'}
        </div>
      )}
    </>
  );

  if (interaction === undefined) {
    return <div className={`flex ${widthClass} shrink-0 flex-col gap-1 ${className}`}>{inner}</div>;
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: memory boxes live in flexible strips, not an HTML <td> table.
    <div
      role="gridcell"
      tabIndex={interaction.tabIndex}
      aria-label={interaction.ariaLabel}
      ref={(el) => interaction.registerRef(interaction.cellId, el)}
      onMouseEnter={() => interaction.onHover(interaction.cellId)}
      onMouseLeave={() => interaction.onHover(null)}
      onFocus={() => interaction.onCellFocus(interaction.cellId)}
      onBlur={() => interaction.onCellBlur(interaction.cellId)}
      onClick={() => interaction.onCellClick(interaction.cellId)}
      onKeyDown={(event) => interaction.onCellKeyDown(event, interaction.cellId)}
      data-changed={changeKind !== undefined ? 'true' : undefined}
      data-change={changeKind}
      data-diagnostic-block={diagnostic ? 'true' : undefined}
      data-pointer-target={pointerTarget ? 'true' : undefined}
      className={`flex ${widthClass} shrink-0 cursor-default flex-col gap-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}
    >
      {inner}
    </div>
  );
}

function MemoryCell({
  box,
  join = 'single',
  detailed = false,
  diagnostic = false,
  changeKind,
  pointerTarget = false,
  pointerSource = false,
  interaction,
}: {
  box: MemoryBox;
  join?: CellJoin;
  detailed?: boolean;
  diagnostic?: boolean;
  changeKind?: CellChangeKind;
  pointerTarget?: boolean;
  pointerSource?: boolean;
  interaction: CellInteractionProps;
}) {
  const cornerClass = joinCornerClass(join);
  const overlapClass = join === 'middle' || join === 'last' ? '-ml-px' : '';
  const sourceClass = pointerSource ? 'mem-box-source relative z-20' : '';
  const showAddress = detailed || join === 'single' || join === 'first';

  if (box.kind === 'ellipsis') {
    const remainingText = ellipsisText(box);
    const tone = diagnostic
      ? `mem-box-diagnostic relative z-10 text-destructive ${pointerTarget ? 'mem-box-target-ring' : ''}`
      : pointerTarget
        ? 'mem-box-target relative z-10 border-dashed text-foreground'
        : 'border-dashed border-border bg-background text-muted-foreground';
    return (
      <MemoryCellFrame
        detailed={detailed}
        pointerTarget={pointerTarget}
        className={overlapClass}
        interaction={interaction}
        valueBox={
          <div
            className={`flex h-12 w-full items-center justify-center ${cornerClass} border px-1.5 text-center text-xs leading-tight ${tone} ${sourceClass}`}
            title={remainingText}
          >
            <span>{remainingText}</span>
          </div>
        }
      />
    );
  }

  if (box.kind === 'padding') {
    const tone = diagnostic
      ? `mem-box-diagnostic relative z-10 italic text-destructive ${pointerTarget ? 'mem-box-target-ring' : ''}`
      : pointerTarget
        ? 'mem-box-target relative z-10 border-dashed italic text-muted-foreground'
        : 'mem-box-padding border-dashed italic text-muted-foreground';
    const sizeText = m.memory_bytes({ count: box.size });
    return (
      <MemoryCellFrame
        {...(showAddress && box.address !== undefined && { address: box.address })}
        label={m.memory_padding()}
        labelTitle={paddingLabelText(box)}
        labelClassName="italic text-muted-foreground"
        detailed={detailed}
        detail={sizeText}
        pointerTarget={pointerTarget}
        className={overlapClass}
        interaction={interaction}
        valueBox={
          <div
            className={`relative flex h-12 w-full items-center justify-center ${cornerClass} border px-1 font-mono text-sm font-medium ${tone} ${sourceClass}`}
            title={`${paddingLabelText(box)} · ${sizeText}`}
          >
            <span className="truncate">{box.value}</span>
          </div>
        }
      />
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
    ? `${
        invalid
          ? 'mem-box-diagnostic relative z-10 text-destructive'
          : unwritten
            ? 'mem-box-diagnostic relative z-10 text-muted-foreground italic'
            : 'mem-box-diagnostic relative z-10 mem-value'
      } ${pointerTarget ? 'mem-box-target-ring' : ''}`
    : invalid
      ? `relative z-10 mem-box-invalid bg-background text-destructive ${
          pointerTarget ? 'mem-box-target-ring' : ''
        }`
      : pointerTarget
        ? `mem-box-target relative z-10 ${unwritten ? 'text-muted-foreground italic' : 'mem-value'}`
        : changeKind !== undefined
          ? `${changeBoxClass(changeKind)} relative z-10 ${unwritten ? 'text-muted-foreground italic' : 'mem-value'}`
          : unwritten
            ? 'bg-background text-muted-foreground italic'
            : 'bg-background mem-value';

  const sizeText = m.memory_bytes({ count: box.size });
  const detailText =
    box.type !== undefined
      ? m.memory_detail_meta({ type: stripConst(box.type), size: sizeText })
      : sizeText;
  const detailTitle =
    box.type !== undefined ? m.memory_detail_meta({ type: box.type, size: sizeText }) : sizeText;

  return (
    <MemoryCellFrame
      {...(showAddress && box.address !== undefined && { address: box.address })}
      label={<MemoryLabel label={box.label} />}
      labelTitle={box.label}
      detailed={detailed}
      detail={detailText}
      detailTitle={detailTitle}
      detailClassName={box.type !== undefined ? 'mem-type' : 'text-muted-foreground'}
      {...(changeKind !== undefined && { changeKind })}
      pointerTarget={pointerTarget}
      className={overlapClass}
      interaction={interaction}
      valueBox={
        <div
          className={`relative flex h-12 w-full items-center justify-center ${cornerClass} border px-1 font-mono ${box.value.length > 10 ? 'text-xs' : 'text-sm'} font-medium ${boxTone} ${sourceClass}`}
          title={valueTitle}
        >
          <span className="truncate">{box.value}</span>
          {changeKind !== undefined && (
            <span
              aria-hidden="true"
              className={`${changeDotClass(changeKind)} absolute top-1.5 right-1.5 size-1.5 rounded-full`}
            />
          )}
        </div>
      }
    />
  );
}

function EmptySlot({ detailed = false }: { detailed?: boolean }) {
  return (
    <MemoryCellFrame
      detailed={detailed}
      valueBox={
        <div className="flex h-12 w-full items-center justify-center rounded border border-dashed border-border bg-background px-1.5 text-xs italic text-muted-foreground">
          {m.memory_section_empty()}
        </div>
      }
    />
  );
}

function DeadBox({
  block,
  stateLabel,
  detailed = false,
  diagnostic = false,
  changeKind,
  pointerTarget = false,
  interaction,
}: {
  block: MemoryBlock;
  stateLabel: string;
  detailed?: boolean;
  diagnostic?: boolean;
  changeKind?: CellChangeKind;
  pointerTarget?: boolean;
  interaction: CellInteractionProps;
}) {
  const deleted = changeKind === 'deleted';
  const tone = diagnostic
    ? `mem-box-diagnostic border-solid font-medium text-destructive ${pointerTarget ? 'mem-box-target-ring relative z-10' : ''}`
    : pointerTarget
      ? 'mem-box-target relative z-10 border-solid font-medium text-foreground'
      : deleted
        ? 'mem-box-deleted relative z-10 border-solid text-destructive/80'
        : 'border-dashed border-border bg-background text-muted-foreground';

  return (
    <MemoryCellFrame
      address={block.address}
      {...(block.name !== undefined && { label: block.name, labelTitle: block.name })}
      detailed={detailed}
      detail={m.memory_bytes({ count: block.size })}
      {...(changeKind !== undefined && { changeKind })}
      diagnostic={diagnostic}
      pointerTarget={pointerTarget}
      className={diagnostic || pointerTarget || deleted ? '' : 'opacity-65'}
      interaction={interaction}
      valueBox={
        <div
          className={`relative flex h-12 w-full items-center justify-center rounded border px-1.5 text-xs italic ${tone}`}
          title={stateLabel}
        >
          <span className="truncate">{stateLabel}</span>
          {changeKind !== undefined && (
            <span
              aria-hidden="true"
              className={`${changeDotClass(changeKind)} absolute top-1.5 right-1.5 size-1.5 rounded-full`}
            />
          )}
        </div>
      }
    />
  );
}

function ZeroHeapSlot({
  block,
  detailed = false,
  diagnostic = false,
  pointerTarget = false,
  interaction,
}: {
  block: MemoryBlock;
  detailed?: boolean;
  diagnostic?: boolean;
  pointerTarget?: boolean;
  interaction: CellInteractionProps;
}) {
  return (
    <MemoryCellFrame
      address={block.address}
      valueBox={null}
      detailed={detailed}
      detail={m.memory_bytes({ count: block.size })}
      pointerTarget={pointerTarget}
      className={`${pointerTarget ? 'mem-box-target-ring relative z-10' : ''} ${diagnostic ? 'text-destructive' : ''}`}
      interaction={interaction}
    />
  );
}

export function MemoryViewModal({
  files,
  busy,
  longStep,
  playing,
  playSpeed,
  detailLevel,
  io,
  waitingInput,
  visibleOutput,
  canStepBack,
  canStop,
  phone,
  location,
  snapshot,
  previousSnapshot,
  pauseSeq,
  stepOrigin,
  pauseState,
  onPlay,
  onPause,
  onStepBack,
  onStepForward,
  onPlaySpeed,
  onDetailLevel,
  onToggleIo,
  onSendInput,
  onEndInput,
  onStop,
  onClose,
}: {
  files: readonly SourceInput[];
  busy: boolean;
  longStep: boolean;
  playing: boolean;
  playSpeed: PlaySpeed;
  detailLevel: MemoryDetailLevel;
  io: boolean;
  waitingInput: boolean;
  visibleOutput: string;
  canStepBack: boolean;
  canStop: boolean;
  phone: boolean;
  location?: Range;
  snapshot: MemorySnapshot;
  previousSnapshot?: MemorySnapshot;
  pauseSeq: number;
  stepOrigin: MemoryStepOrigin;
  pauseState: MemoryPauseState;
  onPlay: () => void;
  onPause: () => void;
  onStepBack: () => void;
  onStepForward: () => void;
  onPlaySpeed: (speed: PlaySpeed) => void;
  onDetailLevel: (level: MemoryDetailLevel) => void;
  onToggleIo: (enabled: boolean) => void;
  onSendInput: (text: string) => void;
  onEndInput: () => void;
  onStop: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const splitArea = useRef<HTMLDivElement>(null);
  const consoleInputRef = useRef<HTMLInputElement>(null);
  const consoleOutputRef = useRef<HTMLPreElement>(null);
  const cellRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevLiveStatusRef = useRef<string | undefined>(undefined);
  const prevPauseSeqRef = useRef<number>(-1);

  const [codeSplit, setCodeSplit] = useState(CODE_SPLIT_START);
  const [activeFileName, setActiveFileName] = useState<string>(
    () => location?.file ?? files[0]?.name ?? 'main.c',
  );
  const [staticOpen, setStaticOpen] = useState(false);
  const [stackOpen, setStackOpen] = useState(true);
  const [heapOpen, setHeapOpen] = useState(true);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [inputDraft, setInputDraft] = useState('');
  const [hoveredCellId, setHoveredCellId] = useState<string | null>(null);
  const [focusedCellId, setFocusedCellId] = useState<string | null>(null);
  const [tappedCellId, setTappedCellId] = useState<string | null>(null);
  const [activeGridCellId, setActiveGridCellId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });

  const detailed = detailLevel === 'detailed';

  // biome-ignore lint/correctness/useExhaustiveDependencies: pauseSeq forces following the paused file after manual tab inspection.
  useEffect(() => {
    if (location?.file !== undefined && files.some((file) => file.name === location.file)) {
      setActiveFileName(location.file);
    }
  }, [pauseSeq, location?.file, files]);

  const tabItems = useMemo(
    () => files.map((file) => ({ id: file.name, name: file.name })),
    [files],
  );
  const fileNames = useMemo(() => files.map((file) => file.name), [files]);
  const currentFile = files.find((file) => file.name === activeFileName) ?? files[0];
  const pausedLine =
    location !== undefined && location.file === currentFile?.name ? location.start.line : undefined;

  const openSections = useMemo<Record<SectionKind, boolean>>(
    () => ({ static: staticOpen, stack: stackOpen, heap: heapOpen }),
    [staticOpen, stackOpen, heapOpen],
  );

  const changedCells = useMemo(
    () => diffChangedBoxes(snapshot, previousSnapshot),
    [snapshot, previousSnapshot],
  );
  const memoryIndex = useMemo(() => buildMemoryIndex(snapshot, detailed), [snapshot, detailed]);
  const gridRows = useMemo(
    () => buildGridRows(snapshot, detailed, openSections),
    [snapshot, detailed, openSections],
  );

  const targetLabels: PointerTargetLabels = {
    stringLiteral: m.memory_string_literal(),
    padding: m.memory_padding(),
    ellipsis: m.memory_ellipsis_label(),
    freed: m.memory_freed(),
    outOfScope: m.memory_out_of_scope(),
  };

  const activeCellId =
    (hoveredCellId !== null && memoryIndex.cellsById.has(hoveredCellId) ? hoveredCellId : null) ??
    (focusedCellId !== null && memoryIndex.cellsById.has(focusedCellId) ? focusedCellId : null) ??
    (tappedCellId !== null && memoryIndex.cellsById.has(tappedCellId) ? tappedCellId : null);
  const activeCell: CellMeta | undefined =
    activeCellId !== null ? memoryIndex.cellsById.get(activeCellId) : undefined;
  const activePointerTarget = resolvePointerTarget(
    activeCell?.box?.pointer,
    memoryIndex,
    openSections,
    targetLabels,
  );
  const targetCellIds = new Set(activePointerTarget?.cellIds ?? []);

  const allGridIds = new Set<string>();
  for (const row of gridRows) {
    for (const id of row) allGridIds.add(id);
  }
  const rovingCellId =
    activeGridCellId !== null && allGridIds.has(activeGridCellId)
      ? activeGridCellId
      : (gridRows[0]?.[0] ?? null);

  const registerCellRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el !== null) cellRefs.current.set(id, el);
    else cellRefs.current.delete(id);
  }, []);

  const gridPositionById = useMemo(() => {
    const map = new Map<string, { row: number; col: number }>();
    for (let r = 0; r < gridRows.length; r++) {
      const row = gridRows[r];
      if (row === undefined) continue;
      for (let c = 0; c < row.length; c++) {
        const id = row[c];
        if (id !== undefined) map.set(id, { row: r, col: c });
      }
    }
    return map;
  }, [gridRows]);

  const handleCellKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>, cellId: string) => {
      const pos = gridPositionById.get(cellId);
      if (pos === undefined) return;
      let nextRow = pos.row;
      let nextCol = pos.col;
      const currentRow = gridRows[pos.row];
      if (currentRow === undefined) return;

      switch (event.key) {
        case 'ArrowRight':
          nextCol = Math.min(currentRow.length - 1, pos.col + 1);
          break;
        case 'ArrowLeft':
          nextCol = Math.max(0, pos.col - 1);
          break;
        case 'ArrowDown': {
          nextRow = Math.min(gridRows.length - 1, pos.row + 1);
          const targetRow = gridRows[nextRow];
          if (targetRow === undefined) return;
          nextCol = Math.min(targetRow.length - 1, pos.col);
          break;
        }
        case 'ArrowUp': {
          nextRow = Math.max(0, pos.row - 1);
          const targetRow = gridRows[nextRow];
          if (targetRow === undefined) return;
          nextCol = Math.min(targetRow.length - 1, pos.col);
          break;
        }
        case 'Home':
          if (event.ctrlKey) {
            nextRow = 0;
            nextCol = 0;
          } else {
            nextCol = 0;
          }
          break;
        case 'End':
          if (event.ctrlKey) {
            nextRow = gridRows.length - 1;
            const lastRow = gridRows[nextRow];
            if (lastRow === undefined) return;
            nextCol = lastRow.length - 1;
          } else {
            nextCol = currentRow.length - 1;
          }
          break;
        default:
          return;
      }

      const nextId = gridRows[nextRow]?.[nextCol];
      if (nextId === undefined) return;
      event.preventDefault();
      if (nextId === cellId) return;
      setActiveGridCellId(nextId);
      const el = cellRefs.current.get(nextId);
      el?.focus();
      el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    [gridPositionById, gridRows],
  );

  // Focus trap, initial focus placement, Escape close, and restoration to the opener.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial = getTabbableElements(dialog)[0] ?? dialog;
    initial.focus();

    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) {
        (getTabbableElements(dialog)[0] ?? dialog).focus();
      }
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      const opener = previousFocusRef.current;
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (dialog === null) return;
      const tabbables = getTabbableElements(dialog);
      if (tabbables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = tabbables[0];
      const last = tabbables[tabbables.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && (active === first || active === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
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

  // Live region announcements: status changes always; line changes only on manual steps.
  useEffect(() => {
    const currentStatus = statusLabel(waitingInput, longStep, playing, pauseState);
    if (currentStatus !== prevLiveStatusRef.current) {
      prevLiveStatusRef.current = currentStatus;
      prevPauseSeqRef.current = pauseSeq;
      let text = currentStatus;
      if (!longStep && pauseState.kind === 'diagnostic') {
        text = `${currentStatus}. ${messageOf(pauseState.diagnostic)}`;
      } else if (
        !waitingInput &&
        !longStep &&
        !playing &&
        pauseState.kind === 'running' &&
        location !== undefined
      ) {
        text = `${currentStatus}, ${m.memory_step_announced({ file: location.file, line: formatNumber(location.start.line) })}`;
      }
      setAnnouncement((prev) => ({ text, count: prev.count + 1 }));
    } else if (pauseSeq !== prevPauseSeqRef.current) {
      prevPauseSeqRef.current = pauseSeq;
      if (stepOrigin === 'manual' && !playing && !waitingInput && !longStep) {
        const text =
          location !== undefined
            ? m.memory_step_announced({
                file: location.file,
                line: formatNumber(location.start.line),
              })
            : currentStatus;
        setAnnouncement((prev) => ({ text, count: prev.count + 1 }));
      }
    }
  }, [waitingInput, longStep, playing, pauseState, pauseSeq, stepOrigin, location]);

  const canStepForward = !busy && !waitingInput && pauseState.kind === 'running';
  const orderedFrames = snapshot.stack.frames
    .map((frame, i) => ({
      frame,
      depth: snapshot.stack.frames.length - 1 - i,
      active: i === 0,
    }))
    .reverse();

  const globalBlocks = snapshot.staticData.blocks.filter((block) => block.kind === 'global');
  const stringBlocks = snapshot.staticData.blocks.filter((block) => block.kind === 'string');

  const stackEmpty =
    orderedFrames.length === 0 &&
    snapshot.stack.deadLocals.length === 0 &&
    snapshot.stack.moreFrames === 0 &&
    snapshot.stack.moreBlocks === 0;
  const staticEmpty =
    snapshot.staticData.blocks.length === 0 && snapshot.staticData.moreBlocks === 0;
  const heapEmpty = snapshot.heap.blocks.length === 0 && snapshot.heap.moreBlocks === 0;

  const makeInteraction = (cellId: string, ariaLabel: string): CellInteractionProps => ({
    cellId,
    tabIndex: cellId === rovingCellId ? 0 : -1,
    ariaLabel,
    registerRef: registerCellRef,
    onHover: (id) => setHoveredCellId(id),
    onCellFocus: (id) => {
      setFocusedCellId(id);
      setActiveGridCellId(id);
    },
    onCellBlur: (id) => {
      setFocusedCellId((prev) => (prev === id ? null : prev));
    },
    onCellClick: (id) => {
      setActiveGridCellId(id);
      setTappedCellId((prev) => (prev === id ? null : id));
    },
    onCellKeyDown: handleCellKeyDown,
  });

  const renderBoxCell = (
    block: MemoryBlock,
    box: MemoryBox,
    boxIndex: number,
    totalBoxes: number,
    isDiagnostic: boolean,
  ) => {
    const cellId = boxCellId(block.id, box);
    const changeKind = changedCells.get(cellId);
    const isTarget = targetCellIds.has(cellId);
    const isSource = cellId === activeCellId && activePointerTarget !== undefined;

    let ariaLabel: string;
    if (box.kind === 'ellipsis') {
      ariaLabel = [ellipsisAriaText(box), ...(isDiagnostic ? [m.memory_state_diagnostic()] : [])]
        .filter(Boolean)
        .join(', ');
    } else if (box.kind === 'padding') {
      ariaLabel = [
        paddingLabelText(box),
        box.address,
        m.memory_bytes({ count: box.size }),
        box.value,
        ...(isDiagnostic ? [m.memory_state_diagnostic()] : []),
      ]
        .filter(Boolean)
        .join(', ');
    } else {
      const boxTarget = resolvePointerTarget(box.pointer, memoryIndex, openSections, targetLabels);
      ariaLabel = [
        box.label,
        box.address,
        box.value,
        ...(detailed ? [box.type, m.memory_bytes({ count: box.size })] : []),
        ...(box.kind === 'unwritten' ? [m.memory_state_unwritten()] : []),
        ...(box.pointer?.kind === 'invalid' ? [m.memory_invalid_pointer()] : []),
        ...(changeKind !== undefined ? [changeStateLabel(changeKind)] : []),
        ...(isDiagnostic ? [m.memory_state_diagnostic()] : []),
        ...(boxTarget !== undefined ? [m.memory_points_to({ target: boxTarget.targetLabel })] : []),
      ]
        .filter(Boolean)
        .join(', ');
    }

    return (
      <MemoryCell
        key={cellId}
        box={box}
        join={joinPosition(boxIndex, totalBoxes)}
        detailed={detailed}
        diagnostic={isDiagnostic}
        {...(changeKind !== undefined && { changeKind })}
        pointerTarget={isTarget}
        pointerSource={isSource}
        interaction={makeInteraction(cellId, ariaLabel)}
      />
    );
  };

  const renderDeadBox = (block: MemoryBlock, stateLabel: string, isDiagnostic: boolean) => {
    const cellId = deadBlockCellId(block.id);
    const changeKind = changedCells.get(cellId);
    const ariaLabel = [
      block.name ?? `${block.allocator ?? 'malloc'} (${m.memory_bytes({ count: block.size })})`,
      block.address,
      stateLabel,
      ...(changeKind !== undefined ? [changeStateLabel(changeKind)] : []),
      ...(isDiagnostic ? [m.memory_state_diagnostic()] : []),
    ]
      .filter(Boolean)
      .join(', ');
    return (
      <DeadBox
        key={cellId}
        block={block}
        stateLabel={stateLabel}
        detailed={detailed}
        diagnostic={isDiagnostic}
        {...(changeKind !== undefined && { changeKind })}
        pointerTarget={targetCellIds.has(cellId)}
        interaction={makeInteraction(cellId, ariaLabel)}
      />
    );
  };

  const renderZeroHeapSlot = (block: MemoryBlock, isDiagnostic: boolean) => {
    const cellId = zeroBlockCellId(block.id);
    const ariaLabel = [
      `${block.allocator ?? 'malloc'} (${m.memory_bytes({ count: 0 })})`,
      block.address,
      ...(isDiagnostic ? [m.memory_state_diagnostic()] : []),
    ]
      .filter(Boolean)
      .join(', ');
    return (
      <ZeroHeapSlot
        block={block}
        detailed={detailed}
        diagnostic={isDiagnostic}
        pointerTarget={targetCellIds.has(cellId)}
        interaction={makeInteraction(cellId, ariaLabel)}
      />
    );
  };

  const renderGlobalBlock = (block: MemoryBlock) => {
    const isDiagnostic = block.id === diagnosticBlockId;
    const boxes = visibleBoxesOf(block, detailed);
    return (
      <MemoryStrip key={block.id} className="max-w-full">
        <div
          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
          className="flex w-max items-start"
        >
          {boxes.map((box, boxIndex) =>
            renderBoxCell(block, box, boxIndex, boxes.length, isDiagnostic),
          )}
        </div>
      </MemoryStrip>
    );
  };

  const renderStringCard = (block: MemoryBlock) => {
    const isDiagnostic = block.id === diagnosticBlockId;
    const boxes = visibleBoxesOf(block, detailed);
    return (
      <div
        key={block.id}
        data-diagnostic-block={isDiagnostic ? 'true' : undefined}
        className="flex max-w-full flex-col gap-2"
      >
        <MemoryCaption
          title={m.memory_string_literal()}
          titleClassName={isDiagnostic ? 'text-destructive' : 'text-foreground'}
          meta={
            block.location !== undefined && (
              <span className="font-mono text-muted-foreground">
                <Visible
                  text={m.memory_line({
                    file: block.location.file,
                    line: String(block.location.start.line),
                  })}
                />
              </span>
            )
          }
        />
        <MemoryStrip className="max-w-full">
          <div className="flex w-max items-start">
            {boxes.map((box, boxIndex) =>
              renderBoxCell(block, box, boxIndex, boxes.length, isDiagnostic),
            )}
          </div>
        </MemoryStrip>
      </div>
    );
  };

  const renderFrameCard = (frame: (typeof orderedFrames)[number]['frame'], active: boolean) => (
    <MemoryTapeCard
      detailed={detailed}
      active={active}
      header={
        <MemoryCaption
          className="px-3"
          dotClassName={active ? 'mem-scope-dot' : 'bg-muted-foreground/45'}
          title={frame.function}
          titleClassName={active ? 'mem-scope-active' : 'text-foreground'}
          meta={
            frame.location !== undefined && (
              <span className="font-mono text-muted-foreground">
                <Visible
                  text={m.memory_line({
                    file: frame.location.file,
                    line: String(frame.location.start.line),
                  })}
                />
              </span>
            )
          }
        />
      }
    >
      {frame.blocks.length === 0 && !frame.omittedBlocks ? (
        <div className="relative z-10 px-3">
          <EmptySlot detailed={detailed} />
        </div>
      ) : (
        <GridRow
          label={frame.function}
          className="relative z-10 flex flex-wrap items-start gap-x-4 gap-y-4 px-3"
        >
          {frame.blocks.map((block) => {
            const isDiagnostic = block.id === diagnosticBlockId;
            const boxes = visibleBoxesOf(block, detailed);
            return (
              <MemoryStrip key={block.id} className="max-w-full">
                <div
                  data-diagnostic-block={isDiagnostic ? 'true' : undefined}
                  className="flex w-max items-start"
                >
                  {boxes.map((box, boxIndex) =>
                    renderBoxCell(block, box, boxIndex, boxes.length, isDiagnostic),
                  )}
                </div>
              </MemoryStrip>
            );
          })}
          {frame.omittedBlocks !== undefined && frame.omittedBlocks > 0 && (
            <MemoryCellFrame
              detailed={detailed}
              autoWidth
              valueBox={
                <div className="flex h-12 items-center rounded border border-dashed bg-background px-3 text-xs text-muted-foreground">
                  {m.memory_more_blocks({ count: frame.omittedBlocks })}
                </div>
              }
            />
          )}
        </GridRow>
      )}
    </MemoryTapeCard>
  );

  const renderHeapCard = (block: MemoryBlock) => {
    const allocator = block.allocator ?? 'malloc';
    const isDiagnostic = block.id === diagnosticBlockId;
    const caption = (
      <MemoryCaption
        title={allocator}
        titleClassName={
          isDiagnostic
            ? 'text-destructive'
            : !block.alive
              ? 'text-muted-foreground'
              : 'text-foreground'
        }
        meta={
          <>
            <span className="text-muted-foreground">{m.memory_bytes({ count: block.size })}</span>
            {block.location !== undefined && (
              <span className="font-mono text-muted-foreground">
                <Visible
                  text={m.memory_line({
                    file: block.location.file,
                    line: String(block.location.start.line),
                  })}
                />
              </span>
            )}
            {!block.alive && (
              <span className="italic text-muted-foreground">{m.memory_freed()}</span>
            )}
          </>
        }
      />
    );

    if (!block.alive) {
      return (
        <div
          key={block.id}
          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
          className="flex max-w-full flex-col gap-2"
        >
          {caption}
          <MemoryStrip className="max-w-full">
            <div className="flex w-max items-start">
              {renderDeadBox(block, m.memory_freed(), isDiagnostic)}
            </div>
          </MemoryStrip>
        </div>
      );
    }

    if (block.size === 0) {
      return (
        <div
          key={block.id}
          data-diagnostic-block={isDiagnostic ? 'true' : undefined}
          className={`flex max-w-full flex-col gap-2 ${isDiagnostic ? 'rounded outline-2 outline-offset-2 outline-destructive' : ''}`}
        >
          {caption}
          <MemoryStrip className="max-w-full">
            <div className="flex w-max items-start">{renderZeroHeapSlot(block, isDiagnostic)}</div>
          </MemoryStrip>
        </div>
      );
    }

    const boxes = visibleBoxesOf(block, detailed);
    return (
      <div
        key={block.id}
        data-diagnostic-block={isDiagnostic ? 'true' : undefined}
        className="flex max-w-full flex-col gap-2"
      >
        {caption}
        <MemoryStrip className="max-w-full">
          <div className="flex w-max items-start">
            {boxes.map((box, boxIndex) =>
              renderBoxCell(block, box, boxIndex, boxes.length, isDiagnostic),
            )}
          </div>
        </MemoryStrip>
      </div>
    );
  };

  const renderInspectorContent = () => {
    if (activeCell === undefined) {
      return <span className="text-muted-foreground">{m.memory_inspect_hint()}</span>;
    }

    const { block, box, cellKind } = activeCell;
    const isDiagnostic = block.id === diagnosticBlockId;
    const changeKind = changedCells.get(activeCell.id);
    const labelText =
      cellKind === 'dead'
        ? (block.name ?? block.allocator ?? 'malloc')
        : cellKind === 'zero'
          ? (block.allocator ?? 'malloc')
          : box?.kind === 'padding'
            ? paddingLabelText(box)
            : box?.kind === 'ellipsis'
              ? ellipsisText(box)
              : (box?.label ?? '');
    const addressText = box !== undefined ? box.address : block.address;
    const sizeBytes = box !== undefined ? box.size : block.size;
    const states: string[] = [];
    if (cellKind === 'dead') {
      states.push(block.kind === 'heap' ? m.memory_freed() : m.memory_out_of_scope());
    }
    if (box?.kind === 'unwritten') states.push(m.memory_state_unwritten());
    if (box?.pointer?.kind === 'invalid') states.push(m.memory_invalid_pointer());
    if (changeKind !== undefined) states.push(changeStateLabel(changeKind));
    if (isDiagnostic) states.push(m.memory_state_diagnostic());

    return (
      <>
        <span className="mem-label font-mono font-semibold">{labelText}</span>
        {box?.type !== undefined && <span className="mem-type font-mono">{box.type}</span>}
        <span className="text-muted-foreground">{m.memory_bytes({ count: sizeBytes })}</span>
        {addressText !== undefined && <span className="mem-address font-mono">{addressText}</span>}
        {states.length > 0 && (
          <span className={isDiagnostic ? 'font-medium text-destructive' : 'text-muted-foreground'}>
            {states.join(', ')}
          </span>
        )}
        {activePointerTarget !== undefined && (
          <span className="font-medium text-[var(--mem-target)]">
            {m.memory_points_to({ target: activePointerTarget.targetLabel })}
          </span>
        )}
      </>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 md:p-3">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="flex h-full w-full flex-col overflow-hidden bg-background shadow-lg outline-none md:h-[96dvh] md:w-[96vw] md:rounded-md md:border"
      >
        <header className="flex flex-wrap items-center gap-1.5 border-b px-2.5 py-2 md:gap-2 md:px-3">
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

        <div
          ref={splitArea}
          className={phone ? 'flex min-h-0 flex-1 flex-col' : 'flex min-h-0 flex-1 flex-row'}
        >
          <div
            className="flex min-h-0 min-w-0 shrink-0 flex-col"
            style={phone ? { height: `${codeSplit}%` } : { width: `${codeSplit}%` }}
          >
            {tabItems.length > 0 && (
              <ReadOnlyFileTabs
                files={tabItems}
                activeId={currentFile?.name ?? ''}
                onSelect={setActiveFileName}
              />
            )}
            <div className="min-h-0 flex-1">
              <Editor
                fileId={currentFile?.name ?? 'main.c'}
                fileIds={fileNames}
                initial={currentFile?.text ?? ''}
                label={m.memory_code_label()}
                readOnly={true}
                marker={undefined}
                {...(pausedLine !== undefined && { pausedLine })}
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
            orientation={phone ? 'horizontal' : 'vertical'}
            percent={codeSplit}
            onChange={setCodeSplit}
            area={splitArea}
            min={CODE_SPLIT_MIN}
            max={CODE_SPLIT_MAX}
            label={m.memory_divider_label()}
          />

          {/* biome-ignore lint/a11y/useKeyWithClickEvents: clears tap-pinned highlight on empty space click */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: clears tap-pinned highlight on empty space click */}
          <div
            className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto bg-console p-3"
            onClick={(event) => {
              if (
                event.target instanceof Element &&
                !event.target.closest('[role="gridcell"], button, input, select')
              ) {
                setTappedCellId(null);
              }
            }}
          >
            {/* biome-ignore lint/a11y/useSemanticElements: collapsible memory sections with flexible strips cannot use an HTML <table>. */}
            <div role="grid" aria-label={m.memory_grid_label()} className="space-y-3">
              <MemorySection
                title={m.memory_section_static()}
                open={staticOpen}
                alert={staticHasDiagnostic && !staticOpen}
                pointerTarget={activePointerTarget?.collapsedSection === 'static'}
                onToggle={() => setStaticOpen((open) => !open)}
              >
                {staticEmpty ? (
                  <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
                ) : (
                  <div className="space-y-2.5">
                    {globalBlocks.length > 0 && (
                      <MemoryTapeCard detailed={detailed}>
                        <GridRow
                          label={m.memory_section_static()}
                          className="relative z-10 flex flex-wrap items-start gap-x-4 gap-y-4 px-3"
                        >
                          {globalBlocks.map((block) => renderGlobalBlock(block))}
                        </GridRow>
                      </MemoryTapeCard>
                    )}
                    {stringBlocks.length > 0 && (
                      <MemoryTapeCard captioned detailed={detailed}>
                        <GridRow
                          label={m.memory_string_literal()}
                          className="relative z-10 flex flex-wrap items-start gap-x-6 gap-y-4 px-3"
                        >
                          {stringBlocks.map((block) => renderStringCard(block))}
                        </GridRow>
                      </MemoryTapeCard>
                    )}
                    {snapshot.staticData.moreBlocks > 0 && (
                      <div className="w-fit rounded border border-dashed border-border bg-background/80 px-3 py-1.5 text-xs text-muted-foreground">
                        {m.memory_more_blocks({ count: snapshot.staticData.moreBlocks })}
                      </div>
                    )}
                  </div>
                )}
              </MemorySection>

              <MemorySection
                title={m.memory_section_stack()}
                open={stackOpen}
                alert={stackHasDiagnostic && !stackOpen}
                pointerTarget={activePointerTarget?.collapsedSection === 'stack'}
                onToggle={() => setStackOpen((open) => !open)}
              >
                {stackEmpty ? (
                  <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
                ) : (
                  <div className="space-y-2.5">
                    {snapshot.stack.moreFrames > 0 && (
                      <div className="w-fit rounded border border-dashed border-border bg-background/80 px-3 py-1.5 text-xs text-muted-foreground">
                        {m.memory_more_frames({ count: snapshot.stack.moreFrames })}
                      </div>
                    )}
                    {orderedFrames.length > 0 && (
                      <div className="flex flex-col gap-2.5">
                        {orderedFrames.map(({ frame, depth, active }) => (
                          <Fragment key={`${depth}-${frame.function}`}>
                            {renderFrameCard(frame, active)}
                          </Fragment>
                        ))}
                      </div>
                    )}
                    {snapshot.stack.deadLocals.length > 0 && (
                      <MemoryTapeCard captioned detailed={detailed} dimmed dashed>
                        <GridRow
                          label={m.memory_row_dead_locals()}
                          className="relative z-10 flex flex-wrap items-start gap-x-6 gap-y-4 px-3"
                        >
                          {snapshot.stack.deadLocals.map((block) => (
                            <div key={block.id} className="flex max-w-full flex-col gap-2">
                              <MemoryCaption
                                {...(block.ownerFunction !== undefined && {
                                  title: block.ownerFunction,
                                })}
                                titleClassName="text-muted-foreground"
                                meta={
                                  <span className="italic text-muted-foreground">
                                    {m.memory_out_of_scope()}
                                  </span>
                                }
                              />
                              {renderDeadBox(
                                block,
                                m.memory_out_of_scope(),
                                block.id === diagnosticBlockId,
                              )}
                            </div>
                          ))}
                        </GridRow>
                      </MemoryTapeCard>
                    )}
                    {snapshot.stack.moreBlocks > 0 && (
                      <p className="text-xs text-muted-foreground">
                        {m.memory_more_blocks({ count: snapshot.stack.moreBlocks })}
                      </p>
                    )}
                  </div>
                )}
              </MemorySection>

              <MemorySection
                title={m.memory_section_heap()}
                open={heapOpen}
                alert={heapHasDiagnostic && !heapOpen}
                pointerTarget={activePointerTarget?.collapsedSection === 'heap'}
                onToggle={() => setHeapOpen((open) => !open)}
              >
                {heapEmpty ? (
                  <p className="text-xs text-muted-foreground">{m.memory_section_empty()}</p>
                ) : (
                  <div className="space-y-2.5">
                    <MemoryTapeCard captioned detailed={detailed}>
                      <GridRow
                        label={m.memory_section_heap()}
                        className="relative z-10 flex flex-wrap items-start gap-x-6 gap-y-4 px-3"
                      >
                        {snapshot.heap.blocks.map((block) => renderHeapCard(block))}
                      </GridRow>
                    </MemoryTapeCard>
                    {snapshot.heap.moreBlocks > 0 && (
                      <div className="w-fit rounded border border-dashed border-border bg-background/80 px-3 py-1.5 text-xs text-muted-foreground">
                        {m.memory_more_blocks({ count: snapshot.heap.moreBlocks })}
                      </div>
                    )}
                  </div>
                )}
              </MemorySection>
            </div>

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

        <footer
          data-memory-inspector
          className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t bg-background px-3 py-1.5 text-xs"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 md:flex-nowrap md:overflow-hidden">
            {renderInspectorContent()}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {location !== undefined && (
              <span className="mr-1 font-mono text-xs text-muted-foreground">
                <Visible
                  text={`${location.file}:${location.start.line}:${location.start.column}`}
                />
              </span>
            )}
            <select
              aria-label={m.memory_speed()}
              title={m.memory_speed()}
              value={String(playSpeed)}
              onChange={(event) => {
                const matched = PLAY_SPEEDS.find((speed) => String(speed) === event.target.value);
                if (matched !== undefined) onPlaySpeed(matched);
              }}
              className="h-7 rounded-md border border-input bg-background px-1.5 font-mono text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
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
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => onToggleIo(!io)}
            >
              <Terminal aria-hidden="true" className="size-3.5" />
              <span>{m.memory_io()}</span>
            </Button>
            <select
              aria-label={m.memory_detail_label()}
              title={m.memory_detail_label()}
              value={detailLevel}
              onChange={(event) => {
                const matched = MEMORY_DETAIL_LEVELS.find((level) => level === event.target.value);
                if (matched !== undefined) onDetailLevel(matched);
              }}
              className="h-7 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <option value="minimal">{m.memory_detail_minimal()}</option>
              <option value="detailed">{m.memory_detail_detailed()}</option>
            </select>
          </div>
        </footer>

        <div aria-live="polite" className="sr-only" data-memory-announcer>
          <p key={announcement.count}>{announcement.text}</p>
        </div>
      </div>
    </div>
  );
}
