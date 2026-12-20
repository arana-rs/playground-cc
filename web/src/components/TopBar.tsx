import { Bug, MemoryStick, Play, Square } from 'lucide-react';
import type { ReactNode } from 'react';
import { formatNumber } from '../diagnostics';
import { m } from '../paraglide/messages';
import { runKeys, runKeysText } from '../shortcut';
import type { RunStatus } from '../useRun';
import { SameWidth } from './SameWidth';
import { Button } from './ui/button';

export function statusText(status: RunStatus): string {
  switch (status.kind) {
    case 'ready':
      return m.status_ready();
    case 'running':
      return status.waitingInput ? m.status_waiting_input() : m.status_running();
    case 'paused':
      return m.status_paused();
    case 'exited':
      return m.status_exited({ status: formatNumber(status.status) });
    case 'stopped':
      return m.status_stopped();
    case 'diagnostic':
      return m.status_diagnostic();
  }
}

/**
 * The name, the Run, Debug, and Memory buttons, the run status (unless the page shows it elsewhere)
 * and the settings. During a plain run the Run button keeps its look and does nothing until the run
 * is stoppable, then it is Stop; it stays one element, so it keeps focus. During a debug or memory
 * view session Run, Debug, and Memory are disabled.
 */
export function TopBar({
  status,
  showStatus,
  viewing,
  onRun,
  onDebug,
  onMemory,
  onStop,
  settings,
}: {
  status: RunStatus;
  showStatus: boolean;
  viewing: boolean;
  onRun: () => void;
  onDebug: () => void;
  onMemory: () => void;
  onStop: () => void;
  settings: ReactNode;
}) {
  const running = status.kind === 'running';
  const debugging = status.kind === 'paused' || (running && Boolean(status.debug));
  const stoppable = running && !debugging && !viewing && status.stoppable;
  const blocked = debugging || viewing;
  const waiting = running && status.waitingInput;
  return (
    <header className="flex items-center gap-4 border-b px-4 py-2">
      <h1 className="font-semibold">{m.app_name()}</h1>
      <div className="flex items-center gap-2">
        <Button
          variant={stoppable ? 'destructive' : 'default'}
          size="sm"
          disabled={blocked}
          aria-disabled={running && !blocked && !stoppable ? true : undefined}
          aria-keyshortcuts={runKeys()}
          title={runKeysText()}
          className="aria-disabled:cursor-progress"
          onClick={blocked ? undefined : stoppable ? onStop : running ? undefined : onRun}
        >
          {stoppable ? <Square aria-hidden="true" /> : <Play aria-hidden="true" />}
          <SameWidth
            message={stoppable ? m.stop : m.run}
            others={[m.run, m.stop]}
            className="justify-items-center"
          />
        </Button>
        <Button variant="outline" size="sm" disabled={running || blocked} onClick={onDebug}>
          <Bug aria-hidden="true" />
          <SameWidth message={m.debug} className="justify-items-center" />
        </Button>
        <Button variant="outline" size="sm" disabled={running || blocked} onClick={onMemory}>
          <MemoryStick aria-hidden="true" />
          <SameWidth message={m.memory} className="justify-items-center" />
        </Button>
      </div>
      {/* Not live: the page's live region announces the run (design/frontend.md#accessibility). */}
      <output
        aria-live="off"
        data-waiting={waiting ? 'true' : undefined}
        className={
          waiting ? 'text-sm font-medium text-foreground' : 'text-muted-foreground text-sm'
        }
        hidden={!showStatus}
      >
        {statusText(status)}
      </output>
      <div className="ml-auto">{settings}</div>
    </header>
  );
}
