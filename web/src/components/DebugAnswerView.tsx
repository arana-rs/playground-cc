// Renders a structured `DebugAnswer` strictly as text nodes with `<Visible>` marks for control,
// bidi, and invisible characters, and clickable `<RangeLink>` references
// (design/security.md, design/frontend-screens.md#console, design/debugger.md).
import type {
  BacktraceFrame,
  BreakpointInfo,
  DebugAnswer,
  DebugValue,
  HelpTopic,
  Range,
} from 'engine';
import { Fragment } from 'react';
import { formatDebugError, formatPtypeLines, helpTopicParts } from '../debugFormat';
import { formatNumber } from '../diagnostics';
import { m } from '../paraglide/messages';
import { DiagnosticView, LeakReportView, RangeLink, Visible } from './Console';
import { CodeHighlight, DebugValueView } from './DebugHighlight';

/** Static sentinel passed only to Paraglide templates to split around a highlighted slot. */
const PLACEHOLDER = '\u0000';

function splitTemplate(template: string): [string, string] | undefined {
  const idx = template.indexOf(PLACEHOLDER);
  if (idx === -1) return undefined;
  return [template.slice(0, idx), template.slice(idx + 1)];
}

function SourceLine({ line, text }: { line: number; text: string }) {
  return (
    <div>
      <span className="dbg-line-num">
        <Visible text={formatNumber(line)} />
      </span>
      {'\t'}
      <CodeHighlight text={text} />
    </div>
  );
}

function TemplateFunction({
  template,
  fn,
  fallback,
}: {
  template: string;
  fn: string;
  fallback: string;
}) {
  const parts = splitTemplate(template);
  if (parts === undefined) return <Visible text={fallback} />;
  return (
    <>
      {parts[0] !== '' && <Visible text={parts[0]} />}
      <span className="dbg-syn-function">
        <Visible text={fn} />
      </span>
      {parts[1] !== '' && <Visible text={parts[1]} />}
    </>
  );
}

function LabeledValue({
  template,
  value,
  historyIndex,
}: {
  template: string;
  value: DebugValue;
  historyIndex?: number;
}) {
  const parts = splitTemplate(template);
  const content = (
    <>
      {historyIndex !== undefined && (
        <>
          <span className="dbg-syn-preprocessor">
            <Visible text={`$${historyIndex}`} />
          </span>
          {' = '}
        </>
      )}
      <DebugValueView value={value} />
    </>
  );
  if (parts === undefined) return content;
  return (
    <>
      {parts[0] !== '' && <Visible text={parts[0]} />}
      {content}
      {parts[1] !== '' && <Visible text={parts[1]} />}
    </>
  );
}

function HelpTopicLine({ topic }: { topic: HelpTopic }) {
  const { syntax, description } = helpTopicParts(topic);
  return (
    <>
      <span className="dbg-cmd">
        <Visible text={syntax} />
      </span>
      {description !== '' && (
        <>
          {' — '}
          <Visible text={description} />
        </>
      )}
    </>
  );
}

function FrameLine({
  frame,
  sourceLine,
  prefix,
  onReveal,
}: {
  frame: BacktraceFrame;
  sourceLine?: string;
  prefix?: string;
  onReveal: (range: Range) => void;
}) {
  return (
    <>
      <div>
        {prefix !== undefined && (
          <span className="dbg-line-num">
            <Visible text={prefix} />
          </span>
        )}
        <span className="dbg-syn-function">
          <Visible text={frame.function} />
        </span>
        {' ()'}
        {frame.range !== undefined && (
          <>
            {' '}
            <RangeLink range={frame.range} onReveal={onReveal} />
          </>
        )}
      </div>
      {sourceLine !== undefined && (
        <SourceLine line={frame.range?.start.line ?? 0} text={sourceLine} />
      )}
    </>
  );
}

function BreakpointRow({
  item,
  onReveal,
}: {
  item: BreakpointInfo;
  onReveal: (range: Range) => void;
}) {
  const typeLabel =
    item.kind === 'watchpoint' ? m.debug_bp_type_watchpoint() : m.debug_bp_type_breakpoint();
  const enabledLabel = item.enabled ? m.debug_bp_enabled_yes() : m.debug_bp_enabled_no();
  const prefix = `${String(item.id).padEnd(8)}${typeLabel.padEnd(15)}${m.debug_bp_keep().padEnd(5)}${enabledLabel.padEnd(4)}`;
  return (
    <div>
      <Visible text={prefix} />
      {item.kind === 'watchpoint' ? (
        <span className="dbg-name">
          <Visible text={item.expr ?? ''} />
        </span>
      ) : item.range !== undefined ? (
        <>
          {item.function !== undefined && (
            <>
              <TemplateFunction
                template={m.debug_bp_in({ function: PLACEHOLDER })}
                fn={item.function}
                fallback={m.debug_bp_in({ function: item.function })}
              />{' '}
            </>
          )}
          <RangeLink range={item.range} onReveal={onReveal} />
        </>
      ) : item.function !== undefined ? (
        <TemplateFunction
          template={m.debug_bp_in({ function: PLACEHOLDER })}
          fn={item.function}
          fallback={m.debug_bp_in({ function: item.function })}
        />
      ) : null}
    </div>
  );
}

export function DebugAnswerView({
  item,
  onReveal,
}: {
  item: DebugAnswer;
  onReveal: (range: Range) => void;
}) {
  switch (item.kind) {
    case 'value':
      return (
        <div className="console-debug-answer">
          {item.historyIndex !== undefined && (
            <>
              <span className="dbg-syn-preprocessor">
                <Visible text={`$${item.historyIndex}`} />
              </span>
              {' = '}
            </>
          )}
          <DebugValueView value={item.value} />
        </div>
      );
    case 'display_value':
    case 'display_set':
      return (
        <div
          className={`console-debug-answer${item.error !== undefined ? ' text-destructive' : ''}`}
        >
          <span className="dbg-line-num">
            <Visible text={`${formatNumber(item.id)}: `} />
          </span>
          <span className="dbg-name">
            <Visible text={item.expr} />
          </span>
          {' = '}
          {item.error !== undefined ? (
            <Visible text={formatDebugError(item.error)} />
          ) : item.value !== undefined ? (
            <DebugValueView value={item.value} />
          ) : null}
        </div>
      );
    case 'breakpoint_set':
      if (item.kindTag === 'watchpoint') {
        return (
          <div className="console-debug-answer">
            <Visible
              text={m.debug_watchpoint_set({
                id: formatNumber(item.id),
                expr: item.expr ?? '',
              })}
            />
          </div>
        );
      }
      if (item.range !== undefined) {
        return (
          <div className="console-debug-answer">
            <Visible text={m.debug_breakpoint_set({ id: formatNumber(item.id) })} />{' '}
            <RangeLink range={item.range} onReveal={onReveal} />
          </div>
        );
      }
      return (
        <div className="console-debug-answer">
          <Visible text={m.debug_breakpoint_set({ id: formatNumber(item.id) })} />
        </div>
      );
    case 'breakpoint_hit':
      return (
        <div className="console-debug-answer">
          <div>
            <TemplateFunction
              template={m.debug_breakpoint_hit({
                id: formatNumber(item.id),
                function: PLACEHOLDER,
              })}
              fn={item.frame.function}
              fallback={m.debug_breakpoint_hit({
                id: formatNumber(item.id),
                function: item.frame.function,
              })}
            />
            {item.frame.range !== undefined && (
              <>
                {' '}
                <RangeLink range={item.frame.range} onReveal={onReveal} />
              </>
            )}
          </div>
          {item.sourceLine !== undefined && (
            <SourceLine line={item.frame.range?.start.line ?? 0} text={item.sourceLine} />
          )}
        </div>
      );
    case 'watchpoint_hit':
      return (
        <div className="console-debug-answer">
          <div>
            <Visible
              text={m.debug_watchpoint_hit({
                id: formatNumber(item.id),
                expr: item.expr,
              })}
            />
          </div>
          <div>
            <LabeledValue
              template={m.debug_watchpoint_old({ value: PLACEHOLDER })}
              value={item.oldValue}
            />
          </div>
          <div>
            <LabeledValue
              template={m.debug_watchpoint_new({ value: PLACEHOLDER })}
              value={item.newValue}
            />
          </div>
          <FrameLine frame={item.frame} sourceLine={item.sourceLine} onReveal={onReveal} />
        </div>
      );
    case 'watchpoint_deleted':
      return (
        <div className="console-debug-answer">
          <Visible text={m.debug_watchpoint_deleted({ id: formatNumber(item.id) })} />
        </div>
      );
    case 'stopped':
      return (
        <div className="console-debug-answer">
          {item.reason === 'pause' && (
            <div>
              <Visible text={m.debug_program_paused()} />
            </div>
          )}
          <FrameLine frame={item.frame} sourceLine={item.sourceLine} onReveal={onReveal} />
          {item.returnInfo?.value !== undefined && (
            <div>
              <LabeledValue
                template={m.debug_value_returned({ value: PLACEHOLDER })}
                value={item.returnInfo.value}
                historyIndex={item.returnInfo.historyIndex}
              />
            </div>
          )}
        </div>
      );
    case 'diagnostic':
      return (
        <div className="console-debug-answer text-destructive">
          <DiagnosticView diagnostic={item.diagnostic} onReveal={onReveal} />
          {item.frame !== undefined && (
            <FrameLine
              frame={item.frame}
              sourceLine={item.sourceLine}
              prefix={`#${formatNumber(item.frame.index)}  `}
              onReveal={onReveal}
            />
          )}
        </div>
      );
    case 'program_exited':
      return (
        <div className="console-debug-answer">
          <LeakReportView status={item.status} leaks={item.leaks} onReveal={onReveal} />
        </div>
      );
    case 'program_killed':
      return (
        <div className="console-debug-answer">
          <Visible text={m.debug_program_killed()} />
        </div>
      );
    case 'program_starting':
      return (
        <div className="console-debug-answer">
          <Visible text={m.debug_program_starting()} />
        </div>
      );
    case 'breakpoints':
      if (item.items.length === 0) {
        return (
          <div className="console-debug-answer">
            <Visible text={m.debug_no_breakpoints()} />
          </div>
        );
      }
      return (
        <div className="console-debug-answer">
          <div>
            <Visible text={m.debug_bp_header()} />
          </div>
          {item.items.map((bp) => (
            <BreakpointRow key={bp.id} item={bp} onReveal={onReveal} />
          ))}
        </div>
      );
    case 'deleted':
      if (item.ids.length === 0) return null;
      return (
        <div className="console-debug-answer">
          <Visible
            text={m.debug_deleted({ ids: item.ids.map((id) => formatNumber(id)).join(', ') })}
          />
        </div>
      );
    case 'displays':
      if (item.items.length === 0) {
        return (
          <div className="console-debug-answer">
            <Visible text={m.debug_displays_empty()} />
          </div>
        );
      }
      return (
        <div className="console-debug-answer">
          <div>
            <Visible text={m.debug_displays_header()} />
          </div>
          {item.items.map((entry) => (
            <div key={entry.id}>
              <Visible text={`${formatNumber(entry.id)}: ${entry.expr}`} />
            </div>
          ))}
        </div>
      );
    case 'undisplayed':
      return (
        <div className="console-debug-answer">
          <Visible
            text={
              item.id !== undefined
                ? m.debug_undisplayed_one({ id: formatNumber(item.id) })
                : m.debug_undisplayed_all()
            }
          />
        </div>
      );
    case 'locals':
    case 'args': {
      if (item.entries.length === 0) {
        return (
          <div className="console-debug-answer">
            <Visible text={item.kind === 'locals' ? m.debug_no_locals() : m.debug_no_args()} />
          </div>
        );
      }
      return (
        <div className="console-debug-answer">
          {item.entries.map((entry, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: entries are immutable snapshots.
            <div key={i}>
              <span className="dbg-name">
                <Visible text={entry.name} />
              </span>
              {' = '}
              <DebugValueView value={entry.value} />
            </div>
          ))}
          {item.truncated && <div>...</div>}
        </div>
      );
    }
    case 'backtrace': {
      const more = item.total - item.frames.length;
      return (
        <div className="console-debug-answer">
          {item.frames.map((frame) => (
            <FrameLine
              key={frame.index}
              frame={frame}
              prefix={`#${formatNumber(frame.index)}  `}
              onReveal={onReveal}
            />
          ))}
          {more > 0 && (
            <div>
              <Visible text={m.console_more_frames({ count: more })} />
            </div>
          )}
        </div>
      );
    }
    case 'frame':
      return (
        <div className="console-debug-answer">
          <FrameLine
            frame={item.frame}
            sourceLine={item.sourceLine}
            prefix={`#${formatNumber(item.frame.index)}  `}
            onReveal={onReveal}
          />
        </div>
      );
    case 'examine':
      return (
        <div className="console-debug-answer">
          {item.lines.map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: examine lines are immutable snapshots.
            <div key={i}>
              <span className="dbg-syn-preprocessor">
                <Visible text={line.address} />
              </span>
              {':\t'}
              {line.values.map((v, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: values are immutable snapshots.
                <Fragment key={j}>
                  {j > 0 && '\t'}
                  <DebugValueView value={v} />
                </Fragment>
              ))}
            </div>
          ))}
          {item.truncated && <div>...</div>}
          {item.error !== undefined && (
            <div className="text-destructive">
              <Visible text={formatDebugError(item.error)} />
            </div>
          )}
        </div>
      );
    case 'ptype':
      return (
        <div className="console-debug-answer">
          {formatPtypeLines(item.typeText, item.body, item.truncated).map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are immutable snapshots.
            <div key={i}>
              {line.startsWith('type = ') ? (
                <>
                  {'type = '}
                  <CodeHighlight text={line.slice('type = '.length)} />
                </>
              ) : (
                <CodeHighlight text={line} />
              )}
            </div>
          ))}
        </div>
      );
    case 'list':
      return (
        <div className="console-debug-answer">
          {item.lines.map((line) => (
            <div
              key={line.line}
              className={line.current ? 'font-medium text-foreground' : undefined}
            >
              <span className={line.current ? undefined : 'dbg-line-num'}>
                <Visible text={formatNumber(line.line)} />
              </span>
              {'\t'}
              <CodeHighlight text={line.text} />
            </div>
          ))}
        </div>
      );
    case 'help':
      if (item.topic !== undefined) {
        return (
          <div className="console-debug-answer">
            <HelpTopicLine topic={item.topic} />
          </div>
        );
      }
      return (
        <div className="console-debug-answer">
          <div>
            <Visible text={m.debug_help_header()} />
          </div>
          {(item.topics ?? []).map((topic) => (
            <div key={topic}>
              <HelpTopicLine topic={topic} />
            </div>
          ))}
        </div>
      );
    case 'error':
      return (
        <div className="console-debug-answer text-destructive">
          <Visible text={formatDebugError(item.error)} />
        </div>
      );
  }
}
