// The console: the program's output as it wrote it, with control and invisible characters as marks,
// then the line that says how the run ended (design/frontend-screens.md#console).
import type { Range } from 'engine';
import { Check, Copy, CornerDownLeft } from 'lucide-react';
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatNumber, messageOf, rangeText } from '../diagnostics';
import { m } from '../paraglide/messages';
import { runKeysText } from '../shortcut';
import type { ConsoleEntry, RunStatus } from '../useRun';
import { codePoint, marksOf, pieces } from '../visible';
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
const Visible = memo(function Visible({ text }: { text: string }) {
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

function RangeLink({ range, onReveal }: { range: Range; onReveal: (range: Range) => void }) {
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => onReveal(range)}
    >
      {rangeText(range)}
    </button>
  );
}

/** The line after the output: the exit status, Stop, or the diagnostic with its call stack. */
function End({ status, onReveal }: { status: RunStatus; onReveal: (range: Range) => void }) {
  switch (status.kind) {
    case 'exited': {
      const { leaks } = status;
      if (leaks === undefined) {
        return (
          <p className="end-line text-muted-foreground">
            {m.console_exited({ status: formatNumber(status.status) })}
          </p>
        );
      }
      const more = leaks.totalBlocks - leaks.entries.length;
      return (
        <div className="end-line text-muted-foreground">
          <p>{m.console_exited({ status: formatNumber(status.status) })}</p>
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
    case 'stopped':
      return <p className="end-line text-muted-foreground">{m.console_stopped()}</p>;
    case 'diagnostic': {
      const { range, stack } = status.diagnostic;
      const more = stack === undefined ? 0 : stack.total - stack.frames.length;
      return (
        <div className="end-line text-destructive">
          <p>
            <Visible text={messageOf(status.diagnostic)} />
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
        </div>
      );
    }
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

export function Console({
  entries,
  status,
  inputClosed,
  visible = true,
  onSendInput,
  onEndInput,
  onReveal,
}: {
  /** What the program wrote, interleaved with submitted input lines. */
  entries: readonly ConsoleEntry[];
  status: RunStatus;
  inputClosed: boolean;
  /** True while the console panel is visible (false on phones when the Code tab is active). */
  visible?: boolean;
  onSendInput: (text: string) => void;
  onEndInput: () => void;
  /** Moves the editor to a range. */
  onReveal: (range: Range) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Whether scrolling follows new output: until the user scrolls up from the bottom. */
  const follow = useRef(true);
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState('');
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wasRunning = useRef(false);
  const wasPrompting = useRef(false);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const started = status.kind !== 'ready';
  const running = status.kind === 'running';
  const waitingInput = running && status.waitingInput;
  const inputDisabled = !running || inputClosed;
  const waitingActive = waitingInput && !inputClosed;
  const ended = started && !running;
  const outputChunks = entries.flatMap((entry) => (entry.kind === 'output' ? entry.chunks : []));
  const hasOutput = outputChunks.length > 0;
  const lastOutput = outputChunks.at(-1);
  const noNewline = ended && lastOutput !== undefined && !lastOutput.endsWith('\n');

  // A new run follows its output again and starts with a fresh input box.
  if (running && entries.length === 0) follow.current = true;
  useEffect(() => {
    if (running && !wasRunning.current) setDraft('');
    wasRunning.current = running;
  }, [running]);

  const shouldPrompt = waitingActive && visible;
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
            <pre className="whitespace-pre-wrap break-words font-mono [tab-size:8]">
              {entries.map((entry, i) =>
                entry.kind === 'output' ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: entries are only appended.
                  <Fragment key={i}>
                    {entry.chunks.map((chunk, j) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: chunks are only appended.
                      <Visible key={j} text={chunk} />
                    ))}
                  </Fragment>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: entries are only appended.
                  <span key={i} className="console-input-echo">
                    <Visible text={entry.text} />
                  </span>
                ),
              )}
              {noNewline && (
                // An icon, not a character: it shows the same in every font, and is never copied.
                <span
                  className="eol-mark"
                  role="img"
                  aria-label={m.console_no_newline()}
                  title={m.console_no_newline()}
                >
                  <CornerDownLeft aria-hidden="true" className="size-[0.95em]" strokeWidth={2.5} />
                </span>
              )}
            </pre>
            {ended && <End status={status} onReveal={onReveal} />}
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
          onSendInput(draft);
          setDraft('');
        }}
      >
        <input
          ref={inputRef}
          type="text"
          value={draft}
          disabled={inputDisabled}
          aria-label={m.console_input_label()}
          placeholder={inputClosed ? m.console_end_input() : m.console_input_placeholder()}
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
              if (!inputDisabled) onEndInput();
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
          onClick={onEndInput}
        >
          {m.console_end_input()}
        </Button>
      </form>
    </section>
  );
}
