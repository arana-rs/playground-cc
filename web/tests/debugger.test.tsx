// @vitest-environment jsdom
import { diagnosticCount } from '@codemirror/lint';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Range } from 'engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, PHONE } from '../src/App';
import { formatDebugError, formatDebugValue } from '../src/debugFormat';
import { FakeRunner } from './fake-runner';
import { setMedia } from './media';

const at = (line: number, start: number, end = start): Range => ({
  file: 'main.c',
  start: { line, column: start },
  end: { line, column: end },
});

function setup(options?: { phone?: boolean; locale?: 'en' | 'es' }) {
  if (options?.phone) setMedia(PHONE, true);
  if (options?.locale !== undefined) {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([options.locale]);
  }
  const runner = new FakeRunner();
  const result = render(<App runner={runner} />);
  const view = EditorView.findFromDOM(
    result.container.querySelector('.cm-editor') as HTMLElement,
  ) as EditorView;
  const isEs = options?.locale === 'es';
  const consoleEl = () => screen.getByRole('region', { name: isEs ? 'Consola' : 'Console' });
  const runButton = () =>
    screen.getByRole('button', { name: isEs ? 'Ejecutar' : 'Run' }) as HTMLButtonElement;
  const debugButton = () =>
    screen.getByRole('button', { name: isEs ? 'Depurar' : 'Debug' }) as HTMLButtonElement;
  const startDebug = (location?: Range) => {
    fireEvent.click(debugButton());
    act(() => runner.lastDebug.prompt?.(location));
  };
  const commandInput = () =>
    screen.getByRole('textbox', {
      name: isEs ? 'Comando del depurador' : 'Debugger command',
    }) as HTMLInputElement;
  const submitCommand = (text: string) => {
    const input = commandInput();
    fireEvent.change(input, { target: { value: text } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
  };
  return {
    runner,
    view,
    consoleEl,
    runButton,
    debugButton,
    startDebug,
    commandInput,
    submitCommand,
    ...result,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Debug button and session controls', () => {
  it('renders Debug button next to Run in both en and es', () => {
    const en = setup({ locale: 'en' });
    expect(en.runButton().nextElementSibling).toBe(en.debugButton());
    expect(en.debugButton().disabled).toBe(false);
    cleanup();
    vi.restoreAllMocks();

    const es = setup({ locale: 'es' });
    expect(es.runButton().nextElementSibling).toBe(es.debugButton());
    expect(es.debugButton().disabled).toBe(false);
  });

  it('disables Run, Debug, Ctrl+Enter, makes editor read-only, shows (gdb) prompt and Paused status', () => {
    const { runner, view, runButton, debugButton, startDebug, commandInput } = setup();
    startDebug();

    expect(runButton().disabled).toBe(true);
    expect(debugButton().disabled).toBe(true);
    expect(view.state.readOnly).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Paused');
    expect(screen.getByText('(gdb)')).toBeDefined();
    expect(commandInput().disabled).toBe(false);

    // Ctrl+Enter does nothing during a debug session.
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true });
    expect(runner.runs).toHaveLength(0);
    expect(runner.stops).toBe(0);

    // Re-enabled when session ends.
    act(() => runner.lastDebug.ended({ reason: 'stopped' }));
    expect(runButton().disabled).toBe(false);
    expect(debugButton().disabled).toBe(false);
    expect(view.state.readOnly).toBe(false);
    expect(screen.getByRole('status').textContent).toBe('Stopped');
  });

  it('shows Pausado status in Spanish', () => {
    const { startDebug } = setup({ locale: 'es' });
    startDebug();
    expect(screen.getByRole('status').textContent).toBe('Pausado');
    expect(screen.getByText('(gdb)')).toBeDefined();
  });
});

describe('Debugger console formatting and security', () => {
  it('echoes commands, styles debugger answers, and formats unknown command in en with exact double space', () => {
    const { runner, consoleEl, startDebug, submitCommand } = setup({ locale: 'en' });
    startDebug();
    submitCommand('foo');
    expect(runner.commands).toEqual(['foo']);
    act(() => {
      runner.lastDebug.answers?.([
        { kind: 'error', error: { code: 'unknown_command', args: { command: 'foo' } } },
      ]);
      runner.lastDebug.prompt?.();
    });

    const echo = consoleEl().querySelector('.console-command-echo');
    expect(echo?.textContent).toBe('(gdb) foo\n');

    const answer = consoleEl().querySelector('.console-debug-answer');
    expect(answer?.textContent).toBe('Undefined command: "foo".  Try "help".');
  });

  it('formats Spanish debugger messages while keeping command names in English', () => {
    const { runner, consoleEl, startDebug, submitCommand } = setup({ locale: 'es' });
    startDebug();
    submitCommand('foo');
    act(() => {
      runner.lastDebug.answers?.([
        { kind: 'error', error: { code: 'unknown_command', args: { command: 'foo' } } },
        { kind: 'help', topics: ['break', 'next', 'print'] },
      ]);
      runner.lastDebug.prompt?.();
    });

    const answers = [...consoleEl().querySelectorAll('.console-debug-answer')].map(
      (el) => el.textContent,
    );
    expect(answers[0]).toBe('Comando desconocido: "foo".  Prueba "help".');
    expect(answers[1]).toContain('break LOC (b) —');
    expect(answers[1]).toContain('next [n] (n) —');
    expect(answers[1]).toContain('print[/f] EXPR (p) —');
  });

  it('renders control and bidi invisible chars as ASCII marks in command echoes and answers', () => {
    const { runner, consoleEl, startDebug, submitCommand } = setup();
    startDebug();
    const evil = `a\u202e\x01<b>hi</b>`;
    submitCommand(evil);
    act(() => {
      runner.lastDebug.answers?.([
        { kind: 'value', historyIndex: 1, value: { kind: 'string', text: evil } },
      ]);
      runner.lastDebug.prompt?.();
    });

    const echo = consoleEl().querySelector('.console-command-echo');
    expect(echo?.textContent).toBe('(gdb) aU+202E \\x01<b>hi</b>\n');
    expect(echo?.querySelector('b')).toBeNull();
    expect(echo?.querySelector('.special-char')).not.toBeNull();

    const answer = consoleEl().querySelector('.console-debug-answer');
    expect(answer?.textContent).toBe('$1 = "aU+202E \\x01<b>hi</b>"');
    expect(answer?.querySelector('b')).toBeNull();
    expect(answer?.querySelector('.special-char')).not.toBeNull();
  });

  it('copies only program output, excluding command echoes, answers, and input echoes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { runner, startDebug, submitCommand } = setup();
    startDebug();
    submitCommand('run');
    act(() => {
      runner.lastDebug.answers?.([{ kind: 'program_starting' }]);
      runner.lastDebug.output('hello ');
      runner.lastDebug.waitingInput?.();
    });
    const input = screen.getByRole('textbox', { name: 'Input' });
    fireEvent.change(input, { target: { value: 'world' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    act(() => {
      runner.lastDebug.output('!\n');
      runner.lastDebug.answers?.([{ kind: 'program_exited', status: 0 }]);
      runner.lastDebug.prompt?.();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Copy output' }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('hello !\n');
  });

  it('shows .eol-mark when output before an answer or pause does not end with a newline', () => {
    const { runner, consoleEl, startDebug } = setup();
    startDebug();
    act(() => {
      runner.lastDebug.output('partial');
      runner.lastDebug.prompt?.(at(2, 1));
    });
    expect(consoleEl().querySelector('.eol-mark')).not.toBeNull();

    act(() => {
      runner.lastDebug.answers?.([
        { kind: 'breakpoint_hit', id: 1, frame: { index: 0, function: 'main', range: at(2, 1) } },
      ]);
      runner.lastDebug.prompt?.(at(2, 1));
    });
    expect(consoleEl().querySelectorAll('.eol-mark').length).toBeGreaterThanOrEqual(1);
  });
});

describe('Editor paused line, diagnostics, and links', () => {
  it('highlights .cm-pausedLine on the paused line, updates it, and clears it', () => {
    const { runner, container, startDebug } = setup();
    startDebug(at(5, 3));
    const pausedLines = () => container.querySelectorAll('.cm-pausedLine');
    expect(pausedLines()).toHaveLength(1);
    expect(pausedLines()[0]?.textContent).toContain('names');

    act(() => runner.lastDebug.prompt?.(at(6, 3)));
    expect(pausedLines()).toHaveLength(1);
    expect(pausedLines()[0]?.textContent).toContain('head');

    // No location clears it.
    act(() => runner.lastDebug.prompt?.());
    expect(pausedLines()).toHaveLength(0);

    // Put it back, then end session -> cleared.
    act(() => runner.lastDebug.prompt?.(at(5, 3)));
    expect(pausedLines()).toHaveLength(1);
    act(() => runner.lastDebug.ended({ reason: 'stopped' }));
    expect(pausedLines()).toHaveLength(0);
  });

  it('adds error marker on runtime diagnostic answer and clears it on run/start/kill/session end', () => {
    const { runner, view, container, startDebug } = setup();
    const diag = {
      code: 'ub.division_by_zero' as const,
      args: {},
      range: at(7, 3, 15),
    };

    const emitDiag = () => {
      act(() => {
        runner.lastDebug.answers?.([{ kind: 'diagnostic', diagnostic: diag }]);
        runner.lastDebug.prompt?.(at(25, 3));
      });
    };

    startDebug();
    emitDiag();
    expect(diagnosticCount(view.state)).toBe(1);
    expect(container.querySelector('.cm-lintRange-error')).not.toBeNull();

    // Clears on program_starting (run / start)
    act(() => runner.lastDebug.answers?.([{ kind: 'program_starting' }]));
    expect(diagnosticCount(view.state)).toBe(0);

    // Clears on program_killed (kill)
    emitDiag();
    expect(diagnosticCount(view.state)).toBe(1);
    act(() => runner.lastDebug.answers?.([{ kind: 'program_killed' }]));
    expect(diagnosticCount(view.state)).toBe(0);

    // Clears on session end
    emitDiag();
    expect(diagnosticCount(view.state)).toBe(1);
    act(() => runner.lastDebug.ended({ reason: 'stopped' }));
    expect(diagnosticCount(view.state)).toBe(0);
  });

  it('moves editor selection when clicking a range link in a debugger answer', () => {
    const { runner, view, startDebug } = setup();
    startDebug();
    const target = at(1, 1, 9);
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'backtrace',
          total: 1,
          selected: 0,
          frames: [{ index: 0, function: 'main', range: target }],
        },
      ]);
      runner.lastDebug.prompt?.(target);
    });
    fireEvent.click(screen.getByRole('button', { name: 'main.c, line 1, column 1' }));
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(8);
  });

  it('on phone, shows Console · Paused tab and clicking range link switches to Code tab without stealing focus back', () => {
    const { runner, view, startDebug } = setup({ phone: true });
    startDebug();
    const consoleTab = screen.getByRole('tab', { name: /Console/ });
    expect(consoleTab.textContent).toBe('Console · Paused');
    expect(consoleTab.getAttribute('aria-selected')).toBe('true');

    const target = at(1, 1, 9);
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'breakpoint_hit',
          id: 1,
          frame: { index: 0, function: 'main', range: target },
        },
      ]);
      runner.lastDebug.prompt?.(target);
    });
    const cmdInput = screen.getByRole('textbox', { name: 'Debugger command' });
    fireEvent.click(screen.getByRole('button', { name: 'main.c, line 1, column 1' }));

    const codeTab = screen.getByRole('tab', { name: 'Code' });
    expect(codeTab.getAttribute('aria-selected')).toBe('true');
    expect(view.hasFocus).toBe(true);
    expect(document.activeElement).not.toBe(cmdInput);
  });
});

describe('Keyboard shortcuts and command history', () => {
  it('handles Ctrl+C: respects text selection, pauses when running/in-flight, no-ops at prompt', () => {
    const { runner, startDebug, commandInput, submitCommand } = setup();
    startDebug();

    // At prompt with nothing in flight -> does nothing.
    const promptEv = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    commandInput().dispatchEvent(promptEv);
    expect(promptEv.defaultPrevented).toBe(false);
    expect(runner.stops).toBe(0);

    // Command in flight (still paused status while waiting) -> pauses if no selection.
    submitCommand('continue');
    const inFlightWithSel = commandInput();
    fireEvent.change(inFlightWithSel, { target: { value: 'abc' } });
    inFlightWithSel.setSelectionRange(0, 2);
    const selEv = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    inFlightWithSel.dispatchEvent(selEv);
    expect(selEv.defaultPrevented).toBe(false);
    expect(runner.stops).toBe(0);

    // Clear selection -> now Ctrl+C calls pause and prevents default.
    inFlightWithSel.setSelectionRange(1, 1);
    const pauseEv = new KeyboardEvent('keydown', {
      key: 'c',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    inFlightWithSel.dispatchEvent(pauseEv);
    expect(pauseEv.defaultPrevented).toBe(true);
    expect(runner.stops).toBe(1);
  });

  it('sends quit on Ctrl+D and End of input button at the (gdb) prompt', () => {
    const { runner, startDebug, commandInput } = setup();
    startDebug();

    fireEvent.keyDown(commandInput(), { key: 'd', ctrlKey: true });
    expect(runner.commands).toEqual(['quit']);

    fireEvent.click(screen.getByRole('button', { name: 'End of input' }));
    expect(runner.commands).toEqual(['quit', 'quit']);
  });

  it('recalls command history with ArrowUp and ArrowDown and restores draft', () => {
    const { runner, startDebug, commandInput, submitCommand } = setup();
    startDebug();

    submitCommand('break main');
    act(() => runner.lastDebug.prompt?.());
    submitCommand('run');
    act(() => runner.lastDebug.prompt?.(at(24, 3)));

    const input = commandInput();
    fireEvent.change(input, { target: { value: 'draft cmd' } });

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('run');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('break main');

    // Past oldest stays at oldest.
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('break main');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('run');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('draft cmd');
  });
});

describe('Debugger syntax highlighting', () => {
  it('highlights source lines in breakpoint_hit, stopped, and list while preserving textContent', () => {
    const { runner, consoleEl, startDebug } = setup({ locale: 'en' });
    startDebug(at(5, 3));
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'breakpoint_hit',
          id: 1,
          frame: { index: 0, function: 'main', range: at(5, 3) },
          sourceLine: 'int x = 42;',
        },
        {
          kind: 'stopped',
          reason: 'step',
          frame: { index: 0, function: 'main', range: at(6, 3) },
          sourceLine: 'return x;',
          returnInfo: { fn: 'helper', historyIndex: 1, value: { kind: 'int', text: '7' } },
        },
        {
          kind: 'list',
          lines: [
            { line: 5, text: 'int x = 42;' },
            { line: 6, text: 'return x;', current: true },
          ],
        },
      ]);
      runner.lastDebug.prompt?.(at(6, 3));
    });

    const answers = [...consoleEl().querySelectorAll('.console-debug-answer')];
    expect(answers).toHaveLength(3);

    const bp = answers[0] as HTMLElement;
    expect(bp.textContent).toBe('Breakpoint 1, main () main.c, line 5, column 35\tint x = 42;');
    expect(bp.querySelector('.dbg-syn-function')?.textContent).toBe('main');
    expect(bp.querySelector('.dbg-line-num')?.textContent).toBe('5');
    expect(bp.querySelector('.dbg-syn-type')?.textContent).toBe('int');
    expect(bp.querySelector('.dbg-syn-number')?.textContent).toBe('42');

    const stopped = answers[1] as HTMLElement;
    expect(stopped.textContent).toBe(
      'main () main.c, line 6, column 36\treturn x;Value returned is $1 = 7',
    );
    expect(stopped.querySelector('.dbg-syn-keyword')?.textContent).toBe('return');
    expect(stopped.querySelector('.dbg-syn-preprocessor')?.textContent).toBe('$1');
    expect(stopped.querySelector('.dbg-syn-number')?.textContent).toBe('7');

    const list = answers[2] as HTMLElement;
    expect(list.textContent).toBe('5\tint x = 42;6\treturn x;');
    expect(list.querySelector('.dbg-line-num')?.textContent).toBe('5');
    expect(list.querySelector('.dbg-syn-type')?.textContent).toBe('int');
    expect(list.querySelector('.dbg-syn-keyword')?.textContent).toBe('return');
    expect(list.querySelector('.dbg-syn-number')?.textContent).toBe('42');
  });

  it('highlights command echoes and /fmt modifiers while keeping escaping and zero HTML injection', () => {
    const { runner, consoleEl, startDebug, submitCommand } = setup({ locale: 'en' });
    startDebug();
    submitCommand('p/x val');
    submitCommand('  x/4wx ptr\u202e\x01<b>hi</b>');
    act(() => {
      runner.lastDebug.prompt?.();
    });

    const echoes = [...consoleEl().querySelectorAll('.console-command-echo')];
    expect(echoes).toHaveLength(2);

    const first = echoes[0] as HTMLElement;
    expect(first.textContent).toBe('(gdb) p/x val\n');
    expect(first.querySelector('.dbg-prompt')?.textContent).toBe('(gdb) ');
    expect(first.querySelector('.dbg-cmd')?.textContent).toBe('p');
    expect(first.querySelector('.dbg-syn-operator')?.textContent).toBe('/x');

    const second = echoes[1] as HTMLElement;
    expect(second.textContent).toBe('(gdb)   x/4wx ptrU+202E \\x01<b>hi</b>\n');
    expect(second.querySelector('.dbg-cmd')?.textContent).toBe('x');
    expect(second.querySelector('.dbg-syn-operator')?.textContent).toBe('/4wx');
    expect(second.querySelector('.special-char')).not.toBeNull();
    expect(second.querySelector('b')).toBeNull();
  });

  it('highlights structured values in print, examine, and ptype with exact textContent and escaping', () => {
    const { runner, consoleEl, startDebug } = setup({ locale: 'en' });
    startDebug();
    const evilName = `n\u202e<b>x</b>`;
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'value',
          historyIndex: 2,
          value: {
            kind: 'record',
            fields: [
              { name: evilName, value: { kind: 'int', text: '65', charText: "'A'" } },
              { name: 's', value: { kind: 'string', text: 'hi\x01<i>', truncated: true } },
              {
                name: 'p',
                value: { kind: 'pointer', type: 'int *', address: '0x1000' },
              },
              { name: 'u', value: { kind: 'unwritten' } },
              {
                name: 'a',
                value: {
                  kind: 'array',
                  elements: [{ value: { kind: 'int', text: '0' }, repeat: 3 }],
                  truncated: true,
                },
              },
            ],
            truncated: true,
          },
        },
        {
          kind: 'value',
          historyIndex: 3,
          value: { kind: 'array', elements: [], truncated: true },
        },
        {
          kind: 'examine',
          lines: [
            {
              address: '0x2000',
              values: [
                { kind: 'int', text: '0x10' },
                {
                  kind: 'pointer',
                  type: 'char *',
                  address: '0x2004',
                  string: 'ok',
                  stringTruncated: true,
                },
              ],
            },
          ],
        },
        {
          kind: 'ptype',
          typeText: 'struct Point',
          body: {
            kind: 'struct',
            tag: 'Point',
            members: [
              { type: 'int', name: 'x' },
              { type: 'int', name: 'y' },
            ],
          },
        },
        {
          kind: 'ptype',
          typeText: 'int *',
        },
        {
          kind: 'help',
          topic: 'print',
        },
      ]);
      runner.lastDebug.prompt?.();
    });

    const answers = [...consoleEl().querySelectorAll('.console-debug-answer')];
    expect(answers).toHaveLength(6);

    const record = answers[0] as HTMLElement;
    expect(record.textContent).toBe(
      `$2 = {nU+202E<b>x</b> = 65 'A', s = "hi\\x01<i>"..., p = (int *) 0x1000, u = <unwritten>, a = {0 <repeats 3 times>, ...}, ...}`,
    );
    expect(record.querySelector('.dbg-syn-preprocessor')?.textContent).toBe('$2');
    expect(record.querySelector('.dbg-name')?.textContent).toBe('nU+202E<b>x</b>');
    expect(record.querySelector('.dbg-syn-number')?.textContent).toBe('65');
    expect(record.querySelector('.dbg-syn-string')?.textContent).toBe("'A'");
    expect(record.querySelector('.dbg-syn-type')?.textContent).toBe('int *');
    expect(record.querySelector('.dbg-unwritten')?.textContent).toBe('<unwritten>');
    expect(record.querySelector('.dbg-syn-comment')?.textContent).toBe('<repeats 3 times>');
    expect(record.querySelector('b')).toBeNull();
    expect(record.querySelector('i')).toBeNull();
    expect(record.querySelectorAll('.special-char').length).toBeGreaterThanOrEqual(2);

    const emptyTrunc = answers[1] as HTMLElement;
    expect(emptyTrunc.textContent).toBe('$3 = {...}');

    const examine = answers[2] as HTMLElement;
    expect(examine.textContent).toBe('0x2000:\t0x10\t0x2004 "ok"...');
    expect(examine.querySelector('.dbg-syn-preprocessor')?.textContent).toBe('0x2000');
    expect(examine.querySelector('.dbg-syn-number')?.textContent).toBe('0x10');
    expect(examine.querySelector('.dbg-syn-string')?.textContent).toBe('"ok"');

    const ptypeStruct = answers[3] as HTMLElement;
    expect(ptypeStruct.textContent).toBe('struct Point {    int x;    int y;}');
    expect(ptypeStruct.querySelector('.dbg-syn-keyword')?.textContent).toBe('struct');
    expect(ptypeStruct.querySelector('.dbg-syn-type')?.textContent).toBe('Point');

    const ptypeSimple = answers[4] as HTMLElement;
    expect(ptypeSimple.textContent).toBe('type = int *');
    expect(ptypeSimple.querySelector('.dbg-syn-type')?.textContent).toBe('int');

    const help = answers[5] as HTMLElement;
    expect(help.textContent).toBe('print[/f] EXPR (p) — Evaluate and print an expression.');
    expect(help.querySelector('.dbg-cmd')?.textContent).toBe('print[/f] EXPR (p)');
  });
});

describe('Multi-file debugging', () => {
  const addTab = (name: string, text: string, container: HTMLElement) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'New file name' }), {
      target: { value: name },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
    act(() => {
      view?.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    });
  };

  it('passes all files to Debug, auto-switches tabs on pause/stop, and respects manual browsing', () => {
    const { runner, container, debugButton, submitCommand } = setup();
    addTab('helper.h', 'int helper(void);\n', container);
    addTab('helper.c', 'int helper(void) {\nreturn 42;\n}\n', container);
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.click(debugButton());
    expect(runner.debugs[0]?.files).toEqual([
      expect.objectContaining({ name: 'main.c' }),
      expect.objectContaining({ name: 'list.h' }),
      expect.objectContaining({ name: 'list.c' }),
      { name: 'helper.h', text: 'int helper(void);\n' },
      { name: 'helper.c', text: 'int helper(void) {\nreturn 42;\n}\n' },
    ]);

    const helperLoc: Range = {
      file: 'helper.c',
      start: { line: 2, column: 1 },
      end: { line: 2, column: 11 },
    };
    const mainLoc: Range = {
      file: 'main.c',
      start: { line: 5, column: 3 },
      end: { line: 5, column: 10 },
    };

    // Pause in helper.c switches the tab, moves .cm-pausedLine, and announces file name.
    act(() => runner.lastDebug.prompt?.(helperLoc));
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(container.querySelector('.cm-pausedLine')?.textContent).toContain('return 42;');
    expect(document.querySelector('[data-announcer]')?.textContent).toBe(
      'Paused (helper.c, line 2, column 1)',
    );

    // Manually inspecting helper.h survives a non-motion command (e.g. `print`) at the same location.
    fireEvent.click(screen.getByRole('tab', { name: 'helper.h' }));
    expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    submitCommand('print 1');
    act(() => {
      runner.lastDebug.answers?.([
        { kind: 'value', historyIndex: 1, value: { kind: 'int', text: '1' } },
      ]);
      runner.lastDebug.prompt?.(helperLoc);
    });
    expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );

    // A frame/stop answer switches back to helper.c even when the location is unchanged.
    submitCommand('frame 0');
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'frame',
          frame: { index: 0, function: 'helper', range: helperLoc },
        },
      ]);
      runner.lastDebug.prompt?.(helperLoc);
    });
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );

    // Stepping back to main.c switches back to main.c.
    act(() => runner.lastDebug.prompt?.(mainLoc));
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.cm-pausedLine')?.textContent).toContain('names');

    // Clicking a backtrace range link for helper.c switches tabs and selects the span.
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'backtrace',
          total: 2,
          selected: 0,
          frames: [
            { index: 0, function: 'main', range: mainLoc },
            { index: 1, function: 'helper', range: helperLoc },
          ],
        },
      ]);
      runner.lastDebug.prompt?.(mainLoc);
    });
    fireEvent.click(
      screen.getAllByRole('button', { name: 'helper.c, line 2, column 1' }).at(-1) as HTMLElement,
    );
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const view = EditorView.findFromDOM(
      container.querySelector('.cm-editor') as HTMLElement,
    ) as EditorView;
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'return 42;',
    );
  });

  it('keeps the inspected tab when a slow non-motion command briefly turns running', () => {
    vi.useFakeTimers();
    try {
      const { runner, container, submitCommand } = setup();
      fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'New file name' }), {
        target: { value: 'helper.h' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'New file name' }), {
        target: { value: 'helper.c' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
      act(() => {
        view?.dispatch({ changes: { from: 0, insert: 'int helper(void) {\nreturn 42;\n}\n' } });
      });

      const helperLoc: Range = {
        file: 'helper.c',
        start: { line: 2, column: 1 },
        end: { line: 2, column: 11 },
      };
      fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
      act(() => runner.lastDebug.prompt?.(helperLoc));
      expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
        'true',
      );

      fireEvent.click(screen.getByRole('tab', { name: 'helper.h' }));
      submitCommand('print 1');
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(screen.getByRole('status').textContent).toBe('Running');

      act(() => {
        runner.lastDebug.answers?.([
          { kind: 'value', historyIndex: 1, value: { kind: 'int', text: '1' } },
        ]);
        runner.lastDebug.prompt?.(helperLoc);
      });
      expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
        'true',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats line numbers with the active locale in no_source_line errors', () => {
    expect(
      formatDebugError({ code: 'no_source_line', args: { file: 'helper.c', line: 1234 } }),
    ).toBe('No line 1,234 in file "helper.c".');
  });

  it('formats and highlights function pointers as gdb does', () => {
    expect(
      formatDebugValue({
        kind: 'pointer',
        type: 'int (*)(int, int)',
        address: '0x200000',
        fn: 'add',
      }),
    ).toBe('(int (*)(int, int)) 0x200000 <add>');
    expect(
      formatDebugValue({
        kind: 'pointer',
        type: 'int (*)(int, int)',
        address: '0x0',
        null: true,
      }),
    ).toBe('(int (*)(int, int)) 0x0');
    expect(
      formatDebugValue({
        kind: 'pointer',
        type: 'int (*)(int, int)',
        address: '0x200001',
        invalid: true,
      }),
    ).toBe('(int (*)(int, int)) 0x200001');

    const { runner, consoleEl, startDebug, submitCommand } = setup({ locale: 'en' });
    startDebug();
    submitCommand('print fp');
    act(() => {
      runner.lastDebug.answers?.([
        {
          kind: 'value',
          historyIndex: 1,
          value: {
            kind: 'pointer',
            type: 'int (*)(int, int)',
            address: '0x200000',
            fn: 'add',
          },
        },
        {
          kind: 'value',
          historyIndex: 2,
          value: {
            kind: 'pointer',
            type: 'int (*)(int, int)',
            address: '0x0',
            null: true,
          },
        },
        {
          kind: 'value',
          historyIndex: 3,
          value: {
            kind: 'pointer',
            type: 'int (*)(int, int)',
            address: '0x200001',
            invalid: true,
          },
        },
      ]);
    });

    const answers = [...consoleEl().querySelectorAll('.console-debug-answer')];
    expect(answers[0]?.textContent).toBe('$1 = (int (*)(int, int)) 0x200000 <add>');
    expect(answers[0]?.querySelector('.dbg-syn-function')?.textContent).toBe('add');
    expect(answers[1]?.textContent).toBe('$2 = (int (*)(int, int)) 0x0');
    expect(answers[1]?.querySelector('.dbg-syn-function')).toBeNull();
    expect(answers[2]?.textContent).toBe('$3 = (int (*)(int, int)) 0x200001');
    expect(answers[2]?.querySelector('.dbg-syn-function')).toBeNull();
  });
});
