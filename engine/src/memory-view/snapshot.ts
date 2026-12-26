// Zero-step-cost snapshot builder for the memory view (design/memory-view.md#drawing).
// Builds live Stack frames (with aggregates), dead locals, live and freed Heap blocks (decoded via
// ByteTypeTag and calloc zero runs), Static data (globals, function statics, referenced string
// literals), and enforces per-block and per-snapshot box limits.
import { cutText, formatAddress, formatCharLiteral, formatFloatValue } from '../debug/format';
import type { Interpreter } from '../interpreter';
import type { Limits } from '../limits';
import {
  type Block,
  isProvenanceByteValue,
  type Memory,
  type PointerValue,
  type RuntimeValue,
} from '../memory';
import { formatType, isEnum, isScalar, sizeOf, type Type } from '../types';
import type {
  MemoryBlock,
  MemoryBox,
  MemoryFrame,
  MemoryPointerTarget,
  MemorySnapshot,
} from './types';

const EMPTY_SNAPSHOT: MemorySnapshot = {
  stack: { frames: [], deadLocals: [], moreFrames: 0, moreBlocks: 0 },
  heap: { blocks: [], moreBlocks: 0 },
  staticData: { blocks: [], moreBlocks: 0 },
};

interface AddressedBlock {
  readonly address: bigint;
  readonly block: MemoryBlock;
}

interface BoxCollector {
  readonly boxes: MemoryBox[];
  readonly targets: Map<MemoryBox, Block>;
  readonly truncated: boolean;
  add(box: MemoryBox, targetBlock?: Block): boolean;
  addPadding(offset: number, size: number, path: string, textLimit: number): void;
}

function countScalarsBig(type: Type): bigint {
  if (isScalar(type)) return 1n;
  if (type.kind === 'array') {
    const len = type.length ?? 0n;
    return len <= 0n ? 0n : len * countScalarsBig(type.element);
  }
  if (type.kind === 'struct' || type.kind === 'union') {
    let sum = 0n;
    for (const member of type.def.members) sum += countScalarsBig(member.type);
    return sum;
  }
  return 0n;
}

function countScalars(type: Type): number {
  const total = countScalarsBig(type);
  return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total);
}

function createBoxCollector(
  block: Block,
  maxDataBoxes: number,
  maxTotalBoxes: number,
  totalElements?: number,
): BoxCollector {
  const boxes: MemoryBox[] = [];
  const targets = new Map<MemoryBox, Block>();
  let dataCount = 0;
  let truncated = false;

  return {
    boxes,
    targets,
    get truncated() {
      return truncated;
    },
    addPadding(offset, size, path, textLimit) {
      if (truncated || size <= 0) return;
      const prev = boxes[boxes.length - 1];
      if (prev !== undefined && prev.kind === 'padding' && prev.offset + prev.size === offset) {
        boxes[boxes.length - 1] = {
          ...prev,
          size: prev.size + size,
          label: cutText(path, textLimit),
        };
        return;
      }
      if (boxes.length >= maxTotalBoxes) return;
      boxes.push({
        kind: 'padding',
        address: formatAddress(block.address + BigInt(offset)),
        offset,
        size,
        value: '?',
        label: cutText(path, textLimit),
      });
    },
    add(box, targetBlock) {
      if (!truncated && dataCount < maxDataBoxes && boxes.length < maxTotalBoxes) {
        boxes.push(box);
        dataCount += 1;
        if (targetBlock !== undefined) targets.set(box, targetBlock);
        return true;
      }
      while (boxes.length > 0 && boxes[boxes.length - 1]?.kind === 'padding') {
        boxes.pop();
      }
      let ellipsisOffset = box.offset;
      if (boxes.length >= maxTotalBoxes || dataCount >= maxDataBoxes) {
        const popped = boxes.pop();
        if (popped !== undefined) {
          targets.delete(popped);
          dataCount -= 1;
          ellipsisOffset = popped.offset;
        }
        while (boxes.length > 0 && boxes[boxes.length - 1]?.kind === 'padding') {
          const poppedPad = boxes.pop();
          if (poppedPad !== undefined) ellipsisOffset = poppedPad.offset;
        }
      }
      const remaining =
        totalElements !== undefined ? Math.max(1, totalElements - dataCount) : undefined;
      boxes.push({
        kind: 'ellipsis',
        offset: ellipsisOffset,
        size: Math.max(0, block.size - ellipsisOffset),
        value: '…',
        label: '',
        ...(remaining !== undefined && { remaining }),
      });
      truncated = true;
      return false;
    },
  };
}

function byBigIntAddress(a: { readonly address: bigint }, b: { readonly address: bigint }): number {
  return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
}

function formatScalarValue(
  value: RuntimeValue,
  type: Type,
  textLimit: number,
): { value: string; pointer?: MemoryPointerTarget; targetBlock?: Block } {
  if (type.kind === 'pointer') {
    const ptr = value as PointerValue;
    if (ptr.invalid) {
      return { value: formatAddress(ptr.address), pointer: { kind: 'invalid' } };
    }
    if (ptr.fn !== undefined) {
      const rawName =
        ptr.fn.storage === 'static' && ptr.fn.file !== undefined
          ? `${ptr.fn.file}::${ptr.fn.name}`
          : ptr.fn.name;
      const name = cutText(rawName, textLimit);
      return { value: name, pointer: { kind: 'function', name } };
    }
    if (ptr.block === null) {
      return { value: 'NULL', pointer: { kind: 'null' } };
    }
    const pastEnd = ptr.offset >= BigInt(ptr.block.size);
    return {
      value: formatAddress(ptr.address),
      pointer: {
        kind: 'block',
        blockId: ptr.block.id,
        offset: Number(ptr.offset),
        ...(pastEnd && { pastEnd: true }),
      },
      targetBlock: ptr.block,
    };
  }
  if (isEnum(type)) {
    const raw = value as bigint;
    const match = type.def.enumerators.find((e) => e.value === raw);
    if (match !== undefined) return { value: cutText(match.name, textLimit) };
    return { value: raw.toString(10) };
  }
  if (type.kind === 'scalar') {
    if (type.base === '_Bool') {
      return { value: (value as bigint) !== 0n ? 'true' : 'false' };
    }
    if (type.base === 'char') {
      return { value: formatCharLiteral(Number((value as bigint) & 0xffn)) };
    }
    if (type.base === 'float' || type.base === 'double') {
      return { value: formatFloatValue(value as number, type.base === 'float') };
    }
    const raw = isProvenanceByteValue(value) ? value.value : (value as bigint);
    return { value: raw.toString(10) };
  }
  throw new Error('expected scalar type');
}

function appendTypedBoxes(
  collector: BoxCollector,
  memory: Memory,
  block: Block,
  type: Type,
  offset: number,
  path: string,
  textLimit: number,
): void {
  if (collector.truncated) return;

  if (isScalar(type)) {
    const read = memory.readScalarDebug(block, BigInt(offset), type);
    const typeText = cutText(formatType(type), textLimit);
    const label = cutText(path, textLimit);
    const address = formatAddress(block.address + BigInt(offset));
    const size = sizeOf(type);

    if (read === undefined || read.kind === 'unwritten') {
      collector.add({
        kind: 'unwritten',
        address,
        offset,
        size,
        value: '?',
        label,
        type: typeText,
      });
      return;
    }

    const formatted = formatScalarValue(read.value, type, textLimit);
    collector.add(
      {
        kind: 'value',
        address,
        offset,
        size,
        value: formatted.value,
        label,
        type: typeText,
        ...(formatted.pointer !== undefined && { pointer: formatted.pointer }),
      },
      formatted.targetBlock,
    );
    return;
  }

  if (type.kind === 'array') {
    const count = Number(type.length ?? 0n);
    const elemSize = sizeOf(type.element);
    for (let i = 0; i < count; i++) {
      appendTypedBoxes(
        collector,
        memory,
        block,
        type.element,
        offset + i * elemSize,
        `${path}[${i}]`,
        textLimit,
      );
      if (collector.truncated) return;
    }
    return;
  }

  if (type.kind === 'struct') {
    let cursor = 0;
    for (const member of type.def.members) {
      const memberOffset = Number(member.offset);
      if (memberOffset > cursor) {
        collector.addPadding(offset + cursor, memberOffset - cursor, path, textLimit);
      }
      appendTypedBoxes(
        collector,
        memory,
        block,
        member.type,
        offset + memberOffset,
        `${path}.${member.name}`,
        textLimit,
      );
      if (collector.truncated) return;
      cursor = memberOffset + sizeOf(member.type);
    }
    const structSize = sizeOf(type);
    if (structSize > cursor) {
      collector.addPadding(offset + cursor, structSize - cursor, path, textLimit);
    }
    return;
  }

  if (type.kind === 'union') {
    for (const member of type.def.members) {
      appendTypedBoxes(
        collector,
        memory,
        block,
        member.type,
        offset,
        `${path}.${member.name}`,
        textLimit,
      );
      if (collector.truncated) return;
    }
  }
}

function buildTypedBoxes(
  memory: Memory,
  block: Block,
  type: Type,
  rootLabel: string,
  maxDataBoxes: number,
  maxTotalBoxes: number,
  textLimit: number,
): BoxCollector {
  const collector = createBoxCollector(block, maxDataBoxes, maxTotalBoxes, countScalars(type));
  appendTypedBoxes(collector, memory, block, type, 0, rootLabel, textLimit);
  return collector;
}

function hasCompleteTag(block: Block, pos: number, tagType: Type, scalarSize: number): boolean {
  if (scalarSize <= 0 || pos + scalarSize > block.size) return false;
  for (let i = 1; i < scalarSize; i++) {
    const next = block.readRaw(pos + i);
    if (
      !next.init ||
      next.zeroed ||
      next.tag === undefined ||
      next.tag.type !== tagType ||
      next.tag.index !== i
    ) {
      return false;
    }
  }
  return true;
}

function buildHeapBoxes(
  memory: Memory,
  block: Block,
  maxBoxes: number,
  textLimit: number,
): BoxCollector {
  const collector = createBoxCollector(block, maxBoxes, maxBoxes);
  if (block.size === 0) return collector;

  let pos = 0;
  while (pos < block.size && !collector.truncated) {
    const cell = block.readRaw(pos);
    const address = formatAddress(block.address + BigInt(pos));

    if (!cell.init) {
      const len = block.runLength(pos, 'unwritten');
      collector.add({
        kind: 'unwritten',
        address,
        offset: pos,
        size: len,
        value: '?',
        label: `+${pos} (${len} B)`,
      });
      pos += len;
      continue;
    }

    if (cell.zeroed) {
      const len = block.runLength(pos, 'zeroed');
      collector.add({
        kind: 'zero',
        address,
        offset: pos,
        size: len,
        value: '0',
        label: `+${pos} (${len} B)`,
      });
      pos += len;
      continue;
    }

    if (cell.tag !== undefined && cell.tag.index === 0) {
      const tagType = cell.tag.type;
      const scalarSize = sizeOf(tagType);
      if (hasCompleteTag(block, pos, tagType, scalarSize)) {
        const read = memory.readScalarDebug(block, BigInt(pos), tagType);
        if (read !== undefined && read.kind === 'value') {
          const formatted = formatScalarValue(read.value, tagType, textLimit);
          collector.add(
            {
              kind: 'value',
              address,
              offset: pos,
              size: scalarSize,
              value: formatted.value,
              label: `+${pos}`,
              type: cutText(formatType(tagType), textLimit),
              ...(formatted.pointer !== undefined && { pointer: formatted.pointer }),
            },
            formatted.targetBlock,
          );
          pos += scalarSize;
          continue;
        }
      }
    }

    collector.add({
      kind: 'value',
      address,
      offset: pos,
      size: 1,
      value: `0x${cell.byte.toString(16).padStart(2, '0')}`,
      label: `+${pos}`,
    });
    pos += 1;
  }

  return collector;
}

function buildStringBoxes(block: Block, maxBoxes: number): BoxCollector {
  const collector = createBoxCollector(block, maxBoxes, maxBoxes, block.size);
  for (let pos = 0; pos < block.size && !collector.truncated; pos++) {
    const cell = block.readRaw(pos);
    collector.add({
      kind: 'value',
      address: formatAddress(block.address + BigInt(pos)),
      offset: pos,
      size: 1,
      value: formatCharLiteral(cell.byte),
      label: `[${pos}]`,
      type: 'const char',
    });
  }
  return collector;
}

/** Builds a snapshot of the paused program's memory at zero cost in steps. */
export function buildMemorySnapshot(
  interpreter: Interpreter | undefined,
  limits: Readonly<Limits>,
  diagnosticBlock?: Block,
): MemorySnapshot {
  if (interpreter === undefined) return EMPTY_SNAPSHOT;

  const exited = interpreter.exitStatus() !== undefined;
  const memory = interpreter.memory;
  const blockCap = limits.memoryViewBlock;
  let remaining = limits.memoryViewSnapshot;

  const referencedStrings = new Map<number, Block>();
  const deadHeaps = new Map<number, Block>();
  const deadLocals = new Map<number, Block>();

  const recordPointerTarget = (block: Block | undefined): void => {
    if (block === undefined) return;
    if (block.kind === 'string' && block.alive) {
      referencedStrings.set(block.id, block);
    } else if (block.kind === 'heap' && !block.alive) {
      deadHeaps.set(block.id, block);
    } else if (block.kind === 'local' && (!block.alive || exited)) {
      deadLocals.set(block.id, block);
    }
  };

  if (
    diagnosticBlock !== undefined &&
    diagnosticBlock.id > 0 &&
    (diagnosticBlock.kind !== 'local' ||
      diagnosticBlock.name !== undefined ||
      diagnosticBlock.ownerFunction !== undefined)
  ) {
    recordPointerTarget(diagnosticBlock);
  }

  const emittedBlockIds = new Set<number>();

  const recordCommittedTargets = (collector: BoxCollector): void => {
    for (const box of collector.boxes) {
      recordPointerTarget(collector.targets.get(box));
    }
  };

  const frames: MemoryFrame[] = [];
  const deadLocalEntries: AddressedBlock[] = [];
  const includedDeadLocals = new Set<number>();
  let moreFrames = 0;
  let stackMoreBlocks = 0;

  const heapEntries: AddressedBlock[] = [];
  const includedHeaps = new Set<number>();
  let heapMoreBlocks = 0;

  const staticBlocks: MemoryBlock[] = [];
  let staticMoreBlocks = 0;

  const toDeadLocalBlock = (block: Block): MemoryBlock => ({
    id: block.id,
    kind: 'local',
    alive: false,
    address: formatAddress(block.address),
    size: block.size,
    ...(block.name !== undefined && { name: cutText(block.name, limits.text) }),
    ...(block.ownerFunction !== undefined && {
      ownerFunction: cutText(block.ownerFunction, limits.text),
    }),
    ...(block.createdAt !== undefined && { location: block.createdAt }),
    boxes: [],
  });

  const toEmptyHeapBlock = (block: Block): MemoryBlock => ({
    id: block.id,
    kind: 'heap',
    alive: block.alive,
    address: formatAddress(block.address),
    size: block.size,
    ...(block.allocator !== undefined && { allocator: block.allocator }),
    ...(block.createdAt !== undefined && { location: block.createdAt }),
    boxes: [],
  });

  const flushDeadLocals = (): void => {
    const pending = [...deadLocals.values()]
      .filter((block) => !includedDeadLocals.has(block.id))
      .sort(byBigIntAddress);
    for (const block of pending) {
      includedDeadLocals.add(block.id);
      if (remaining < 1) {
        stackMoreBlocks += 1;
        continue;
      }
      remaining -= 1;
      emittedBlockIds.add(block.id);
      deadLocalEntries.push({ address: block.address, block: toDeadLocalBlock(block) });
    }
  };

  const flushDeadHeaps = (): void => {
    const pending = [...deadHeaps.values()]
      .filter((block) => !includedHeaps.has(block.id))
      .sort(byBigIntAddress);
    for (const block of pending) {
      includedHeaps.add(block.id);
      if (remaining < 1) {
        heapMoreBlocks += 1;
        continue;
      }
      remaining -= 1;
      emittedBlockIds.add(block.id);
      heapEntries.push({ address: block.address, block: toEmptyHeapBlock(block) });
    }
  };

  // Phase 1: Live Stack frames (innermost first so active frames keep budget priority).
  if (!exited) {
    const debugFrames = interpreter.debugFrames();
    let stackFull = false;

    for (let fi = 0; fi < debugFrames.length; fi++) {
      if (stackFull || remaining < 1) {
        moreFrames += debugFrames.length - fi;
        break;
      }
      const frame = debugFrames[fi];
      if (frame === undefined) continue;
      remaining -= 1;

      const location = interpreter.currentStopLocation(frame.index);
      const liveVars: {
        sym: NonNullable<(typeof frame.fn.locals)[number]>;
        block: Block;
      }[] = [];

      for (let slot = 0; slot < frame.fn.locals.length; slot++) {
        const sym = frame.fn.locals[slot];
        const block = frame.blocks[slot];
        if (sym === undefined || block === undefined || !block.alive) continue;
        liveVars.push({ sym, block });
      }
      liveVars.sort((a, b) => byBigIntAddress(a.block, b.block));

      const blocks: MemoryBlock[] = [];
      let omittedBlocks = 0;
      for (let vi = 0; vi < liveVars.length; vi++) {
        const item = liveVars[vi];
        if (item === undefined) continue;
        if (remaining < 2) {
          omittedBlocks = liveVars.length - vi;
          stackMoreBlocks += omittedBlocks;
          stackFull = true;
          break;
        }
        const maxDataBoxes = Math.min(blockCap, remaining - 1);
        const collector = buildTypedBoxes(
          memory,
          item.block,
          item.sym.type,
          item.sym.name,
          maxDataBoxes,
          remaining - 1,
          limits.text,
        );
        remaining -= 1 + collector.boxes.length;
        recordCommittedTargets(collector);
        emittedBlockIds.add(item.block.id);

        blocks.push({
          id: item.block.id,
          kind: 'local',
          alive: true,
          address: formatAddress(item.block.address),
          size: item.block.size,
          name: cutText(item.sym.name, limits.text),
          ...(item.block.ownerFunction !== undefined && {
            ownerFunction: cutText(item.block.ownerFunction, limits.text),
          }),
          ...(item.block.createdAt !== undefined && { location: item.block.createdAt }),
          boxes: collector.boxes,
        });
      }

      frames.push({
        function: cutText(frame.fn.name, limits.text),
        ...(location !== undefined && { location }),
        blocks,
        ...(omittedBlocks > 0 && { omittedBlocks }),
      });
    }
  }

  // Phase 2: Dead locals already referenced by Stack pointers.
  flushDeadLocals();

  // Phase 3: Heap blocks (live + freed already referenced by Stack), in address order.
  const heapCandidateMap = new Map<number, Block>();
  for (const block of memory.liveHeapBlocks()) heapCandidateMap.set(block.id, block);
  for (const block of deadHeaps.values()) heapCandidateMap.set(block.id, block);
  const heapCandidates = [...heapCandidateMap.values()].sort(byBigIntAddress);

  for (const block of heapCandidates) {
    includedHeaps.add(block.id);
    if (!block.alive || block.size === 0) {
      if (remaining < 1) {
        heapMoreBlocks += 1;
        continue;
      }
      remaining -= 1;
      emittedBlockIds.add(block.id);
      heapEntries.push({ address: block.address, block: toEmptyHeapBlock(block) });
      continue;
    }

    if (remaining < 2) {
      heapMoreBlocks += 1;
      continue;
    }
    const maxBoxes = Math.min(blockCap, remaining - 1);
    const collector = buildHeapBoxes(memory, block, maxBoxes, limits.text);
    remaining -= 1 + collector.boxes.length;
    recordCommittedTargets(collector);
    emittedBlockIds.add(block.id);

    heapEntries.push({
      address: block.address,
      block: {
        id: block.id,
        kind: 'heap',
        alive: true,
        address: formatAddress(block.address),
        size: block.size,
        ...(block.allocator !== undefined && { allocator: block.allocator }),
        ...(block.createdAt !== undefined && { location: block.createdAt }),
        boxes: collector.boxes,
      },
    });
  }
  flushDeadHeaps();

  // Phase 4: Static data (globals & function statics, then referenced string literals).
  const staticCandidates: {
    readonly entry: (typeof interpreter.program.statics)[number];
    readonly block: Block;
    readonly address: bigint;
  }[] = [];
  for (const entry of interpreter.program.statics) {
    const block = interpreter.staticBlock(entry.slot);
    if (block === undefined) continue;
    staticCandidates.push({ entry, block, address: block.address });
  }
  staticCandidates.sort(byBigIntAddress);

  for (const { entry, block } of staticCandidates) {
    if (remaining < 2) {
      staticMoreBlocks += 1;
      continue;
    }
    const rootLabel =
      entry.fn !== undefined
        ? `${entry.fn.name}::${entry.name}`
        : entry.linkage === 'internal' && entry.file !== undefined
          ? `${entry.file}::${entry.name}`
          : entry.name;
    const maxDataBoxes = Math.min(blockCap, remaining - 1);
    const collector = buildTypedBoxes(
      memory,
      block,
      entry.type,
      rootLabel,
      maxDataBoxes,
      remaining - 1,
      limits.text,
    );
    remaining -= 1 + collector.boxes.length;
    recordCommittedTargets(collector);
    emittedBlockIds.add(block.id);

    staticBlocks.push({
      id: block.id,
      kind: 'global',
      alive: true,
      address: formatAddress(block.address),
      size: block.size,
      name: cutText(rootLabel, limits.text),
      ...(block.createdAt !== undefined && { location: block.createdAt }),
      boxes: collector.boxes,
    });
  }

  const stringCandidates = [...referencedStrings.values()].sort(byBigIntAddress);
  for (const block of stringCandidates) {
    if (remaining < 2) {
      staticMoreBlocks += 1;
      continue;
    }
    const maxBoxes = Math.min(blockCap, remaining - 1);
    const collector = buildStringBoxes(block, maxBoxes);
    remaining -= 1 + collector.boxes.length;
    emittedBlockIds.add(block.id);

    staticBlocks.push({
      id: block.id,
      kind: 'string',
      alive: true,
      address: formatAddress(block.address),
      size: block.size,
      ...(block.createdAt !== undefined && { location: block.createdAt }),
      boxes: collector.boxes,
    });
  }

  // Phase 5: Dead blocks discovered from pointers inside Heap or Static data.
  flushDeadHeaps();
  flushDeadLocals();

  heapEntries.sort(byBigIntAddress);
  deadLocalEntries.sort(byBigIntAddress);

  return {
    stack: {
      frames,
      deadLocals: deadLocalEntries.map((e) => e.block),
      moreFrames,
      moreBlocks: stackMoreBlocks,
    },
    heap: {
      blocks: heapEntries.map((e) => e.block),
      moreBlocks: heapMoreBlocks,
    },
    staticData: {
      blocks: staticBlocks,
      moreBlocks: staticMoreBlocks,
    },
    ...(diagnosticBlock !== undefined &&
      emittedBlockIds.has(diagnosticBlock.id) && { diagnosticBlockId: diagnosticBlock.id }),
  };
}
