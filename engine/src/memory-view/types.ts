// Plain JSON-serializable snapshot and step result types for the memory view
// (design/memory-view.md#where-it-lives). No `bigint`, `Map`, or engine class instances appear here
// so snapshots cross `postMessage` unchanged.
import type { Diagnostic, Range } from '../diagnostic';
import type { HeapAllocator } from '../memory';

export type { HeapAllocator };

export type MemoryPointerTarget =
  | { readonly kind: 'null' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'function'; readonly name: string }
  | {
      readonly kind: 'block';
      readonly blockId: number;
      readonly offset: number;
      readonly pastEnd?: boolean;
    };

export type MemoryBoxKind = 'value' | 'unwritten' | 'zero' | 'padding' | 'ellipsis';

export interface MemoryBox {
  readonly kind: MemoryBoxKind;
  readonly address?: string;
  readonly offset: number;
  readonly size: number;
  readonly value: string;
  readonly label: string;
  readonly type?: string;
  readonly pointer?: MemoryPointerTarget;
  readonly remaining?: number;
}

export interface MemoryBlock {
  readonly id: number;
  readonly kind: 'local' | 'global' | 'string' | 'heap';
  readonly alive: boolean;
  readonly address: string;
  readonly size: number;
  readonly name?: string;
  readonly allocator?: HeapAllocator;
  readonly ownerFunction?: string;
  readonly location?: Range;
  readonly boxes: readonly MemoryBox[];
}

export interface MemoryFrame {
  readonly function: string;
  readonly location?: Range;
  readonly blocks: readonly MemoryBlock[];
  readonly omittedBlocks?: number;
}

export interface MemorySnapshot {
  readonly stack: {
    readonly frames: readonly MemoryFrame[];
    readonly deadLocals: readonly MemoryBlock[];
    readonly moreFrames: number;
    readonly moreBlocks: number;
  };
  readonly heap: {
    readonly blocks: readonly MemoryBlock[];
    readonly moreBlocks: number;
  };
  readonly staticData: {
    readonly blocks: readonly MemoryBlock[];
    readonly moreBlocks: number;
  };
  readonly diagnosticBlockId?: number;
}

export type MemoryPauseState =
  | { readonly kind: 'running' }
  | { readonly kind: 'exit'; readonly status: number }
  | { readonly kind: 'diagnostic'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'stopped' };

export type MemoryViewStepResult =
  | { readonly state: 'loading' }
  | { readonly state: 'running' }
  | { readonly state: 'waiting_input' }
  | {
      readonly state: 'paused';
      readonly location?: Range;
      readonly memory: MemorySnapshot;
      readonly pauseState: MemoryPauseState;
    }
  | { readonly state: 'ended'; readonly diagnostic: Diagnostic };
