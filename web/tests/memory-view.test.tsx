// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { MemorySnapshot, Range } from 'engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { boxCellId, diffChangedBoxes } from '../src/memoryViewModel';
import { FakeRunner } from './fake-runner';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const at = (file: string, line: number, column = 1): Range => ({
  file,
  start: { line, column },
  end: { line, column: column + 4 },
});

function addTab(name: string, text: string, container: HTMLElement) {
  fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'New file name' }), {
    target: { value: name },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
  act(() => {
    view?.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
}

function multiFileSnapshot(): MemorySnapshot {
  return {
    stack: {
      frames: [
        {
          function: 'helper',
          location: at('helper.c', 5, 3),
          blocks: [],
        },
        {
          function: 'main',
          location: at('main.c', 4, 3),
          blocks: [],
        },
      ],
      deadLocals: [],
      moreFrames: 0,
      moreBlocks: 0,
    },
    heap: {
      blocks: [
        {
          id: 10,
          kind: 'heap',
          alive: true,
          address: '0x10000000',
          size: 4,
          allocator: 'malloc',
          location: at('helper.c', 12, 10),
          boxes: [
            {
              kind: 'value',
              address: '0x10000000',
              offset: 0,
              size: 4,
              value: '7',
              label: '+0',
              type: 'int',
            },
          ],
        },
      ],
      moreBlocks: 0,
    },
    staticData: {
      blocks: [
        {
          id: 1,
          kind: 'global',
          alive: true,
          address: '0x20000000',
          size: 4,
          name: 'helper.c::counter',
          boxes: [
            {
              kind: 'value',
              address: '0x20000000',
              offset: 0,
              size: 4,
              value: '3',
              label: 'helper.c::counter',
              type: 'int',
            },
          ],
        },
        {
          id: 2,
          kind: 'global',
          alive: true,
          address: '0x20000008',
          size: 8,
          name: 'helper.c::node',
          boxes: [
            {
              kind: 'value',
              address: '0x20000008',
              offset: 0,
              size: 8,
              value: '0x0',
              label: 'helper.c::node.next',
              type: 'struct Node *',
            },
          ],
        },
        {
          id: 3,
          kind: 'string',
          alive: true,
          address: '0x400000',
          size: 3,
          location: at('main.c', 9, 5),
          boxes: [
            {
              kind: 'value',
              address: '0x400000',
              offset: 0,
              size: 1,
              value: "'h'",
              label: '[0]',
              type: 'char',
            },
          ],
        },
      ],
      moreBlocks: 0,
    },
  };
}

describe('multi-file memory view', () => {
  it('passes all open files, renders read-only tabs, follows pauses across files, and formats file:line captions and labels', () => {
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('helper.h', 'int helper(void);\n', container);
    addTab(
      'helper.c',
      'int helper(void) {\nint a = 1;\nint b = 2;\nint c = 3;\nreturn a + b + c;\n}\n',
      container,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    expect(runner.views[0]?.options.files).toEqual([
      expect.objectContaining({ name: 'main.c' }),
      expect.objectContaining({ name: 'list.h' }),
      expect.objectContaining({ name: 'list.c' }),
      { name: 'helper.h', text: 'int helper(void);\n' },
      {
        name: 'helper.c',
        text: 'int helper(void) {\nint a = 1;\nint b = 2;\nint c = 3;\nreturn a + b + c;\n}\n',
      },
    ]);

    const snapshot = multiFileSnapshot();
    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('helper.c', 5, 3),
        memory: snapshot,
        outputLength: 0,
        canStepBack: false,
        state: { kind: 'running' },
      });
    });

    const dialog = screen.getByRole('dialog', { name: 'Memory view' });
    const tabs = within(dialog).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'main.c',
      'list.h',
      'list.c',
      'helper.h',
      'helper.c',
    ]);
    expect(
      within(dialog).getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(dialog).queryByRole('button', { name: 'Add file' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Rename/ })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Delete/ })).toBeNull();

    // Captions show file:line for stack frames, heap allocations, and string literals.
    expect(dialog.textContent).toContain('helper.c:5');
    expect(dialog.textContent).toContain('main.c:4');
    expect(dialog.textContent).toContain('helper.c:12');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Static data' }));
    expect(dialog.textContent).toContain('main.c:9');

    // `helper.c::counter` does not highlight `.c` as `.mem-label-field`, while `.next` is highlighted.
    const counterCell = within(dialog).getByRole('gridcell', { name: /^helper\.c::counter/ });
    expect(counterCell.querySelector('.mem-label-field')).toBeNull();
    const nodeNextCell = within(dialog).getByRole('gridcell', { name: /^helper\.c::node\.next/ });
    expect(nodeNextCell.querySelector('.mem-label-field')?.textContent).toBe('.next');

    // Live region announces file and line in English.
    expect(dialog.querySelector('[data-memory-announcer]')?.textContent).toBe(
      'Paused, helper.c, line 5',
    );

    // Paused line highlight lives on helper.c and hides when manually browsing other tabs.
    expect(dialog.querySelector('.cm-pausedLine')?.textContent).toContain('return a + b + c;');
    const helperCTab = within(dialog).getByRole('tab', { name: 'helper.c' });
    fireEvent.keyDown(helperCTab, { key: 'Home' });
    expect(within(dialog).getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(dialog.querySelector('.cm-pausedLine')).toBeNull();

    fireEvent.keyDown(within(dialog).getByRole('tab', { name: 'main.c' }), { key: 'ArrowRight' });
    expect(within(dialog).getByRole('tab', { name: 'list.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    fireEvent.keyDown(within(dialog).getByRole('tab', { name: 'list.h' }), { key: 'End' });
    expect(
      within(dialog).getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(dialog.querySelector('.cm-pausedLine')?.textContent).toContain('return a + b + c;');
    fireEvent.keyDown(within(dialog).getByRole('tab', { name: 'helper.c' }), { key: 'ArrowLeft' });
    expect(
      within(dialog).getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected'),
    ).toBe('true');

    // Next pause auto-switches back to the paused statement's file.
    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('helper.c', 5, 3),
        memory: snapshot,
        outputLength: 0,
        canStepBack: true,
        state: { kind: 'running' },
      });
    });
    expect(
      within(dialog).getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(dialog.querySelector('.cm-pausedLine')?.textContent).toContain('return a + b + c;');
  });

  it('announces file and line in Spanish', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es']);
    const runner = new FakeRunner();
    render(<App runner={runner} />);
    fireEvent.click(screen.getByRole('button', { name: 'Memoria' }));
    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('main.c', 23, 3),
        memory: multiFileSnapshot(),
        outputLength: 0,
        canStepBack: false,
        state: { kind: 'running' },
      });
    });
    const dialog = screen.getByRole('dialog', { name: 'Vista de memoria' });
    expect(dialog.querySelector('[data-memory-announcer]')?.textContent).toBe(
      'Pausado, main.c, línea 23',
    );
  });

  it('replays the captured multi-file snapshot on View memory even after editing', () => {
    const runner = new FakeRunner();
    const { container } = render(<App runner={runner} />);
    addTab('helper.c', 'int boom(void) {\nreturn 1 / 0;\n}\n', container);
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    const diagnostic = {
      code: 'ub.division_by_zero' as const,
      args: {},
      range: at('helper.c', 2, 8),
      stack: {
        frames: [{ function: 'boom', range: at('helper.c', 2, 8) }],
        total: 1,
      },
    };
    act(() => runner.last.ended({ reason: 'diagnostic', diagnostic }));

    // Edit helper.c after the run ended; replay must keep the original snapshot.
    fireEvent.click(screen.getByRole('tab', { name: 'helper.c' }));
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
    act(() => {
      view?.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: '// edited later\n' },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'View memory' }));
    expect(runner.views[0]?.options).toEqual({
      files: [
        expect.objectContaining({ name: 'main.c' }),
        expect.objectContaining({ name: 'list.h' }),
        expect.objectContaining({ name: 'list.c' }),
        { name: 'helper.c', text: 'int boom(void) {\nreturn 1 / 0;\n}\n' },
      ],
      io: false,
      input: [],
      endInput: false,
      toDiagnostic: true,
    });

    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('helper.c', 2, 8),
        memory: multiFileSnapshot(),
        outputLength: 0,
        canStepBack: true,
        state: { kind: 'diagnostic', diagnostic },
      });
    });

    const dialog = screen.getByRole('dialog', { name: 'Memory view' });
    expect(
      within(dialog).getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(dialog.querySelector('[data-diagnostic-banner]')?.textContent).toBe('Division by zero.');
    expect(within(dialog).getByRole('textbox', { name: 'Program code' }).textContent).toContain(
      'return 1 / 0;',
    );
  });

  it('renders function-pointer boxes without highlighting targets and tracks changes', () => {
    const baseSnapshot = (
      boxes: MemorySnapshot['stack']['frames'][number]['blocks'][number]['boxes'],
    ): MemorySnapshot => ({
      stack: {
        frames: [
          {
            function: 'main',
            location: at('main.c', 10, 3),
            blocks: [
              {
                id: 100,
                kind: 'local',
                alive: true,
                address: '0x7ffffffeffc0',
                size: 8 * boxes.length,
                name: 'fns',
                boxes,
              },
            ],
          },
        ],
        deadLocals: [],
        moreFrames: 0,
        moreBlocks: 0,
      },
      heap: { blocks: [], moreBlocks: 0 },
      staticData: { blocks: [], moreBlocks: 0 },
    });

    const prevBoxes: MemorySnapshot['stack']['frames'][number]['blocks'][number]['boxes'] = [
      {
        kind: 'unwritten',
        address: '0x7ffffffeffc0',
        offset: 0,
        size: 8,
        value: '?',
        label: 'fp_init',
        type: 'BinOp',
      },
      {
        kind: 'value',
        address: '0x7ffffffeffc8',
        offset: 8,
        size: 8,
        value: 'add',
        label: 'fp_mod',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'add' },
      },
      {
        kind: 'value',
        address: '0x7ffffffeffd0',
        offset: 16,
        size: 8,
        value: 'add',
        label: 'fp_bad',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'add' },
      },
    ];

    const currBoxes: MemorySnapshot['stack']['frames'][number]['blocks'][number]['boxes'] = [
      {
        kind: 'value',
        address: '0x7ffffffeffc0',
        offset: 0,
        size: 8,
        value: 'add',
        label: 'fp_init',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'add' },
      },
      {
        kind: 'value',
        address: '0x7ffffffeffc8',
        offset: 8,
        size: 8,
        value: 'helper.c::secret',
        label: 'fp_mod',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'helper.c::secret' },
      },
      {
        kind: 'value',
        address: '0x7ffffffeffd0',
        offset: 16,
        size: 8,
        value: '0x200000',
        label: 'fp_bad',
        type: 'BinOp',
        pointer: { kind: 'invalid' },
      },
      {
        kind: 'value',
        address: '0x7ffffffeffd8',
        offset: 24,
        size: 8,
        value: 'strlen',
        label: 'fp_lib',
        type: 'size_t (*)(const char *)',
        pointer: { kind: 'function', name: 'strlen' },
      },
      {
        kind: 'value',
        address: '0x7ffffffeffe0',
        offset: 32,
        size: 8,
        value: 'NULL',
        label: 'fp_null',
        type: 'BinOp',
        pointer: { kind: 'null' },
      },
    ];

    const diff = diffChangedBoxes(baseSnapshot(currBoxes), baseSnapshot(prevBoxes));
    expect(diff.get(boxCellId(100, currBoxes[0] as (typeof currBoxes)[number]))).toBe(
      'initialized',
    );
    expect(diff.get(boxCellId(100, currBoxes[1] as (typeof currBoxes)[number]))).toBe('modified');
    expect(diff.get(boxCellId(100, currBoxes[2] as (typeof currBoxes)[number]))).toBe('dangling');

    const runner = new FakeRunner();
    render(<App runner={runner} />);
    fireEvent.click(screen.getByRole('button', { name: 'Memory' }));
    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('main.c', 10, 3),
        memory: baseSnapshot(prevBoxes),
        outputLength: 0,
        canStepBack: false,
        state: { kind: 'running' },
      });
    });
    act(() => {
      runner.views[0]?.callbacks.paused?.({
        location: at('main.c', 11, 3),
        memory: baseSnapshot(currBoxes),
        outputLength: 0,
        canStepBack: true,
        state: { kind: 'running' },
      });
    });

    const dialog = screen.getByRole('dialog', { name: 'Memory view' });
    const fpCell = within(dialog)
      .getAllByRole('gridcell')
      .find((el) => el.getAttribute('aria-label')?.startsWith('fp_mod,'));
    expect(fpCell).toBeDefined();
    const fpLabel = fpCell?.getAttribute('aria-label') ?? '';
    expect(fpLabel).toContain('0x7ffffffeffc8');
    expect(fpLabel).toContain('helper.c::secret');
    expect(fpLabel).not.toContain('points to');

    fireEvent.mouseEnter(fpCell as HTMLElement);
    fireEvent.focus(fpCell as HTMLElement);
    expect(dialog.querySelectorAll('.mem-box-target, .mem-box-target-ring')).toHaveLength(0);

    const invalidCell = within(dialog)
      .getAllByRole('gridcell')
      .find((el) => el.getAttribute('aria-label')?.startsWith('fp_bad,'));
    expect(invalidCell?.getAttribute('aria-label')).toContain('invalid');
    expect(invalidCell?.querySelector('.mem-box-invalid')).not.toBeNull();
    expect(
      within(dialog)
        .getAllByRole('gridcell')
        .find((el) => el.getAttribute('aria-label')?.startsWith('fp_lib,'))
        ?.getAttribute('aria-label'),
    ).toContain('strlen');
    expect(
      within(dialog)
        .getAllByRole('gridcell')
        .find((el) => el.getAttribute('aria-label')?.startsWith('fp_null,'))
        ?.getAttribute('aria-label'),
    ).toContain('NULL');
  });
});
