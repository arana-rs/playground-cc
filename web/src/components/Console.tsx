// The console: the program's output as it wrote it, with control and invisible characters as marks,
// interleaved with stdin echoes, debugger commands and structured debugger answers, then the line
// that says how the run ended (design/frontend-screens.md#console, design/debugger.md).
import type { Diagnostic, LeakReport, Range } from 'engine';
import { Check, Copy, CornerDownLeft } from 'lucide-react';
import {
  Fragment,
  memo,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { formatNumber, messageOf, rangeText } from '../diagnostics';
import { m } from '../paraglide/messages';
import { runKeysText } from '../shortcut';
import type { ConsoleEntry, RunStatus } from '../useRun';
import { codePoint, marksOf, pieces } from '../visible';
import { DebugAnswerView } from './DebugAnswerView';
import { DebugCommandHighlight } from './DebugHighlight';
import { Button } from './ui/button';

/** How long the copy button shows that it copied. */
const COPIED_MS = 1500;

/** A lone control character's code point, which its symbol does not show; none for a run. */
function titleOf(codes: readonly number[]): string | undefined {
  const [code] = codes;
  return codes.length === 1 && code !== undefined && (code < 0x20 || code === 0x7f)
    ? codePoint(code)
    : undefined;
}

/** Text with its special characters as marks, styled apart so they never pass for program text. */
export const Visible = memo(function Visible({ text }: { text: string }) {
  return pieces(text).map((piece, i) =>
    typeof piece === 'string' ? (
      piece
    ) : (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a text never move.
        key={i}
        className="special-char"
        title={titleOf(piece.codes)}
      >
        {marksOf(piece.codes)}
      </span>
    ),
  );
});

export function RangeLink({ range, onReveal }: { range: Range; onReveal: (range: Range) => void }) {
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => onReveal(range)}
    >
      <Visible text={rangeText(range)} />
    </button>
  );
}

export function LeakReportView({
  status,
  leaks,
  onReveal,
}: {
  status: number;
  leaks?: LeakReport;
  onReveal: (range: Range) => void;
}) {
  if (leaks === undefined) {
    return <p>{m.console_exited({ status: formatNumber(status) })}</p>;
  }
  const more = leaks.totalBlocks - leaks.entries.length;
  return (
    <div>
      <p>{m.console_exited({ status: formatNumber(status) })}</p>
      <p>
        {m.console_leaks_summary({
          blocks: m.console_leak_blocks({ count: leaks.totalBlocks }),
          bytes: m.console_leak_bytes({ count: leaks.totalBytes }),
        })}
      </p>
      <ol className="ml-4">
        {leaks.entries.map((entry, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: leak entries never reorder once shown.
          <li key={i}>
            {m.console_leak_entry({ count: entry.size })}{' '}
            <RangeLink range={entry.range} onReveal={onReveal} />
          </li>
        ))}
        {more > 0 && <li>{m.console_more_leaks({ count: more })}</li>}
      </ol>
    </div>
  );
}

export function DiagnosticView({
  diagnostic,
  onReveal,
  onViewMemory,
  viewMemoryDisabled,
}: {
  diagnostic: Diagnostic;
  onReveal: (range: Range) => void;
  onViewMemory?: () => void;
  viewMemoryDisabled?: boolean;
}) {
  const { range, stack } = diagnostic;
  const more = stack === undefined ? 0 : stack.total - stack.frames.length;
  return (
    <div>
      <p>
        <Visible text={messageOf(diagnostic)} />
        {range !== undefined && (
          <>
            {' '}
            <RangeLink range={range} onReveal={onReveal} />
          </>
        )}
      </p>
      {stack !== undefined && (
        <ol className="ml-4">
          {stack.frames.map((frame, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a stack never changes once shown.
            <li key={i}>
              <Visible text={m.console_frame({ function: frame.function })} />{' '}
              <RangeLink range={frame.range} onReveal={onReveal} />
            </li>
          ))}
          {more > 0 && <li>{m.console_more_frames({ count: more })}</li>}
        </ol>
      )}
      {stack !== undefined && onViewMemory !== undefined && (
        <p className="mt-1">
          <button
            type="button"
            disabled={viewMemoryDisabled}
            className="cursor-pointer rounded-sm underline underline-offset-2 outline-none hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onViewMemory}
          >
            {m.memory_view_from_diagnostic()}
          </button>
        </p>
      )}
    </div>
  );
}

function EolMark() {
  return (
    // An icon, not a character: it shows the same in every font, and is never copied.
    <span
      className="eol-mark"
      role="img"
      aria-label={m.console_no_newline()}
      title={m.console_no_newline()}
    >
      <CornerDownLeft aria-hidden="true" className="size-[0.95em]" strokeWidth={2.5} />
    </span>
  );
}

/** The line after the output: the exit status, Stop, or the diagnostic with its call stack. */
function End({
  status,
  onReveal,
  onViewMemory,
  viewMemoryDisabled,
}: {
  status: RunStatus;
  onReveal: (range: Range) => void;
  onViewMemory?: () => void;
  viewMemoryDisabled?: boolean;
}) {
  switch (status.kind) {
    case 'exited':
      return (
        <div className="end-line text-muted-foreground">
          <LeakReportView status={status.status} leaks={status.leaks} onReveal={onReveal} />
        </div>
      );
    case 'stopped':
      return <p className="end-line text-muted-foreground">{m.console_stopped()}</p>;
    case 'diagnostic':
      return (
        <div className="end-line text-destructive">
          <DiagnosticView
            diagnostic={status.diagnostic}
            onReveal={onReveal}
            {...(onViewMemory !== undefined && { onViewMemory })}
            {...(viewMemoryDisabled !== undefined && { viewMemoryDisabled })}
          />
        </div>
      );
    default:
      return null;
  }
}

/** Copies text, also where the Clipboard API is missing (a page served over plain HTTP). */
async function copyText(text: string): Promise<void> {
  if (navigator.clipboard !== undefined) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  document.execCommand('copy');
  area.remove();
}

type PreEntry = Exclude<ConsoleEntry, { kind: 'answer' }>;

type Segment =
  | { readonly kind: 'pre'; readonly start: number; readonly items: readonly PreEntry[] }
  | {
      readonly kind: 'answer';
      readonly start: number;
      readonly entry: Extract<ConsoleEntry, { kind: 'answer' }>;
    };

function groupSegments(entries: readonly ConsoleEntry[]): readonly Segment[] {
  const segments: Segment[] = [];
  let preItems: PreEntry[] = [];
  let preStart = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as ConsoleEntry;
    if (entry.kind === 'answer') {
      if (preItems.length > 0) {
        segments.push({ kind: 'pre', start: preStart, items: preItems });
        preItems = [];
      }
      segments.push({ kind: 'answer', start: i, entry });
    } else {
      if (preItems.length === 0) preStart = i;
      preItems.push(entry);
    }
  }
  if (preItems.length > 0) {
    segments.push({ kind: 'pre', start: preStart, items: preItems });
  }
  return segments;
}

function outputNeedsEolMark(items: readonly PreEntry[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as PreEntry;
    if (item.kind === 'input') continue;
    if (item.kind !== 'output') return false;
    const lastChunk = item.chunks.at(-1);
    return lastChunk !== undefined && !lastChunk.endsWith('\n');
  }
  return false;
}

export function Console({
  entries,
  status,
  inputClosed,
  visible = true,
  commandInFlight,
  onSendInput,
  onEndInput,
  onSendCommand,
  onPause,
  onReveal,
  onViewMemory,
  viewMemoryDisabled,
}: {
  /** What the program wrote, interleaved with input echoes, commands and debugger answers. */
  entries: readonly ConsoleEntry[];
  status: RunStatus;
  inputClosed: boolean;
  /** True while the console panel is visible (false on phones when the Code tab is active). */
  visible?: boolean;
  /** Ref tracking whether a debugger command is currently awaiting its prompt reply. */
  commandInFlight?: RefObject<boolean>;
  onSendInput: (text: string) => void;
  onEndInput: () => void;
  onSendCommand?: (text: string) => void;
  onPause?: () => void;
  /** Moves the editor to a range. */
  onReveal: (range: Range) => void;
  /** Opens the memory view at a plain Run's runtime diagnostic. */
  onViewMemory?: () => void;
  viewMemoryDisabled?: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Whether scrolling follows new output: until the user scrolls up from the bottom. */
  const follow = useRef(true);
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState('');
  const history = useRef<string[]>([]);
  const historyIndex = useRef(-1);
  const savedDraft = useRef('');
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wasActive = useRef(false);
  const wasPrompting = useRef(false);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const started = status.kind !== 'ready';
  const running = status.kind === 'running';
  const paused = status.kind === 'paused';
  const debugging = paused || (running && Boolean(status.debug));
  const active = running || paused;
  const waitingInput = running && status.waitingInput;
  const inputDisabled = !paused && (!running || inputClosed);
  const waitingActive = waitingInput && !inputClosed;
  const ended = started && !running && !paused;
  const outputChunks = entries.flatMap((entry) => (entry.kind === 'output' ? entry.chunks : []));
  const hasOutput = outputChunks.length > 0;
  const segments = groupSegments(entries);

  // A new run or debug session follows its output again and starts with a fresh input box.
  if (active && entries.length === 0) follow.current = true;
  useEffect(() => {
    if (active && !wasActive.current) {
      setDraft('');
      historyIndex.current = -1;
      savedDraft.current = '';
    }
    wasActive.current = active;
  }, [active]);

  const shouldPrompt = (waitingActive || paused) && visible;
  useEffect(() => {
    if (shouldPrompt && !wasPrompting.current) {
      inputRef.current?.focus();
    }
    wasPrompting.current = shouldPrompt;
  }, [shouldPrompt]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: it scrolls after what is shown changes.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element !== null && follow.current) element.scrollTop = element.scrollHeight;
  }, [entries, status]);

  const submitCommand = () => {
    if (draft !== '') history.current.push(draft);
    historyIndex.current = -1;
    savedDraft.current = '';
    onSendCommand?.(draft);
    setDraft('');
  };

  const endOrQuit = () => {
    if (paused) {
      onSendCommand?.('quit');
      return;
    }
    onEndInput();
  };

  return (
    <section
      aria-label={m.console_label()}
      className="relative flex h-full min-h-0 flex-col bg-console"
    >
      {started && (
        <Button
          variant="ghost"
          size="icon"
          className="absolute top-1 right-3 z-10 size-8"
          disabled={!hasOutput}
          aria-label={copied ? m.console_copied() : m.console_copy()}
          title={copied ? m.console_copied() : m.console_copy()}
          onClick={() => {
            copyText(outputChunks.join('')).then(
              () => {
                setCopied(true);
                clearTimeout(copiedTimer.current);
                copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
              },
              // A denied clipboard leaves the button as it was; the output can still be selected.
              () => {},
            );
          }}
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </Button>
      )}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-auto p-3 pr-12 font-mono text-sm"
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
        }}
      >
        {started ? (
          <>
            {segments.length === 0 && (
              <pre className="whitespace-pre-wrap break-words font-mono [tab-size:8]" />
            )}
            {segments.map((segment, segIdx) => {
              if (segment.kind === 'answer') {
                return (
                  <div
                    key={segment.start}
                    className="whitespace-pre-wrap break-words font-mono [tab-size:8]"
                  >
                    <DebugAnswerView item={segment.entry.item} onReveal={onReveal} />
                  </div>
                );
              }
              const isLast = segIdx === segments.length - 1;
              const nextIsAnswer = segments[segIdx + 1]?.kind === 'answer';
              const showEol =
                (nextIsAnswer || (isLast && (ended || paused))) &&
                outputNeedsEolMark(segment.items);
              return (
                <pre
                  key={segment.start}
                  className="whitespace-pre-wrap break-words font-mono [tab-size:8]"
                >
                  {segment.items.map((entry, offset) => {
                    const key = segment.start + offset;
                    if (entry.kind === 'output') {
                      return (
                        <Fragment key={key}>
                          {entry.chunks.map((chunk, j) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: chunks are only appended.
                            <Visible key={j} text={chunk} />
                          ))}
                        </Fragment>
                      );
                    }
                    if (entry.kind === 'command') {
                      return (
                        <span key={key} className="console-command-echo">
                          <span className="dbg-prompt">{'(gdb) '}</span>
                          <DebugCommandHighlight text={entry.text} />
                          {'\n'}
                        </span>
                      );
                    }
                    return (
                      <span key={key} className="console-input-echo">
                        <Visible text={entry.text} />
                      </span>
                    );
                  })}
                  {showEol && <EolMark />}
                </pre>
              );
            })}
            {ended && (
              <End
                status={status}
                onReveal={onReveal}
                {...(onViewMemory !== undefined && { onViewMemory })}
                {...(viewMemoryDisabled !== undefined && { viewMemoryDisabled })}
              />
            )}
          </>
        ) : (
          <p className="text-muted-foreground">{m.console_hint({ keys: runKeysText() })}</p>
        )}
      </div>
      <form
        className={`flex items-center gap-2 border-t px-3 py-2 ${waitingActive ? 'bg-accent/50' : ''}`}
        data-waiting={waitingActive ? 'true' : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (inputDisabled) return;
          if (paused) {
            submitCommand();
            return;
          }
          onSendInput(draft);
          setDraft('');
        }}
      >
        {paused && (
          <span aria-hidden="true" className="dbg-prompt select-none font-mono text-sm">
            (gdb)
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          value={draft}
          disabled={inputDisabled}
          aria-label={paused ? m.console_command_label() : m.console_input_label()}
          placeholder={
            paused
              ? m.console_command_placeholder()
              : inputClosed
                ? m.console_end_input()
                : m.console_input_placeholder()
          }
          className={`min-w-0 flex-1 rounded-md border bg-background px-2.5 py-1.5 font-mono text-sm outline-none disabled:opacity-50 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] ${waitingActive ? 'border-primary ring-1 ring-ring' : 'border-input'}`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === 'd'
            ) {
              event.preventDefault();
              if (!inputDisabled) endOrQuit();
              return;
            }
            if (
              event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === 'c'
            ) {
              const inputEl = event.currentTarget;
              const hasSelection =
                inputEl.selectionStart !== inputEl.selectionEnd ||
                Boolean(window.getSelection()?.toString());
              if (hasSelection) return;
              if (debugging && (running || commandInFlight?.current)) {
                event.preventDefault();
                onPause?.();
              }
              return;
            }
            if (paused && event.key === 'ArrowUp' && history.current.length > 0) {
              event.preventDefault();
              if (historyIndex.current === -1) {
                savedDraft.current = draft;
                historyIndex.current = history.current.length - 1;
              } else if (historyIndex.current > 0) {
                historyIndex.current -= 1;
              }
              setDraft(history.current[historyIndex.current] ?? '');
              return;
            }
            if (paused && event.key === 'ArrowDown' && historyIndex.current !== -1) {
              event.preventDefault();
              if (historyIndex.current < history.current.length - 1) {
                historyIndex.current += 1;
                setDraft(history.current[historyIndex.current] ?? '');
              } else {
                historyIndex.current = -1;
                setDraft(savedDraft.current);
              }
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={inputDisabled}
          title={m.keys_eof()}
          aria-keyshortcuts="Control+D"
          onClick={endOrQuit}
        >
          {m.console_end_input()}
        </Button>
      </form>
    </section>
  );
}
