// @vitest-environment jsdom
import { diagnosticCount, forEachDiagnostic } from '@codemirror/lint';
import { Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Diagnostic } from 'engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, PHONE } from '../src/App';
import { offsetOf } from '../src/components/Editor';
import { FakeRunner } from './fake-runner';
import { setMedia } from './media';

const ch = (code: number) => String.fromCodePoint(code);
const at = (line: number, start: number, end = start) => ({
  file: 'main.c',
  start: { line, column: start },
  end: { line, column: end },
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Renders the page and starts a run. */
function started() {
  const runner = new FakeRunner();
  const { container } = render(<App runner={runner} />);
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
  if (view === null) throw new Error('no editor');
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  const console = screen.getByRole('region', { name: 'Console' });
  return { runner, view, console, output: () => console.querySelector('pre') as HTMLElement };
}

describe('console output', () => {
  it('shows control and invisible characters as marks, and keeps tabs and newlines', () => {
    const { runner, output } = started();
    act(() => runner.last.output(`a\tb\r${ch(0x1b)}[0m${ch(0x7f)}${ch(0x202e)}z\n`));
    expect(output().textContent).toBe('a\tb\\r\\x1b[0m\\x7f U+202Ez\n');
    // A run of marks is one element, however long.
    expect(output().querySelectorAll('.special-char')).toHaveLength(2);
    act(() => runner.last.output(ch(1).repeat(10_000)));
    expect(output().querySelectorAll('.special-char').length).toBeLessThan(10);
  });

  it('marks output that does not end in a newline once the run ends', () => {
    const { runner, output } = started();
    act(() => runner.last.output('no newline'));
    expect(output().querySelector('.eol-mark')).toBeNull();
    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    const mark = output().querySelector('.eol-mark');
    expect(mark?.getAttribute('aria-label')).toBe('No newline at the end of the output');
    expect(mark?.querySelector('svg')).not.toBeNull();
    // An icon, not text: the output reads, and copies, as the program wrote it.
    expect(output().textContent).toBe('no newline');
  });

  it('does not mark output that ends in a newline, nor empty output', () => {
    for (const text of ['line\n', '\n', '']) {
      const { runner, output } = started();
      act(() => runner.last.output(text));
      act(() => runner.last.ended({ reason: 'exit', status: 0 }));
      expect(output().querySelector('.eol-mark'), JSON.stringify(text)).toBeNull();
      cleanup();
    }
  });

  it('keeps every byte of a large output across chunks', () => {
    const { runner, output } = started();
    const line = `${'x'.repeat(99)}\n`;
    for (let i = 0; i < 300; i++) act(() => runner.last.output(line));
    expect(output().textContent).toBe(line.repeat(300));
    expect(output().children.length).toBeLessThan(300);
  });
});

describe('end of a run', () => {
  it('says the exit status, or that the run was stopped', () => {
    const { runner, console } = started();
    act(() => runner.last.output('hi\n'));
    act(() => runner.last.ended({ reason: 'exit', status: 3 }));
    expect(console.textContent).toContain('hi\nProgram exited with status 3.');
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() => runner.last.ended({ reason: 'stopped' }));
    expect(console.querySelector('.overflow-auto')?.textContent).toBe('Program stopped.');
  });

  it('shows a diagnostic with its args, its range and its call stack', () => {
    const { runner, console } = started();
    const diagnostic: Diagnostic = {
      code: 'ub.format_mismatch',
      args: { conversion: '%d', type: 'char *' },
      range: at(2, 39, 40),
      stack: {
        frames: [
          { function: 'show', range: at(2, 39, 40) },
          { function: 'main', range: at(3, 25, 32) },
        ],
        total: 2,
      },
    };
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic }));
    const items = [...console.querySelectorAll('li')].map((li) => li.textContent);
    expect(console.querySelector('.end-line p')?.textContent).toBe(
      '‘%d’ does not take an argument of type ‘char *’. main.c, line 2, column 39',
    );
    expect(items).toEqual([
      'in show main.c, line 2, column 39',
      'in main main.c, line 3, column 25',
    ]);
  });

  it('counts the frames past the listed ones, with plurals', () => {
    for (const [total, more] of [
      [2, '1 more frame'],
      [1201, '1,200 more frames'],
    ] as const) {
      const { runner, console } = started();
      const frame = { function: 'f', range: at(1, 1) };
      const diagnostic: Diagnostic = {
        code: 'limit.stack',
        args: { limit: 8388608 },
        range: at(1, 1),
        stack: { frames: [frame], total },
      };
      act(() => runner.last.ended({ reason: 'diagnostic', diagnostic }));
      expect(console.textContent).toContain('the stack of 8,388,608 bytes');
      expect([...console.querySelectorAll('li')].at(-1)?.textContent).toBe(more);
      cleanup();
    }
  });

  it('translates construct keys, and shows keywords and unknown codes as written', () => {
    const cases: [Diagnostic, string][] = [
      [{ code: 'unsupported.construct', args: { construct: 'cast' } }, 'Not supported: casts.'],
      [{ code: 'unsupported.construct', args: { construct: 'char' } }, 'Not supported: ‘char’.'],
      [{ code: 'ub.unknown_code' as Diagnostic['code'], args: {} }, 'Error ub.unknown_code.'],
      [
        { code: 'name.undeclared', args: { name: `a${ch(0x202e)}b` } },
        '‘aU+202Eb’ is not declared.',
      ],
    ];
    for (const [diagnostic, text] of cases) {
      const { runner, console } = started();
      act(() => runner.last.ended({ reason: 'diagnostic', diagnostic }));
      expect(console.querySelector('.overflow-auto')?.textContent).toBe(text);
      cleanup();
    }
  });

  it('speaks the user language', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es']);
    const runner = new FakeRunner();
    render(<App runner={runner} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ejecutar' }));
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: { code: 'limit.steps', args: { limit: 50000000 }, range: at(4, 2) },
      }),
    );
    expect(
      screen.getByRole('region', { name: 'Consola' }).querySelector('.overflow-auto')?.textContent,
    ).toBe('El programa agotó sus 50.000.000 pasos. main.c, línea 4, columna 2');
  });
});

describe('links, markers and the editor', () => {
  const division: Diagnostic = {
    code: 'ub.division_by_zero',
    args: {},
    range: at(3, 10, 15),
    stack: { frames: [{ function: 'main', range: at(3, 10, 15) }], total: 1 },
  };

  it('moves the editor to a range when it is chosen', () => {
    const { runner, view } = started();
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: 'ab\ncd\nefghijklmnopqrstu\n' },
      });
    });
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic: division }));
    fireEvent.click(
      screen.getAllByRole('button', { name: 'main.c, line 3, column 10' })[1] as HTMLElement,
    );
    const { from, to } = view.state.selection.main;
    expect([from, to]).toEqual([6 + 9, 6 + 14]);
  });

  it('marks the diagnostic in the editor until the code changes or the next run starts', () => {
    const { runner, view } = started();
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic: division }));
    expect(diagnosticCount(view.state)).toBe(1);
    act(() => {
      view.dispatch({ changes: { from: 0, insert: ' ' } });
    });
    expect(diagnosticCount(view.state)).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic: division }));
    expect(diagnosticCount(view.state)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(diagnosticCount(view.state)).toBe(0);
  });

  it('clamps ranges of code edited since, so a selection never turns backwards', () => {
    const doc = Text.of(['ab', 'cd', 'efg']);
    const pos = (line: number, column: number) => offsetOf(doc, { line, column });
    expect([pos(1, 1), pos(2, 2), pos(3, 4), pos(3, 99)]).toEqual([0, 4, 9, 9]);
    expect([pos(0, 5), pos(4, 1), pos(9, 9)]).toEqual([0, 9, 9]);
    expect(pos(3, 2)).toBeLessThanOrEqual(pos(5, 1));
  });

  it('moves to the end of the code for a range past its last line', () => {
    const { runner, view } = started();
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic: division }));
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: 'ab\ncdefghijklmn' },
      });
    });
    fireEvent.click(
      screen.getAllByRole('button', { name: 'main.c, line 3, column 10' })[0] as HTMLElement,
    );
    const { from, to } = view.state.selection.main;
    expect([from, to]).toEqual([15, 15]);
  });

  it('draws marks in the marker message too', () => {
    const { runner, view } = started();
    const diagnostic: Diagnostic = {
      code: 'directive.error',
      args: { message: `x${ch(0x202e)}y` },
      range: at(1, 1, 3),
    };
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic }));
    const rendered: Node[] = [];
    forEachDiagnostic(view.state, (d) => {
      const node = d.renderMessage?.(view);
      if (node !== undefined) rendered.push(node);
    });
    expect(rendered.map((node) => node.textContent)).toEqual(['#error xU+202Ey']);
  });

  it('formats named and unnamed diagnostics with numeric size and offset args', () => {
    const { runner, console } = started();
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.out_of_bounds',
          args: { size: 1000, offset: 1200, name: 'buf' },
          range: at(1, 1, 3),
        },
      }),
    );
    expect(console.textContent).toContain(
      'Out-of-bounds access on ‘buf’: offset 1,200 is outside 1,000 bytes.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.out_of_bounds',
          args: { size: 4, offset: 4 },
          range: at(1, 1, 3),
        },
      }),
    );
    expect(console.textContent).toContain('Out-of-bounds access: offset 4 is outside 4 bytes.');
  });

  it('does not mark a diagnostic without a range', () => {
    const { runner, view } = started();
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: { code: 'name.missing_main', args: {} },
      }),
    );
    expect(diagnosticCount(view.state)).toBe(0);
  });

  it('makes the editor read-only during a run', () => {
    const { runner, view } = started();
    expect(view.state.readOnly).toBe(true);
    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    expect(view.state.readOnly).toBe(false);
  });
});

describe('scrolling', () => {
  it('follows new output until the user scrolls up, and again on the next run', () => {
    const { runner, console } = started();
    const scroller = console.querySelector('.overflow-auto') as HTMLElement;
    let height = 1000;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 100, configurable: true });
    act(() => runner.last.output('a\n'));
    expect(scroller.scrollTop).toBe(1000);
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    height = 2000;
    act(() => runner.last.output('b\n'));
    expect(scroller.scrollTop).toBe(200);
    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    expect(scroller.scrollTop).toBe(200);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() => runner.last.output('c\n'));
    expect(scroller.scrollTop).toBe(2000);
  });
});

describe('copying', () => {
  it('copies exactly what the program wrote, without marks or end lines', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { runner } = started();
    expect(screen.getByRole('button', { name: 'Copy output' }).hasAttribute('disabled')).toBe(true);
    act(() => runner.last.output(`a${ch(0x0d)}b`));
    act(() => runner.last.output('c'));
    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy output' })));
    expect(writeText).toHaveBeenCalledWith(`a${ch(0x0d)}bc`);
    expect(screen.getByRole('button', { name: 'Output copied' })).toBeDefined();
  });

  it('leaves the button as it was when the clipboard is denied', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { runner } = started();
    act(() => runner.last.output('x'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy output' })));
    expect(writeText).toHaveBeenCalledWith('x');
    expect(screen.getByRole('button', { name: 'Copy output' })).toBeDefined();
  });
});

describe('interactive input', () => {
  it('echoes submitted input with a distinct style, excludes it from Copy and eol-mark, and sends Ctrl+D', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { runner, output } = started();

    const input = screen.getByRole('textbox', { name: 'Input' }) as HTMLInputElement;
    const endBtn = screen.getByRole('button', { name: 'End of input' });
    // Type-ahead works before the engine explicitly blocks on stdin.
    expect(input.disabled).toBe(false);
    expect(document.activeElement).not.toBe(input);

    act(() => runner.last.output('Name? '));
    act(() => runner.last.waitingInput?.());
    expect(document.activeElement).toBe(input);
    expect(input.closest('form')?.getAttribute('data-waiting')).toBe('true');

    fireEvent.change(input, { target: { value: 'Ada' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(runner.inputs).toEqual(['Ada']);
    expect(input.value).toBe('');
    expect(output().querySelector('.console-input-echo')?.textContent).toBe('Ada\n');

    // Ctrl+D triggers endInput and disables further input without opening browser shortcuts.
    const ctrlD = new KeyboardEvent('keydown', {
      key: 'd',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(input, ctrlD);
    expect(ctrlD.defaultPrevented).toBe(true);
    expect(runner.endInputs).toBe(1);
    expect(input.disabled).toBe(true);
    expect(endBtn.hasAttribute('disabled')).toBe(true);

    // Ends without another output newline: no-newline mark still reflects program output, Copy skips echo.
    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    expect(input.disabled).toBe(true);
    expect(endBtn.hasAttribute('disabled')).toBe(true);
    expect(output().querySelector('.eol-mark')).not.toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy output' })));
    expect(writeText).toHaveBeenCalledWith('Name? ');
  });
});

describe('leak reports and 0.5 diagnostics', () => {
  it('renders 0.5 heap diagnostics in English', () => {
    for (const code of ['ub.use_after_free', 'ub.double_free', 'ub.invalid_free'] as const) {
      const { runner, console } = started();
      act(() => runner.last.ended({ reason: 'diagnostic', diagnostic: { code, args: {} } }));
      expect(console.querySelector('.end-line')?.textContent).not.toContain(`Error ${code}`);
      cleanup();
    }
  });

  it('renders singular/plural leak reports, truncates entries, moves editor on click, and excludes leaks from Copy', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { runner, view, console } = started();
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: 'line1\n123456789malloc(1);\n' },
      });
    });
    act(() => runner.last.output('hi\n'));
    act(() =>
      runner.last.ended({
        reason: 'exit',
        status: 0,
        leaks: {
          entries: [{ size: 1, range: at(2, 10, 19) }],
          totalBlocks: 1,
          totalBytes: 1,
        },
      }),
    );
    expect(console.textContent).toContain('Program exited with status 0.');
    expect(console.textContent).toContain('Memory leak: 1 block not freed (1 byte).');
    expect([...console.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '1 byte allocated at main.c, line 2, column 10',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'main.c, line 2, column 10' }));
    const { from, to } = view.state.selection.main;
    expect([from, to]).toEqual([6 + 9, 6 + 18]);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy output' })));
    expect(writeText).toHaveBeenCalledWith('hi\n');
    cleanup();

    const second = started();
    act(() =>
      second.runner.last.ended({
        reason: 'exit',
        status: 0,
        leaks: {
          entries: [{ size: 16, range: at(4, 3, 15) }],
          totalBlocks: 3,
          totalBytes: 1024,
        },
      }),
    );
    expect(second.console.textContent).toContain('Memory leak: 3 blocks not freed (1,024 bytes).');
    expect([...second.console.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '16 bytes allocated at main.c, line 4, column 3',
      '2 more blocks',
    ]);
  });

  it('translates leak reports in Spanish with singular/plural grammar', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es']);
    const runner = new FakeRunner();
    render(<App runner={runner} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ejecutar' }));
    act(() =>
      runner.last.ended({
        reason: 'exit',
        status: 0,
        leaks: {
          entries: [
            { size: 1, range: at(2, 5) },
            { size: 16, range: at(3, 5) },
          ],
          totalBlocks: 3,
          totalBytes: 1000,
        },
      }),
    );
    const console = screen.getByRole('region', { name: 'Consola' });
    expect(console.textContent).toContain('Fuga de memoria: 3 bloques sin liberar (1000 bytes).');
    expect([...console.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '1 byte asignado en main.c, línea 2, columna 5',
      '16 bytes asignados en main.c, línea 3, columna 5',
      '1 bloque más',
    ]);
  });
});

describe('multi-file runs and range links', () => {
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

  it('passes all open files to Run and switches tabs when clicking cross-file range links', () => {
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('helper.h', 'int helper(void);\n', container);
    addTab('helper.c', 'int helper(void) {\nreturn 1 / 0;\n}\n', container);
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(runner.runs[0]?.files).toEqual([
      expect.objectContaining({ name: 'main.c' }),
      expect.objectContaining({ name: 'list.h' }),
      expect.objectContaining({ name: 'list.c' }),
      { name: 'helper.h', text: 'int helper(void);\n' },
      { name: 'helper.c', text: 'int helper(void) {\nreturn 1 / 0;\n}\n' },
    ]);

    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: {
            file: 'helper.c',
            start: { line: 2, column: 8 },
            end: { line: 2, column: 13 },
          },
          stack: {
            frames: [
              {
                function: 'helper',
                range: {
                  file: 'helper.c',
                  start: { line: 2, column: 8 },
                  end: { line: 2, column: 13 },
                },
              },
              {
                function: 'main',
                range: {
                  file: 'main.c',
                  start: { line: 1, column: 1 },
                  end: { line: 1, column: 9 },
                },
              },
            ],
            total: 2,
          },
        },
      }),
    );

    // Clicking the stack frame link switches synchronously to helper.c and selects the span.
    fireEvent.click(
      screen.getAllByRole('button', { name: 'helper.c, line 2, column 8' })[1] as HTMLElement,
    );
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const view = EditorView.findFromDOM(
      container.querySelector('.cm-editor') as HTMLElement,
    ) as EditorView;
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      '1 / 0',
    );

    // Clicking a main.c frame link switches back to main.c.
    fireEvent.click(screen.getByRole('button', { name: 'main.c, line 1, column 1' }));
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');

    // Leak report link targeting helper.c also switches tabs and selects the allocation.
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() =>
      runner.last.ended({
        reason: 'exit',
        status: 0,
        leaks: {
          entries: [
            {
              size: 8,
              range: {
                file: 'helper.c',
                start: { line: 2, column: 1 },
                end: { line: 2, column: 7 },
              },
            },
          ],
          totalBlocks: 1,
          totalBytes: 8,
        },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'helper.c, line 2, column 1' }));
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'return',
    );
  });

  it('switches to Code and the target file tab on phones when clicking a cross-file link', async () => {
    const { setMedia } = await import('./media');
    const { PHONE } = await import('../src/App');
    setMedia(PHONE, true);
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('helper.c', 'int f(void) {\nreturn 1 / 0;\n}\n', container);
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: {
            file: 'helper.c',
            start: { line: 2, column: 8 },
            end: { line: 2, column: 13 },
          },
        },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'helper.c, line 2, column 8' }));
    expect(screen.getByRole('tab', { name: 'Code' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const view = EditorView.findFromDOM(
      container.querySelector('.cm-editor') as HTMLElement,
    ) as EditorView;
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      '1 / 0',
    );
  });

  it('treats a stale range link for a deleted file as a safe no-op', () => {
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('gone.c', '', container);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: {
            file: 'gone.c',
            start: { line: 1, column: 1 },
            end: { line: 1, column: 5 },
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete gone.c' }));
    expect(screen.getByRole('tab', { name: 'list.c' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'gone.c, line 1, column 1' }));
    expect(screen.getByRole('tab', { name: 'list.c' }).getAttribute('aria-selected')).toBe('true');
  });

  it('renders control, bidi, and HTML-like characters in range.file safely as text marks', () => {
    const { runner, console } = started();
    const evilFile = `a${ch(0x202e)}<b>x</b>.c`;
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: {
            file: evilFile,
            start: { line: 1, column: 1 },
            end: { line: 1, column: 2 },
          },
        },
      }),
    );
    const link = console.querySelector('.end-line button');
    expect(link?.textContent).toBe('aU+202E<b>x</b>.c, line 1, column 1');
    expect(link?.querySelector('b')).toBeNull();
    expect(link?.querySelector('.special-char')).not.toBeNull();
  });

  it('switches both phone tab and file tab on cross-file range link click', () => {
    setMedia(PHONE, true);
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('helper.c', 'int boom(void) {\nreturn 1 / 0;\n}\n', container);

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('tab', { name: /^Console/ }).getAttribute('aria-selected')).toBe(
      'true',
    );

    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: {
            file: 'helper.c',
            start: { line: 2, column: 8 },
            end: { line: 2, column: 13 },
          },
        },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'helper.c, line 2, column 8' }));
    expect(screen.getByRole('tab', { name: 'Code' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    const view = EditorView.findFromDOM(
      container.querySelector('.cm-editor') as HTMLElement,
    ) as EditorView;
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      '1 / 0',
    );
    expect(container.querySelector('.cm-lintRange-error')?.textContent).toBe('1 / 0');
  });
});
