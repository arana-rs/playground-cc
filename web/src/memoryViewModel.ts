// Pure snapshot view helpers for the memory view modal (design/memory-view.md):
// stable cell IDs, detail filtering, change diffing, pointer target lookup, and grid rows.
import type { MemoryBlock, MemoryBox, MemoryPointerTarget, MemorySnapshot } from 'engine';

export type SectionKind = 'static' | 'stack' | 'heap';

export type CellChangeKind = 'initialized' | 'modified' | 'deleted' | 'dangling';

export interface BlockEntry {
  readonly section: SectionKind;
  readonly block: MemoryBlock;
  readonly visibleBoxes: readonly MemoryBox[];
}

export interface CellMeta {
  readonly id: string;
  readonly section: SectionKind;
  readonly block: MemoryBlock;
  readonly box?: MemoryBox;
  readonly cellKind: 'box' | 'dead' | 'zero';
}

export interface MemoryIndex {
  readonly blocksById: ReadonlyMap<number, BlockEntry>;
  readonly cellsById: ReadonlyMap<string, CellMeta>;
}

export interface PointerTargetLabels {
  readonly stringLiteral: string;
  readonly padding: string;
  readonly ellipsis: string;
  readonly freed: string;
  readonly outOfScope: string;
}

export interface ResolvedPointerTarget {
  readonly section: SectionKind;
  readonly collapsedSection?: SectionKind;
  readonly cellIds: readonly string[];
  readonly targetLabel: string;
}

export function boxCellId(blockId: number, box: MemoryBox): string {
  return `${blockId}:${box.kind}:${box.offset}:${box.label}`;
}

export function deadBlockCellId(blockId: number): string {
  return `dead:${blockId}`;
}

export function zeroBlockCellId(blockId: number): string {
  return `zero:${blockId}`;
}

export function visibleBoxesOf(block: MemoryBlock, detailed: boolean): readonly MemoryBox[] {
  return detailed ? block.boxes : block.boxes.filter((box) => box.kind !== 'padding');
}

function pointerSignature(pointer: MemoryPointerTarget | undefined): string {
  if (pointer === undefined) return 'none';
  if (pointer.kind === 'null') return 'null';
  if (pointer.kind === 'invalid') return 'invalid';
  if (pointer.kind === 'function') return `fn:${pointer.name}`;
  return `block:${pointer.blockId}:${pointer.offset}:${pointer.pastEnd ? 1 : 0}`;
}

function isCoveredByPrevKind(prevBlock: MemoryBlock, box: MemoryBox): boolean {
  const start = box.offset;
  const end = box.offset + box.size;
  if (end <= start) return false;
  const ranges = prevBlock.boxes
    .filter(
      (prev) => prev.kind === box.kind && prev.offset < end && prev.offset + prev.size > start,
    )
    .sort((a, b) => a.offset - b.offset);
  let cursor = start;
  for (const prev of ranges) {
    if (prev.offset > cursor) return false;
    cursor = Math.max(cursor, prev.offset + prev.size);
    if (cursor >= end) return true;
  }
  return false;
}

function collectLiveBlocks(snapshot: MemorySnapshot): MemoryBlock[] {
  const blocks: MemoryBlock[] = [];
  for (const block of snapshot.staticData.blocks) blocks.push(block);
  for (const frame of snapshot.stack.frames) {
    for (const block of frame.blocks) blocks.push(block);
  }
  for (const block of snapshot.heap.blocks) {
    if (block.alive) blocks.push(block);
  }
  return blocks;
}

/** Compares current snapshot boxes against the immediately preceding pause's snapshot. */
export function diffChangedBoxes(
  current: MemorySnapshot,
  previous: MemorySnapshot | undefined,
): ReadonlyMap<string, CellChangeKind> {
  const changes = new Map<string, CellChangeKind>();
  if (previous === undefined) return changes;

  const prevLiveBlocks = new Map<number, MemoryBlock>();
  const prevBoxesByKey = new Map<string, MemoryBox>();
  for (const block of collectLiveBlocks(previous)) {
    prevLiveBlocks.set(block.id, block);
    for (const box of block.boxes) {
      if (box.kind === 'padding' || box.kind === 'ellipsis') continue;
      prevBoxesByKey.set(`${block.id}\0${box.label}`, box);
    }
  }

  const currLiveBlocks = collectLiveBlocks(current);
  const currLiveBlockIds = new Set<number>();
  for (const block of currLiveBlocks) currLiveBlockIds.add(block.id);

  const newlyDeadBlockIds = new Set<number>();
  for (const blockId of prevLiveBlocks.keys()) {
    if (!currLiveBlockIds.has(blockId)) newlyDeadBlockIds.add(blockId);
  }

  for (const block of current.heap.blocks) {
    if (!block.alive && newlyDeadBlockIds.has(block.id)) {
      changes.set(deadBlockCellId(block.id), 'deleted');
    }
  }
  for (const block of current.stack.deadLocals) {
    if (newlyDeadBlockIds.has(block.id)) {
      changes.set(deadBlockCellId(block.id), 'deleted');
    }
  }

  for (const block of currLiveBlocks) {
    if (block.kind === 'string') continue;
    const prevBlock = prevLiveBlocks.get(block.id);
    for (const box of block.boxes) {
      if (box.kind === 'padding' || box.kind === 'ellipsis') continue;
      const cellId = boxCellId(block.id, box);
      const prevBox = prevBoxesByKey.get(`${block.id}\0${box.label}`);

      if (
        (box.pointer?.kind === 'block' && newlyDeadBlockIds.has(box.pointer.blockId)) ||
        (box.pointer?.kind === 'invalid' && prevBox?.pointer?.kind !== 'invalid')
      ) {
        changes.set(cellId, 'dangling');
        continue;
      }

      if (prevBlock === undefined) {
        if (box.kind === 'value' || box.kind === 'zero') {
          changes.set(cellId, 'initialized');
        }
        continue;
      }
      if (prevBox !== undefined) {
        if (prevBox.kind === 'unwritten' && (box.kind === 'value' || box.kind === 'zero')) {
          changes.set(cellId, 'initialized');
        } else if (
          prevBox.kind !== box.kind ||
          prevBox.value !== box.value ||
          pointerSignature(prevBox.pointer) !== pointerSignature(box.pointer)
        ) {
          changes.set(cellId, 'modified');
        }
        continue;
      }
      if (box.kind === 'value') {
        changes.set(
          cellId,
          isCoveredByPrevKind(prevBlock, { ...box, kind: 'unwritten' })
            ? 'initialized'
            : 'modified',
        );
      } else if (!isCoveredByPrevKind(prevBlock, box)) {
        changes.set(cellId, 'modified');
      }
    }
  }

  return changes;
}

/** Indexes every block and rendered cell in visual section order for pointer lookup and inspection. */
export function buildMemoryIndex(snapshot: MemorySnapshot, detailed: boolean): MemoryIndex {
  const blocksById = new Map<number, BlockEntry>();
  const cellsById = new Map<string, CellMeta>();

  const registerBoxBlock = (section: SectionKind, block: MemoryBlock) => {
    const visibleBoxes = visibleBoxesOf(block, detailed);
    blocksById.set(block.id, { section, block, visibleBoxes });
    for (const box of visibleBoxes) {
      const id = boxCellId(block.id, box);
      cellsById.set(id, { id, section, block, box, cellKind: 'box' });
    }
  };

  for (const block of snapshot.staticData.blocks) {
    if (block.kind === 'global') registerBoxBlock('static', block);
  }
  for (const block of snapshot.staticData.blocks) {
    if (block.kind === 'string') registerBoxBlock('static', block);
  }

  for (let i = snapshot.stack.frames.length - 1; i >= 0; i--) {
    const frame = snapshot.stack.frames[i];
    if (frame === undefined) continue;
    for (const block of frame.blocks) registerBoxBlock('stack', block);
  }
  for (const block of snapshot.stack.deadLocals) {
    blocksById.set(block.id, { section: 'stack', block, visibleBoxes: [] });
    const id = deadBlockCellId(block.id);
    cellsById.set(id, { id, section: 'stack', block, cellKind: 'dead' });
  }

  for (const block of snapshot.heap.blocks) {
    if (!block.alive) {
      blocksById.set(block.id, { section: 'heap', block, visibleBoxes: [] });
      const id = deadBlockCellId(block.id);
      cellsById.set(id, { id, section: 'heap', block, cellKind: 'dead' });
    } else if (block.size === 0) {
      blocksById.set(block.id, { section: 'heap', block, visibleBoxes: [] });
      const id = zeroBlockCellId(block.id);
      cellsById.set(id, { id, section: 'heap', block, cellKind: 'zero' });
    } else {
      registerBoxBlock('heap', block);
    }
  }

  return { blocksById, cellsById };
}

function formatTargetBoxLabel(
  block: MemoryBlock,
  box: MemoryBox,
  labels: PointerTargetLabels,
): string {
  if (box.kind === 'padding') {
    return box.label !== '' ? `${labels.padding} (${box.label})` : labels.padding;
  }
  if (box.kind === 'ellipsis') return labels.ellipsis;
  if (block.kind === 'string') return `${labels.stringLiteral} ${box.label}`;
  if (block.kind === 'heap') return `${block.allocator ?? 'malloc'} ${box.label}`;
  return box.label;
}

/** Resolves a pointer target to visible cells, a dead block, or a collapsed section header. */
export function resolvePointerTarget(
  pointer: MemoryPointerTarget | undefined,
  index: MemoryIndex,
  openSections: Readonly<Record<SectionKind, boolean>>,
  labels: PointerTargetLabels,
): ResolvedPointerTarget | undefined {
  if (pointer === undefined || pointer.kind !== 'block' || pointer.pastEnd) return undefined;
  const entry = index.blocksById.get(pointer.blockId);
  if (entry === undefined) return undefined;

  const isOpen = openSections[entry.section];
  if (!entry.block.alive) {
    const state = entry.block.kind === 'heap' ? labels.freed : labels.outOfScope;
    const targetLabel =
      entry.block.name !== undefined
        ? `${entry.block.name} (${state})`
        : `${entry.block.allocator ?? 'malloc'} (${state})`;
    return {
      section: entry.section,
      ...(!isOpen && { collapsedSection: entry.section }),
      cellIds: isOpen ? [deadBlockCellId(entry.block.id)] : [],
      targetLabel,
    };
  }

  const contains = (box: MemoryBox) =>
    box.offset <= pointer.offset && pointer.offset < box.offset + box.size;
  let matches = entry.visibleBoxes.filter((box) => box.kind !== 'ellipsis' && contains(box));
  if (matches.length === 0) {
    matches = entry.visibleBoxes.filter((box) => box.kind === 'ellipsis' && contains(box));
  }
  if (matches.length === 0) return undefined;

  const primary = matches.find((box) => box.offset === pointer.offset) ?? matches[0];
  if (primary === undefined) return undefined;

  return {
    section: entry.section,
    ...(!isOpen && { collapsedSection: entry.section }),
    cellIds: isOpen ? matches.map((box) => boxCellId(entry.block.id, box)) : [],
    targetLabel: formatTargetBoxLabel(entry.block, primary, labels),
  };
}

/** Builds visual keyboard grid rows across all currently expanded memory sections. */
export function buildGridRows(
  snapshot: MemorySnapshot,
  detailed: boolean,
  openSections: Readonly<Record<SectionKind, boolean>>,
): string[][] {
  const rows: string[][] = [];

  if (openSections.static) {
    const globalRow: string[] = [];
    for (const block of snapshot.staticData.blocks) {
      if (block.kind !== 'global') continue;
      for (const box of visibleBoxesOf(block, detailed)) {
        globalRow.push(boxCellId(block.id, box));
      }
    }
    if (globalRow.length > 0) rows.push(globalRow);

    const stringRow: string[] = [];
    for (const block of snapshot.staticData.blocks) {
      if (block.kind !== 'string') continue;
      for (const box of visibleBoxesOf(block, detailed)) {
        stringRow.push(boxCellId(block.id, box));
      }
    }
    if (stringRow.length > 0) rows.push(stringRow);
  }

  if (openSections.stack) {
    for (let i = snapshot.stack.frames.length - 1; i >= 0; i--) {
      const frame = snapshot.stack.frames[i];
      if (frame === undefined) continue;
      const frameRow: string[] = [];
      for (const block of frame.blocks) {
        for (const box of visibleBoxesOf(block, detailed)) {
          frameRow.push(boxCellId(block.id, box));
        }
      }
      if (frameRow.length > 0) rows.push(frameRow);
    }

    const deadRow = snapshot.stack.deadLocals.map((block) => deadBlockCellId(block.id));
    if (deadRow.length > 0) rows.push(deadRow);
  }

  if (openSections.heap) {
    const heapRow: string[] = [];
    for (const block of snapshot.heap.blocks) {
      if (!block.alive) {
        heapRow.push(deadBlockCellId(block.id));
      } else if (block.size === 0) {
        heapRow.push(zeroBlockCellId(block.id));
      } else {
        for (const box of visibleBoxesOf(block, detailed)) {
          heapRow.push(boxCellId(block.id, box));
        }
      }
    }
    if (heapRow.length > 0) rows.push(heapRow);
  }

  return rows;
}
