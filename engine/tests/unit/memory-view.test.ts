import { describe, expect, it } from 'vitest';
import {
  type MemoryBox,
  type MemorySnapshot,
  MemoryViewSession,
  type MemoryViewSessionOptions,
  type MemoryViewStepResult,
} from '../../src';

type PausedResult = Extract<MemoryViewStepResult, { state: 'paused' }>;

function advanceUntilStop(
  session: MemoryViewSession,
  slice = 10_000,
  maxSlices = 500,
): MemoryViewStepResult {
  let result = session.advance(slice);
  for (
    let i = 0;
    i < maxSlices && (result.state === 'loading' || result.state === 'running');
    i++
  ) {
    result = session.advance(slice);
  }
  return result;
}

function startPaused(
  source: string,
  options?: Omit<MemoryViewSessionOptions, 'files'>,
): { session: MemoryViewSession; paused: PausedResult } {
  const session = new MemoryViewSession({
    files: [{ name: 'main.c', text: source }],
    ...options,
  });
  const result = advanceUntilStop(session);
  expect(result.state).toBe('paused');
  return { session, paused: result as PausedResult };
}

function stepToPause(session: MemoryViewSession): PausedResult {
  expect(session.stepForward()).toBe(true);
  const result = advanceUntilStop(session);
  expect(result.state).toBe('paused');
  return result as PausedResult;
}

function findStackBox(snapshot: MemorySnapshot, label: string): MemoryBox | undefined {
  for (const frame of snapshot.stack.frames) {
    for (const block of frame.blocks) {
      for (const box of block.boxes) {
        if (box.label === label) return box;
      }
    }
  }
  return undefined;
}

function drainOutput(session: MemoryViewSession): string {
  return new TextDecoder().decode(session.takeOutput());
}

describe('MemoryViewSession', () => {
  describe('roadmap 0.8 exit tests', () => {
    it('(a) a pointer into the heap points at its block', () => {
      const source = `#include <stdlib.h>
int main(void) {
  int *p = malloc(sizeof(int));
  *p = 42;
  free(p);
  return 0;
}
`;
      const { session } = startPaused(source);
      let paused = stepToPause(session);
      while (paused.pauseState.kind === 'running' && paused.location?.start.line !== 5) {
        paused = stepToPause(session);
      }

      expect(paused.location?.start.line).toBe(5);
      expect(paused.memory.heap.blocks).toHaveLength(1);
      const heapBlock = paused.memory.heap.blocks[0];
      expect(heapBlock).toBeDefined();
      expect(heapBlock?.alive).toBe(true);
      expect(heapBlock?.allocator).toBe('malloc');
      expect(heapBlock?.size).toBe(4);
      expect(heapBlock?.boxes).toContainEqual(expect.objectContaining({ offset: 0, value: '42' }));

      const pBox = findStackBox(paused.memory, 'p');
      expect(pBox?.value).toBe(heapBlock?.address);
      expect(pBox?.pointer).toEqual({ kind: 'block', blockId: heapBlock?.id, offset: 0 });
    });

    it('(b) a freed block shows as freed', () => {
      const source = `#include <stdlib.h>
int main(void) {
  int *p = malloc(sizeof(int));
  *p = 7;
  free(p);
  p = NULL;
  return 0;
}
`;
      const { session } = startPaused(source);
      let paused = stepToPause(session);
      while (paused.pauseState.kind === 'running' && paused.location?.start.line !== 5) {
        paused = stepToPause(session);
      }

      expect(paused.location?.start.line).toBe(5);
      const liveBlock = paused.memory.heap.blocks[0];
      expect(liveBlock?.alive).toBe(true);
      const heapBlockId = liveBlock?.id;

      paused = stepToPause(session);
      expect(paused.location?.start.line).toBe(6);
      expect(paused.memory.heap.blocks).toHaveLength(1);
      const freedBlock = paused.memory.heap.blocks[0];
      expect(freedBlock?.id).toBe(heapBlockId);
      expect(freedBlock?.alive).toBe(false);
      expect(freedBlock?.allocator).toBe('malloc');
      expect(freedBlock?.size).toBe(4);
      expect(freedBlock?.boxes).toEqual([]);
      expect(findStackBox(paused.memory, 'p')?.pointer).toEqual({
        kind: 'block',
        blockId: heapBlockId,
        offset: 0,
      });

      paused = stepToPause(session);
      expect(paused.location?.start.line).toBe(7);
      expect(paused.memory.heap.blocks).toEqual([]);
      expect(findStackBox(paused.memory, 'p')?.pointer).toEqual({ kind: 'null' });
    });

    it('(c) stepping back returns to the previous line with the same memory and output', () => {
      const source = `#include <stdio.h>
int main(void) {
  int x = 1;
  printf("a=%d\\n", x);
  x = 2;
  printf("b=%d\\n", x);
  return 0;
}
`;
      const { session } = startPaused(source, { io: true });
      let accOutput = drainOutput(session);
      let paused = stepToPause(session);
      accOutput += drainOutput(session);
      while (paused.pauseState.kind === 'running' && paused.location?.start.line !== 6) {
        paused = stepToPause(session);
        accOutput += drainOutput(session);
      }

      expect(paused.location?.start.line).toBe(6);
      const targetPause = session.pauseIndex;
      const savedLine = paused.location?.start.line;
      const savedMemory = paused.memory;
      const savedOutput = accOutput;
      expect(savedOutput).toBe('a=1\n');
      expect(findStackBox(savedMemory, 'x')?.value).toBe('2');

      paused = stepToPause(session);
      accOutput += drainOutput(session);
      expect(paused.location?.start.line).toBe(7);
      expect(accOutput).toBe('a=1\nb=2\n');

      const replay = new MemoryViewSession({
        files: [{ name: 'main.c', text: source }],
        io: true,
        targetPause,
      });
      const replayResult = advanceUntilStop(replay);
      expect(replayResult.state).toBe('paused');
      const replayed = replayResult as PausedResult;
      const replayedOutput = drainOutput(replay);

      expect(replayed.location?.start.line).toBe(savedLine);
      expect(replayed.memory).toEqual(savedMemory);
      expect(replayedOutput).toBe('a=1\n');
      expect(replayedOutput.length).toBe(savedOutput.length);
    });

    it('(d) a program that reads input steps with I/O on, and reads EOF with it off', () => {
      const source = `#include <stdio.h>
int main(void) {
  int n = -1;
  int got = scanf("%d", &n);
  printf("got=%d n=%d\\n", got, n);
  return 0;
}
`;
      // I/O off: scanf returns EOF immediately without waiting for input.
      const off = startPaused(source, { io: false });
      let offPaused = off.paused;
      let sawLine5 = false;
      while (offPaused.pauseState.kind === 'running') {
        offPaused = stepToPause(off.session);
        if (offPaused.location?.start.line === 5) {
          sawLine5 = true;
          expect(findStackBox(offPaused.memory, 'got')?.value).toBe('-1');
          expect(findStackBox(offPaused.memory, 'n')?.value).toBe('-1');
        }
      }
      expect(sawLine5).toBe(true);
      expect(offPaused.pauseState).toEqual({ kind: 'exit', status: 0 });

      // I/O on: pauses waiting for input, then continues once a line is provided.
      const on = startPaused(source, { io: true });
      let onPaused = on.paused;
      while (onPaused.pauseState.kind === 'running' && onPaused.location?.start.line !== 4) {
        onPaused = stepToPause(on.session);
      }
      expect(onPaused.location?.start.line).toBe(4);
      expect(on.session.stepForward()).toBe(true);
      const waiting = advanceUntilStop(on.session);
      expect(waiting).toEqual({ state: 'waiting_input' });

      on.session.sendInput('42\n');
      const resumed = advanceUntilStop(on.session);
      expect(resumed.state).toBe('paused');
      onPaused = resumed as PausedResult;
      expect(onPaused.location?.start.line).toBe(5);
      expect(findStackBox(onPaused.memory, 'got')?.value).toBe('1');
      expect(findStackBox(onPaused.memory, 'n')?.value).toBe('42');

      onPaused = stepToPause(on.session);
      expect(onPaused.location?.start.line).toBe(6);
      expect(drainOutput(on.session)).toBe('got=1 n=42\n');
    });
  });

  describe('multi-file memory view (0.9)', () => {
    const files = [
      {
        name: 'other.h',
        text: [
          '#ifndef OTHER_H',
          '#define OTHER_H',
          'extern int ext_counter;',
          'int *make_heap_val(int v);',
          'const char *other_msg(void);',
          'void touch_other(void);',
          '#endif',
        ].join('\n'),
      },
      {
        name: 'other.c',
        text: [
          '#include "other.h"',
          '#include <stdlib.h>',
          'int ext_counter = 10;',
          'static int secret = 55;',
          'static int secret_arr[2] = { 1, 2 };',
          'int *make_heap_val(int v) {',
          '  int *p = malloc(sizeof(int));',
          '  *p = v + secret + secret_arr[1];',
          '  return p;',
          '}',
          'const char *other_msg(void) {',
          '  return "hi";',
          '}',
          'void touch_other(void) {',
          '  static int calls = 0;',
          '  calls++;',
          '  ext_counter += calls;',
          '}',
        ].join('\n'),
      },
      {
        name: 'main.c',
        text: [
          '#include "other.h"',
          '#include <stdlib.h>',
          'static int secret = 7;',
          'static int *dead_ptr(void) {',
          '  int gone = 9;',
          '  return &gone;',
          '}',
          'int main(void) {',
          '  int *d = dead_ptr();',
          '  int *h = make_heap_val(3);',
          '  const char *s = other_msg();',
          '  touch_other();',
          '  (void)d;',
          '  (void)s;',
          '  free(h);',
          '  return secret;',
          '}',
        ].join('\n'),
      },
    ];

    it('labels file-scope statics as file.c::name, external globals as name, and function statics as f::count', () => {
      const session = new MemoryViewSession({ files });
      const initial = advanceUntilStop(session);
      expect(initial.state).toBe('paused');
      let paused = initial as PausedResult;

      while (paused.pauseState.kind === 'running' && paused.location?.start.line !== 15) {
        paused = stepToPause(session);
      }

      expect(paused.location?.file).toBe('main.c');
      expect(paused.location?.start.line).toBe(15);

      const staticNames = paused.memory.staticData.blocks
        .filter((b) => b.kind === 'global')
        .map((b) => b.name);
      expect(staticNames).toContain('ext_counter');
      expect(staticNames).toContain('other.c::secret');
      expect(staticNames).toContain('other.c::secret_arr');
      expect(staticNames).toContain('main.c::secret');
      expect(staticNames).toContain('touch_other::calls');

      const arrBlock = paused.memory.staticData.blocks.find(
        (b) => b.name === 'other.c::secret_arr',
      );
      expect(arrBlock?.boxes.map((box) => box.label)).toEqual([
        'other.c::secret_arr[0]',
        'other.c::secret_arr[1]',
      ]);
      expect(arrBlock?.location?.file).toBe('other.c');

      const heapBlock = paused.memory.heap.blocks[0];
      expect(heapBlock?.location?.file).toBe('other.c');
      expect(heapBlock?.location?.start.line).toBe(7);

      const stringBlock = paused.memory.staticData.blocks.find((b) => b.kind === 'string');
      expect(stringBlock?.location?.file).toBe('other.c');
      expect(stringBlock?.location?.start.line).toBe(12);

      const deadLocal = paused.memory.stack.deadLocals.find((b) => b.name === 'gone');
      expect(deadLocal?.location?.file).toBe('main.c');
      expect(deadLocal?.location?.start.line).toBe(5);
    });

    it('preserves frame file locations and replays identically across multi-file steps', () => {
      const session = new MemoryViewSession({ files });
      let paused = advanceUntilStop(session) as PausedResult;

      while (
        paused.pauseState.kind === 'running' &&
        !(paused.location?.file === 'other.c' && paused.location?.start.line === 8)
      ) {
        paused = stepToPause(session);
      }

      expect(paused.location?.file).toBe('other.c');
      expect(paused.location?.start.line).toBe(8);
      expect(paused.memory.stack.frames.map((f) => [f.function, f.location?.file])).toEqual([
        ['make_heap_val', 'other.c'],
        ['main', 'main.c'],
      ]);

      const targetPause = session.pauseIndex;
      const savedLocation = paused.location;
      const savedMemory = paused.memory;

      const replay = new MemoryViewSession({ files, targetPause });
      const replayed = advanceUntilStop(replay) as PausedResult;
      expect(replayed.state).toBe('paused');
      expect(replayed.location).toEqual(savedLocation);
      expect(replayed.memory).toEqual(savedMemory);
    });

    it('snapshots external, file-scope static, library, null, and corrupted function pointers', () => {
      const fpFiles = [
        {
          name: 'helper.c',
          text: [
            'int add(int a, int b) { return a + b; }',
            'static int secret(int a, int b) { return a * b; }',
            'int (*get_secret(void))(int, int) { return secret; }',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            '#include <stdlib.h>',
            '#include <string.h>',
            'typedef int (*BinOp)(int, int);',
            'extern int add(int, int);',
            'extern BinOp get_secret(void);',
            'static BinOp g_fn = add;',
            'int main(void) {',
            '  BinOp fp = add;',
            '  BinOp sec = get_secret();',
            '  size_t (*lib)(const char *) = strlen;',
            '  BinOp nul = NULL;',
            '  BinOp bad = add;',
            '  ((unsigned char *)&bad)[0] = 0;',
            '  BinOp *hp = malloc(sizeof(BinOp));',
            '  *hp = add;',
            '  free(hp);',
            '  return fp(1, 2) + sec(2, 3) + (int)lib("a") + (nul == NULL) + (bad != NULL) + (g_fn != NULL);',
            '}',
          ].join('\n'),
        },
      ];
      const session = new MemoryViewSession({ files: fpFiles });
      let paused = advanceUntilStop(session) as PausedResult;
      while (paused.pauseState.kind === 'running' && paused.location?.start.line !== 16) {
        paused = stepToPause(session);
      }

      expect(paused.location?.start.line).toBe(16);

      const globalFn = paused.memory.staticData.blocks
        .find((b) => b.name === 'main.c::g_fn')
        ?.boxes.find((b) => b.label === 'main.c::g_fn');
      expect(globalFn).toMatchObject({
        value: 'add',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'add' },
      });

      const fpBox = findStackBox(paused.memory, 'fp');
      expect(fpBox).toMatchObject({
        value: 'add',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'add' },
      });

      const secBox = findStackBox(paused.memory, 'sec');
      expect(secBox).toMatchObject({
        value: 'helper.c::secret',
        type: 'BinOp',
        pointer: { kind: 'function', name: 'helper.c::secret' },
      });

      const libBox = findStackBox(paused.memory, 'lib');
      expect(libBox).toMatchObject({
        value: 'strlen',
        type: 'size_t (*)(const char *)',
        pointer: { kind: 'function', name: 'strlen' },
      });

      const nulBox = findStackBox(paused.memory, 'nul');
      expect(nulBox).toMatchObject({
        value: 'NULL',
        type: 'BinOp',
        pointer: { kind: 'null' },
      });

      const badBox = findStackBox(paused.memory, 'bad');
      expect(badBox?.pointer).toEqual({ kind: 'invalid' });
      expect(badBox?.value).toMatch(/^0x2000[0-9a-f]{2}$/);

      const heapFnBox = paused.memory.heap.blocks[0]?.boxes.find((b) => b.offset === 0);
      expect(heapFnBox).toMatchObject({
        value: 'add',
        pointer: { kind: 'function', name: 'add' },
      });

      const targetPause = session.pauseIndex;
      const savedMemory = paused.memory;
      const replay = new MemoryViewSession({ files: fpFiles, targetPause });
      const replayed = advanceUntilStop(replay) as PausedResult;
      expect(replayed.state).toBe('paused');
      expect(replayed.memory).toEqual(savedMemory);
    });
  });
});
