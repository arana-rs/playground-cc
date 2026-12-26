// @vitest-environment jsdom
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { FILE_LIMIT } from '../src/files';
import { STARTER_FILES } from '../src/starter';
import { CODE_KEY, saveProgram } from '../src/storage';
import { FakeRunner } from './fake-runner';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mount() {
  const runner = new FakeRunner();
  const result = render(<App runner={runner} />);
  const view = EditorView.findFromDOM(
    result.container.querySelector('.cm-editor') as HTMLElement,
  ) as EditorView;
  return { runner, view, ...result };
}

function addFile(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
  const input = screen.getByRole('textbox', { name: 'New file name' });
  fireEvent.change(input, { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
}

describe('file tabs', () => {
  it('creates, switches with click and keyboard, and persists files across reloads', () => {
    const { view } = mount();
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');

    addFile('helper.h');
    expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(view.state.doc.toString()).toBe('');
    act(() => {
      view.dispatch({ changes: { from: 0, insert: 'int add(int a, int b);\n' } });
    });

    addFile('helper.c');
    act(() => {
      view.dispatch({
        changes: { from: 0, insert: 'int add(int a, int b) { return a + b; }\n' },
      });
    });

    const helperCTab = screen.getByRole('tab', { name: 'helper.c' });
    fireEvent.keyDown(helperCTab, { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.keyDown(screen.getByRole('tab', { name: 'main.c' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'list.h' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'list.h' }), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'helper.c' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    fireEvent.keyDown(screen.getByRole('tab', { name: 'helper.c' }), { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );

    cleanup();
    const reloaded = mount();
    expect(screen.getByRole('tab', { name: 'helper.h' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(reloaded.view.state.doc.toString()).toBe('int add(int a, int b);\n');
    expect(JSON.parse(localStorage.getItem(CODE_KEY) ?? '{}').files).toHaveLength(5);
  });

  it('refuses invalid, duplicate, and HTML-like names strictly as plain text', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    const input = screen.getByRole('textbox', { name: 'New file name' });

    fireEvent.change(input, { target: { value: '<script>x</script>.c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('<script>x</script>.c');
    expect(alert.querySelector('script')).toBeNull();
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'a\u202eb.c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByRole('alert').textContent).toContain('U+202E');

    fireEvent.change(input, { target: { value: 'MAIN.C' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByRole('alert').textContent).toContain('must end in .c or .h');

    fireEvent.change(input, { target: { value: 'MAIN.c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByRole('alert').textContent).toContain('already exists');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'New file name' })).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(STARTER_FILES.length);
  });

  it('disables adding once the file limit is reached', () => {
    const files = Array.from({ length: FILE_LIMIT }, (_, index) => ({
      name: `f${index}.c`,
      text: '',
    }));
    saveProgram(files, 'f0.c');
    mount();
    const button = screen.getByRole('button', { name: `File limit reached (${FILE_LIMIT})` });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('renames main.c while keeping its text and per-file undo history across tabs', () => {
    const { view } = mount();
    act(() => {
      view.dispatch({ changes: { from: 0, insert: '// main edit\n' } });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Rename main.c' }));
    const input = screen.getByRole('textbox', { name: 'Rename main.c' });
    fireEvent.change(input, { target: { value: 'entry.c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const mainText = STARTER_FILES[0]?.text ?? '';
    expect(screen.getByRole('tab', { name: 'entry.c' }).getAttribute('aria-selected')).toBe('true');
    expect(view.state.doc.toString()).toBe(`// main edit\n${mainText}`);

    addFile('other.c');
    act(() => {
      view.dispatch({ changes: { from: 0, insert: '// other edit\n' } });
    });

    fireEvent.click(screen.getByRole('tab', { name: 'entry.c' }));
    expect(view.state.doc.toString()).toBe(`// main edit\n${mainText}`);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe(mainText);

    fireEvent.click(screen.getByRole('tab', { name: 'other.c' }));
    expect(view.state.doc.toString()).toBe('// other edit\n');
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('');
  });

  it('blocks deleting the last file, deletes empty files directly, and confirms non-empty files inline', () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const alertSpy = vi.spyOn(window, 'alert');
    const promptSpy = vi.spyOn(window, 'prompt');
    saveProgram([{ name: 'main.c', text: 'int main(void) { return 0; }' }], 'main.c');
    const { view } = mount();

    expect(
      (screen.getByRole('button', { name: 'Delete main.c' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    addFile('empty.h');
    fireEvent.click(screen.getByRole('button', { name: 'Delete empty.h' }));
    expect(screen.queryByRole('tab', { name: 'empty.h' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');

    addFile('notes.h');
    act(() => {
      view.dispatch({ changes: { from: 0, insert: '/* non-empty */' } });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Delete notes.h' }));
    expect(screen.getByText('Delete ‘notes.h’ and its contents?')).toBeDefined();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('tab', { name: 'notes.h' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Delete notes.h' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('tab', { name: 'notes.h' })).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('locks mutations and closes inline forms while running, keeping tabs readable', () => {
    const { runner, view } = mount();
    addFile('helper.h');
    act(() => {
      view.dispatch({ changes: { from: 0, insert: 'int h = 1;' } });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add file' }));
    expect(screen.getByRole('textbox', { name: 'New file name' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.queryByRole('textbox', { name: 'New file name' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Add file' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Rename helper.h' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Delete helper.h' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(view.state.readOnly).toBe(true);

    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));
    expect(screen.getByRole('tab', { name: 'main.c' }).getAttribute('aria-selected')).toBe('true');
    expect(view.state.doc.toString()).toBe(STARTER_FILES[0]?.text);
    expect(view.state.readOnly).toBe(true);

    act(() => runner.last.ended({ reason: 'exit', status: 0 }));
    expect(view.state.readOnly).toBe(false);
    expect((screen.getByRole('button', { name: 'Add file' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('scopes lint markers and paused lines to their matching file tab', () => {
    const { runner, container } = mount();
    addFile('helper.c');
    act(() => {
      const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement);
      view?.dispatch({ changes: { from: 0, insert: 'int h(void) { return 0; }\n' } });
    });
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));

    fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
    act(() =>
      runner.lastDebug.prompt?.({
        file: 'main.c',
        start: { line: 2, column: 1 },
        end: { line: 2, column: 10 },
      }),
    );
    expect(container.querySelector('.cm-pausedLine')).not.toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'helper.c' }));
    expect(container.querySelector('.cm-pausedLine')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));
    expect(container.querySelector('.cm-pausedLine')).not.toBeNull();

    act(() => runner.lastDebug.ended({ reason: 'stopped' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: { file: 'main.c', start: { line: 2, column: 1 }, end: { line: 2, column: 5 } },
        },
      }),
    );
    expect(container.querySelector('.cm-lintRange-error')).not.toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'helper.c' }));
    expect(container.querySelector('.cm-lintRange-error')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'main.c' }));
    expect(container.querySelector('.cm-lintRange-error')).not.toBeNull();
  });

  it('deletes whitespace-only files without confirmation and restores focus to the active tab after mutations', () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const { view } = mount();

    addFile('blank.h');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'blank.h' }));
    act(() => {
      view.dispatch({ changes: { from: 0, insert: '  \n\t ' } });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete blank.h' }));
    expect(screen.queryByRole('tab', { name: 'blank.h' })).toBeNull();
    expect(screen.queryByText(/Delete ‘blank\.h’/)).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'list.c' }));

    addFile('extra.c');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'extra.c' }));
    act(() => {
      view.dispatch({ changes: { from: 0, insert: 'int x;' } });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Rename extra.c' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Rename extra.c' }), {
      target: { value: 'renamed.c' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'renamed.c' }));

    fireEvent.click(screen.getByRole('button', { name: 'Delete renamed.c' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('tab', { name: 'renamed.c' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'list.c' }));
  });

  it('selects and opens rename on double-clicking an inactive tab and scrolls active tabs into view', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    mount();
    addFile('second.c');
    scrollIntoView.mockClear();

    const mainTab = screen.getByRole('tab', { name: 'main.c' });
    fireEvent.doubleClick(mainTab);
    expect(mainTab.getAttribute('aria-selected')).toBe('true');
    const renameInput = screen.getByRole('textbox', { name: 'Rename main.c' });
    expect(document.activeElement).toBe(renameInput);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    fireEvent.keyDown(renameInput, { key: 'Escape' });
  });

  it('keeps active lint markers on a no-op rename', () => {
    const { runner, container } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    act(() =>
      runner.last.ended({
        reason: 'diagnostic',
        diagnostic: {
          code: 'ub.division_by_zero',
          args: {},
          range: { file: 'main.c', start: { line: 2, column: 1 }, end: { line: 2, column: 5 } },
        },
      }),
    );
    expect(container.querySelector('.cm-lintRange-error')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Rename main.c' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(container.querySelector('.cm-lintRange-error')).not.toBeNull();
  });
});
