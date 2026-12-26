// Accessible file tab bar above the editor: switch, add, rename, and delete `.c`/`.h` files
// with inline forms and text-only error notices (no native browser popups).
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { formatNumber } from '../diagnostics';
import {
  FILE_LIMIT,
  FILE_NAME_MAX_LENGTH,
  type FileNameError,
  formatRefusedName,
  validateFileName,
} from '../files';
import { m } from '../paraglide/messages';
import { Button } from './ui/button';

export interface FileTabItem {
  readonly id: string;
  readonly name: string;
}

type Mode =
  | { readonly kind: 'add' }
  | { readonly kind: 'rename'; readonly targetId: string; readonly targetName: string }
  | { readonly kind: 'confirm_delete'; readonly targetId: string; readonly targetName: string };

function fileNameErrorMessage(error: FileNameError, rawName: string): string {
  const name = formatRefusedName(rawName);
  switch (error) {
    case 'empty':
      return m.files_error_empty();
    case 'too_long':
      return m.files_error_too_long({ name, limit: formatNumber(FILE_NAME_MAX_LENGTH) });
    case 'bad_extension':
      return m.files_error_bad_extension({ name });
    case 'invalid_name':
      return m.files_error_invalid_name({ name });
    case 'duplicate':
      return m.files_error_duplicate({ name });
  }
}

function FileTabList({
  files,
  activeId,
  label,
  onSelect,
  onDoubleClick,
  tabRefs,
}: {
  files: readonly FileTabItem[];
  activeId: string;
  label: string;
  onSelect: (id: string) => void;
  onDoubleClick?: (file: FileTabItem) => void;
  tabRefs?: RefObject<Map<string, HTMLButtonElement | null>>;
}) {
  const localRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const refs = tabRefs ?? localRefs;
  const activeFile = files.find((file) => file.id === activeId) ?? files[0];
  const activeFileId = activeFile?.id;

  useEffect(() => {
    if (activeFileId === undefined) return;
    refs.current.get(activeFileId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeFileId, refs]);

  const moveFocus = (index: number) => {
    const target = files[index];
    if (target === undefined) return;
    onSelect(target.id);
    refs.current.get(target.id)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
    >
      {files.map((file, index) => {
        const active = file.id === activeFileId;
        return (
          <button
            key={file.id}
            ref={(node) => {
              if (node !== null) refs.current.set(file.id, node);
              else refs.current.delete(file.id);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-file-tab={file.name}
            className="shrink-0 rounded-md border border-transparent px-2.5 py-1 font-mono text-xs text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-selected:border-border aria-selected:bg-background aria-selected:font-medium aria-selected:text-foreground"
            onClick={() => onSelect(file.id)}
            onDoubleClick={onDoubleClick !== undefined ? () => onDoubleClick(file) : undefined}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight') {
                event.preventDefault();
                moveFocus((index + 1) % files.length);
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                moveFocus((index - 1 + files.length) % files.length);
              } else if (event.key === 'Home') {
                event.preventDefault();
                moveFocus(0);
              } else if (event.key === 'End') {
                event.preventDefault();
                moveFocus(files.length - 1);
              }
            }}
          >
            {file.name}
          </button>
        );
      })}
    </div>
  );
}

/** Read-only file tab bar for inspecting program files (e.g. inside the memory view). */
export function ReadOnlyFileTabs({
  files,
  activeId,
  onSelect,
  label,
}: {
  files: readonly FileTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  label?: string;
}) {
  return (
    <div className="flex min-w-0 items-center border-b bg-muted/30 px-1.5 py-1">
      <FileTabList
        files={files}
        activeId={activeId}
        label={label ?? m.files_tabs_label()}
        onSelect={onSelect}
      />
    </div>
  );
}

/**
 * Tab bar for the program's `.c` and `.h` files. Switching stays enabled while `locked` is true
 * (during runs, debugging, or memory view), while add, rename, and delete are disabled.
 */
export function FileTabs({
  files,
  activeId,
  locked,
  isNonEmpty,
  onSelect,
  onAdd,
  onRename,
  onDelete,
}: {
  files: readonly FileTabItem[];
  activeId: string;
  locked: boolean;
  isNonEmpty: (id: string) => boolean;
  onSelect: (id: string) => void;
  onAdd: (name: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
}) {
  const [mode, setMode] = useState<Mode>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const restoreTabFocusRef = useRef(false);
  const errorId = useId();
  const activeFile = files.find((file) => file.id === activeId) ?? files[0];
  const atLimit = files.length >= FILE_LIMIT;
  const isLastFile = files.length <= 1;

  useEffect(() => {
    if (!restoreTabFocusRef.current || mode !== undefined) return;
    restoreTabFocusRef.current = false;
    if (activeFile !== undefined) {
      tabRefs.current.get(activeFile.id)?.focus();
    }
  }, [activeFile, mode]);

  // Close any open inline mutation panel once editing becomes locked.
  useEffect(() => {
    if (locked) {
      setMode(undefined);
      setDraft('');
      setError(undefined);
    }
  }, [locked]);

  // Close file-targeted inline panels when switching to another tab.
  useEffect(() => {
    if (mode !== undefined && mode.kind !== 'add' && mode.targetId !== activeId) {
      setMode(undefined);
      setDraft('');
      setError(undefined);
    }
  }, [activeId, mode]);

  useEffect(() => {
    if (mode === undefined) return;
    if (mode.kind === 'add' || mode.kind === 'rename') {
      inputRef.current?.focus();
      if (mode.kind === 'rename') inputRef.current?.select();
    } else {
      cancelRef.current?.focus();
    }
  }, [mode]);

  const closeMode = () => {
    setMode(undefined);
    setDraft('');
    setError(undefined);
    if (activeFile !== undefined) {
      tabRefs.current.get(activeFile.id)?.focus();
    }
  };

  const openAdd = () => {
    if (locked || atLimit) return;
    setDraft('');
    setError(undefined);
    setMode({ kind: 'add' });
  };

  const openRename = (file: FileTabItem) => {
    if (locked) return;
    setDraft(file.name);
    setError(undefined);
    setMode({ kind: 'rename', targetId: file.id, targetName: file.name });
  };

  const handleDeleteClick = () => {
    if (locked || activeFile === undefined || isLastFile) return;
    setError(undefined);
    if (isNonEmpty(activeFile.id)) {
      setMode({ kind: 'confirm_delete', targetId: activeFile.id, targetName: activeFile.name });
      return;
    }
    setMode(undefined);
    restoreTabFocusRef.current = true;
    onDelete(activeFile.id);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (locked || mode === undefined || mode.kind === 'confirm_delete') return;
    if (mode.kind === 'add') {
      if (files.length >= FILE_LIMIT) {
        setError(m.files_error_limit({ limit: formatNumber(FILE_LIMIT) }));
        inputRef.current?.focus();
        return;
      }
      const validation = validateFileName(
        draft,
        files.map((file) => file.name),
      );
      if (!validation.ok) {
        setError(fileNameErrorMessage(validation.error, draft));
        inputRef.current?.focus();
        return;
      }
      restoreTabFocusRef.current = true;
      onAdd(draft);
      setMode(undefined);
      setDraft('');
      setError(undefined);
      return;
    }
    const validation = validateFileName(
      draft,
      files.map((file) => file.name),
      { exclude: mode.targetName },
    );
    if (!validation.ok) {
      setError(fileNameErrorMessage(validation.error, draft));
      inputRef.current?.focus();
      return;
    }
    restoreTabFocusRef.current = true;
    onRename(mode.targetId, draft);
    setMode(undefined);
    setDraft('');
    setError(undefined);
  };

  const addLabel = atLimit ? m.files_add_limit({ limit: formatNumber(FILE_LIMIT) }) : m.files_add();
  const renameLabel = activeFile !== undefined ? m.files_rename({ name: activeFile.name }) : '';
  const deleteLabel = activeFile !== undefined ? m.files_delete({ name: activeFile.name }) : '';

  return (
    <div className="flex flex-col border-b bg-muted/30">
      <div className="flex min-w-0 items-center gap-1 px-1.5 py-1">
        <FileTabList
          files={files}
          activeId={activeId}
          label={m.files_tabs_label()}
          onSelect={onSelect}
          onDoubleClick={(file) => {
            if (locked) return;
            onSelect(file.id);
            openRename(file);
          }}
          tabRefs={tabRefs}
        />
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={addLabel}
            title={addLabel}
            disabled={locked || atLimit}
            onClick={openAdd}
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={renameLabel}
            title={renameLabel}
            disabled={locked || activeFile === undefined}
            onClick={() => {
              if (activeFile !== undefined) openRename(activeFile);
            }}
          >
            <Pencil aria-hidden="true" className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={deleteLabel}
            title={deleteLabel}
            disabled={locked || isLastFile || activeFile === undefined}
            onClick={handleDeleteClick}
          >
            <Trash2 aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>
      {!locked && mode !== undefined && (mode.kind === 'add' || mode.kind === 'rename') && (
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-1 border-t bg-background px-2 py-1.5"
        >
          <div className="flex items-center gap-1.5">
            <input
              ref={inputRef}
              type="text"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeMode();
                }
              }}
              aria-label={
                mode.kind === 'add'
                  ? m.files_new_name_label()
                  : m.files_rename_label({ name: mode.targetName })
              }
              placeholder={m.files_name_placeholder()}
              aria-invalid={error !== undefined ? true : undefined}
              aria-describedby={error !== undefined ? errorId : undefined}
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="submit" size="sm" variant="default">
              {mode.kind === 'add' ? m.files_create() : m.files_save_rename()}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={closeMode}>
              {m.files_cancel()}
            </Button>
          </div>
          {error !== undefined && (
            <p id={errorId} role="alert" className="break-all text-xs text-destructive">
              {error}
            </p>
          )}
        </form>
      )}
      {!locked && mode !== undefined && mode.kind === 'confirm_delete' && (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape dismisses the inline confirmation panel.
        <div
          className="flex flex-wrap items-center gap-1.5 border-t bg-background px-2 py-1.5"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeMode();
            }
          }}
        >
          <span className="min-w-0 flex-1 break-all text-xs">
            {m.files_delete_confirm({ name: mode.targetName })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={() => {
              restoreTabFocusRef.current = true;
              onDelete(mode.targetId);
              setMode(undefined);
              setError(undefined);
            }}
          >
            {m.files_delete_confirm_action()}
          </Button>
          <Button ref={cancelRef} type="button" size="sm" variant="ghost" onClick={closeMode}>
            {m.files_cancel()}
          </Button>
        </div>
      )}
    </div>
  );
}
