import type { Diagnostic, Range } from 'engine';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { Console } from './components/Console';
import { Divider, EDITOR_START } from './components/Divider';
import { Editor, type EditorHandle, type Marker } from './components/Editor';
import { MemoryViewModal } from './components/MemoryViewModal';
import { SameWidth } from './components/SameWidth';
import { Settings } from './components/Settings';
import { statusText, TopBar } from './components/TopBar';
import { chooseDevTemplate, DEV_TEMPLATE, DEV_TOOLS, storedDevTemplate } from './devTemplate';
import { formatNumber, messageOf } from './diagnostics';
import { m } from './paraglide/messages';
import { getLocale, type Locale } from './paraglide/runtime';
import { applyTheme, chooseLocale, chooseTheme, storedTheme, type Theme } from './preferences';
import { isRunShortcut } from './shortcut';
import { loadSavedCode, SAVE_DELAY_MS, saveCode } from './storage';
import { useMediaQuery } from './useMediaQuery';
import { useMemoryView } from './useMemoryView';
import { type RunControl, type RunStatus, useRun } from './useRun';

/** Below 768 px wide, the editor and the console are two tabs (design/frontend-screens.md#phones). */
export const PHONE = '(max-width: 767.98px)';

type Tab = 'code' | 'console';

/** What the live region says about a run's status, or nothing for a status it does not announce. */
function announcementOf(status: RunStatus, previous?: RunStatus): string | undefined {
  switch (status.kind) {
    case 'running':
      if (previous?.kind !== 'running') {
        return status.waitingInput ? m.status_waiting_input() : m.status_running();
      }
      if (!previous.waitingInput && status.waitingInput) return m.status_waiting_input();
      return undefined;
    case 'paused':
      if (previous?.kind === 'paused') return undefined;
      return status.location !== undefined
        ? `${m.status_paused()} (${m.console_range({
            line: formatNumber(status.location.start.line),
            column: formatNumber(status.location.start.column),
          })})`
        : m.status_paused();
    case 'exited': {
      const exited = m.console_exited({ status: formatNumber(status.status) });
      if (status.leaks === undefined) return exited;
      const summary = m.console_leaks_summary({
        blocks: m.console_leak_blocks({ count: status.leaks.totalBlocks }),
        bytes: m.console_leak_bytes({ count: status.leaks.totalBytes }),
      });
      return `${exited} ${summary}`;
    }
    case 'stopped':
      return m.console_stopped();
    case 'diagnostic':
      return messageOf(status.diagnostic);
    default:
      return undefined;
  }
}

/** A tab's panel on phones; on desktop the same element, with no tab. */
function panel(phone: boolean, ids: { tab: string; panel: string }) {
  return phone
    ? { id: ids.panel, role: 'tabpanel', 'aria-labelledby': ids.tab }
    : { id: ids.panel };
}

/** The Code and Console tabs on phones; the Console tab carries the run status. */
function PhoneTabs({
  tab,
  onTab,
  status,
  ids,
}: {
  tab: Tab;
  onTab: (tab: Tab) => void;
  status: RunStatus;
  ids: Record<Tab, { tab: string; panel: string }>;
}) {
  // The code tab is as wide in every language, so the console tab does not move.
  const waiting = status.kind === 'running' && status.waitingInput;
  const waitingBadge = waiting && tab !== 'console';
  const tabs: [Tab, ReactNode, string?][] = [
    ['code', <SameWidth key="code" message={m.editor_label} />],
    ['console', m.console_label(), statusText(status)],
  ];
  return (
    <div role="tablist" aria-label={m.tabs_label()} className="flex border-b">
      {tabs.map(([each, label, detail]) => (
        <button
          key={each}
          type="button"
          role="tab"
          id={ids[each].tab}
          aria-selected={tab === each}
          aria-controls={ids[each].panel}
          tabIndex={tab === each ? 0 : -1}
          className={`${each === 'code' ? 'flex-none' : 'flex-1'} -mb-px min-w-0 truncate border-b-2 border-transparent px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-selected:border-primary aria-selected:font-medium`}
          onClick={() => onTab(each)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            const other: Tab = each === 'code' ? 'console' : 'code';
            onTab(other);
            document.getElementById(ids[other].tab)?.focus();
          }}
        >
          {label}
          {each === 'console' && waitingBadge && (
            <span
              aria-hidden="true"
              className="ml-1.5 inline-block size-2 rounded-full bg-primary align-middle"
              data-waiting-badge
            />
          )}
          {detail !== undefined && (
            <>
              {' · '}
              <span
                data-waiting={waiting ? 'true' : undefined}
                className={waiting ? 'font-medium text-foreground' : 'text-muted-foreground'}
              >
                {detail}
              </span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

/** The one page: the top bar, then the editor and the console, side by side or as tabs. */
export function App({ runner }: { runner: RunControl }) {
  const [devTemplate, setDevTemplate] = useState<boolean>(() =>
    DEV_TOOLS ? storedDevTemplate() : false,
  );
  const devTemplateRef = useRef(devTemplate);
  devTemplateRef.current = devTemplate;
  const [initial] = useState(() =>
    DEV_TOOLS && storedDevTemplate() ? { code: DEV_TEMPLATE, persistent: true } : loadSavedCode(),
  );
  const code = useRef(initial.code);
  const [persistent, setPersistent] = useState(initial.persistent);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirty = useRef(false);
  const editor = useRef<EditorHandle>(null);
  const area = useRef<HTMLElement>(null);
  const {
    status,
    entries,
    inputClosed,
    debugDiagnostic,
    diagnosticReplay,
    debugging,
    commandInFlight,
    start,
    startDebug,
    sendCommand,
    sendInput,
    endInput,
    stop,
    pause,
    showDiagnostic,
  } = useRun(runner);
  /** The diagnostic marked in the editor: until the code changes or the next run starts. */
  const [marked, setMarked] = useState<Diagnostic>();
  const [locale, setLocale] = useState<Locale>(getLocale);
  const [theme, setTheme] = useState<Theme>(storedTheme);
  /** The editor's share of the width, in percent. */
  const [split, setSplit] = useState(EDITOR_START);
  const phone = useMediaQuery(PHONE);
  const [tab, setTab] = useState<Tab>('code');
  const onPreRunDiagnostic = useCallback(
    (diagnostic: Diagnostic) => {
      if (phone) setTab('console');
      showDiagnostic(diagnostic);
    },
    [phone, showDiagnostic],
  );
  const memoryView = useMemoryView(runner, onPreRunDiagnostic);
  /** The live region's text; the count makes the same text twice a new announcement. */
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });
  const prevStatus = useRef<RunStatus>(undefined);
  const id = useId();
  const ids = {
    code: { tab: `${id}-code-tab`, panel: `${id}-code` },
    console: { tab: `${id}-console-tab`, panel: `${id}-console` },
  };

  useLayoutEffect(() => applyTheme(theme), [theme]);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.title = m.app_name();
  }, [locale]);

  useEffect(() => {
    if (status.kind === 'diagnostic' && status.diagnostic.range !== undefined) {
      setMarked(status.diagnostic);
    }
    const text = announcementOf(status, prevStatus.current);
    prevStatus.current = status;
    if (text !== undefined) setAnnouncement((before) => ({ text, count: before.count + 1 }));
  }, [status]);

  const prevDebugDiagnostic = useRef<Diagnostic>(undefined);
  useEffect(() => {
    if (debugDiagnostic !== undefined) {
      setMarked(debugDiagnostic.range !== undefined ? debugDiagnostic : undefined);
    } else if (
      debugging ||
      (prevDebugDiagnostic.current !== undefined && status.kind !== 'diagnostic')
    ) {
      setMarked(undefined);
    }
    prevDebugDiagnostic.current = debugDiagnostic;
  }, [debugDiagnostic, debugging, status.kind]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the message is translated, so it follows the language.
  const marker = useMemo<Marker | undefined>(
    () =>
      marked?.range === undefined ? undefined : { range: marked.range, message: messageOf(marked) },
    [marked, locale],
  );

  const flushSave = useCallback(() => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    if (devTemplateRef.current || !dirty.current) return;
    dirty.current = false;
    setPersistent(saveCode(code.current));
  }, []);

  const toggleDevTemplate = useCallback((enabled: boolean) => {
    if (!DEV_TOOLS) return;
    chooseDevTemplate(enabled);
    devTemplateRef.current = enabled;
    setDevTemplate(enabled);
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    dirty.current = false;
    setMarked(undefined);
    if (enabled) {
      code.current = DEV_TEMPLATE;
      setPersistent(true);
      editor.current?.setCode(DEV_TEMPLATE);
    } else {
      const restored = loadSavedCode();
      code.current = restored.code;
      setPersistent(restored.persistent);
      editor.current?.setCode(restored.code);
    }
  }, []);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushSave();
    };
    window.addEventListener('pagehide', flushSave);
    window.addEventListener('beforeunload', flushSave);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flushSave);
      window.removeEventListener('beforeunload', flushSave);
      document.removeEventListener('visibilitychange', onHide);
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    };
  }, [flushSave]);

  const run = () => {
    setMarked(undefined);
    if (phone) setTab('console');
    start(code.current);
  };
  const debug = () => {
    setMarked(undefined);
    if (phone) setTab('console');
    startDebug(code.current);
  };
  const openMemory = () => {
    setMarked(undefined);
    memoryView.startView(code.current);
  };
  const reveal = (range: Range) => {
    // On phones the editor shows first, so it can take the focus.
    if (phone) flushSync(() => setTab('code'));
    editor.current?.reveal(range);
  };

  // Ctrl+Enter anywhere on the page, before CodeMirror's own binding for those keys sees it.
  const latest = useRef({ status, debugging, viewing: memoryView.viewing, run, stop });
  latest.current = { status, debugging, viewing: memoryView.viewing, run, stop };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isRunShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      // A held key repeats; it would turn a Run into a Stop a second later.
      if (event.repeat) return;
      const { status, debugging, viewing, run, stop } = latest.current;
      if (debugging || viewing) return;
      if (status.kind !== 'running') run();
      else if (status.stoppable) stop();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, []);

  return (
    <div className="flex h-dvh flex-col">
      <TopBar
        status={status}
        showStatus={!phone}
        viewing={memoryView.viewing}
        onRun={run}
        onDebug={debug}
        onMemory={openMemory}
        onStop={stop}
        settings={
          <Settings
            locale={locale}
            theme={theme}
            devTemplate={devTemplate}
            devTemplateDisabled={
              status.kind === 'running' || status.kind === 'paused' || memoryView.viewing
            }
            onLocale={(next) => {
              chooseLocale(next);
              setLocale(next);
            }}
            onTheme={(next) => {
              chooseTheme(next);
              setTheme(next);
            }}
            onDevTemplate={toggleDevTemplate}
          />
        }
      />
      {!persistent && (
        <p role="note" className="border-b bg-muted/50 px-4 py-1.5 text-xs text-muted-foreground">
          {m.storage_unavailable()}
        </p>
      )}
      {phone && <PhoneTabs tab={tab} onTab={setTab} status={status} ids={ids} />}
      <main ref={area} className="flex min-h-0 flex-1">
        <div
          {...panel(phone, ids.code)}
          hidden={phone && tab !== 'code'}
          className={phone ? 'min-w-0 flex-1' : 'min-w-0 shrink-0'}
          style={phone ? undefined : { width: `${split}%` }}
        >
          <Editor
            ref={editor}
            initial={initial.code}
            label={m.editor_label()}
            readOnly={status.kind === 'running' || status.kind === 'paused' || memoryView.viewing}
            marker={marker}
            pausedLine={status.kind === 'paused' ? status.location?.start.line : undefined}
            onChange={(text) => {
              code.current = text;
              setMarked(undefined);
              if (devTemplateRef.current) return;
              dirty.current = true;
              clearTimeout(saveTimer.current);
              saveTimer.current = setTimeout(flushSave, SAVE_DELAY_MS);
            }}
          />
        </div>
        {!phone && <Divider percent={split} onChange={setSplit} area={area} />}
        <div
          {...panel(phone, ids.console)}
          hidden={phone && tab !== 'console'}
          className="min-w-0 flex-1"
        >
          <Console
            entries={entries}
            status={status}
            inputClosed={inputClosed}
            visible={!phone || tab === 'console'}
            commandInFlight={commandInFlight}
            onSendInput={sendInput}
            onEndInput={endInput}
            onSendCommand={sendCommand}
            onPause={pause}
            onReveal={reveal}
            {...(diagnosticReplay !== undefined && {
              onViewMemory: () => {
                setMarked(undefined);
                memoryView.startViewFromDiagnostic(diagnosticReplay);
              },
              viewMemoryDisabled: status.kind === 'running' || debugging || memoryView.viewing,
            })}
          />
        </div>
      </main>
      {memoryView.open &&
        memoryView.snapshot !== undefined &&
        memoryView.pauseState !== undefined && (
          <MemoryViewModal
            code={memoryView.code}
            busy={memoryView.busy}
            longStep={memoryView.longStep}
            playing={memoryView.playing}
            playSpeed={memoryView.playSpeed}
            detailLevel={memoryView.detailLevel}
            io={memoryView.io}
            waitingInput={memoryView.waitingInput}
            visibleOutput={memoryView.visibleOutput}
            canStepBack={memoryView.canStepBack}
            canStop={memoryView.canStop}
            phone={phone}
            {...(memoryView.location !== undefined && { location: memoryView.location })}
            snapshot={memoryView.snapshot}
            {...(memoryView.previousSnapshot !== undefined && {
              previousSnapshot: memoryView.previousSnapshot,
            })}
            pauseSeq={memoryView.pauseSeq}
            stepOrigin={memoryView.stepOrigin}
            pauseState={memoryView.pauseState}
            onPlay={memoryView.play}
            onPause={memoryView.pause}
            onStepBack={memoryView.stepBack}
            onStepForward={memoryView.stepForward}
            onPlaySpeed={memoryView.setPlaySpeed}
            onDetailLevel={memoryView.setDetailLevel}
            onToggleIo={memoryView.toggleIo}
            onSendInput={memoryView.sendInput}
            onEndInput={memoryView.endInput}
            onStop={memoryView.stopProgram}
            onClose={memoryView.close}
          />
        )}
      <div aria-live="polite" className="sr-only" data-announcer>
        <p key={announcement.count}>{announcement.text}</p>
      </div>
    </div>
  );
}
