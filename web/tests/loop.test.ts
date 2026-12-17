import { Run } from 'engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STARTER_PROGRAM } from '../src/starter';
import { WorkerLoop } from '../src/worker/loop';
import type { FromWorker } from '../src/worker/protocol';
import { Queue } from './queue';

function setup(slice?: number) {
  const queue = new Queue();
  const messages: FromWorker[] = [];
  const reported: unknown[] = [];
  const loop = new WorkerLoop({
    post: (message) => messages.push(message),
    schedule: queue.schedule,
    report: (error) => reported.push(error),
    ...(slice !== undefined && { slice }),
  });
  const run = (runId: number, text: string) =>
    loop.handle({ type: 'run', runId, files: [{ name: 'main.c', text }] });
  return { queue, messages, reported, loop, run };
}

const program = (body: string) => `#include <stdio.h>\nint main(void) {\n${body}\n}\n`;
const text = (messages: FromWorker[]) =>
  messages.map((m) => (m.type === 'output' ? m.text : '')).join('');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WorkerLoop', () => {
  it('runs a program in slices and ends it with its status', () => {
    const { queue, messages, run } = setup();
    run(1, program('printf("Hello, %s!\\n", "world"); return 3;'));
    expect(messages).toEqual([]);
    queue.run();
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: 'Hello, world!\n' },
      { type: 'ended', runId: 1, reason: 'exit', status: 3 },
    ]);
  });

  it('runs the starter program cleanly through the engine with no leaks', () => {
    const { queue, messages, run } = setup();
    run(1, STARTER_PROGRAM);
    queue.run();
    expect(text(messages)).toBe('first=10 -> second=20 -> third=30\n');
    expect(messages.at(-1)).toEqual({ type: 'ended', runId: 1, reason: 'exit', status: 0 });
  });

  it('forwards interactive stdin prompts and heap leaks through the worker loop', () => {
    const { queue, messages, run, loop } = setup();
    run(
      1,
      `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(void) {
  char name[16];
  printf("Your name: ");
  fgets(name, 16, stdin);
  char *nl = strchr(name, '\\n');
  if (nl != NULL) *nl = '\\0';
  printf("Hi %s!\\nNum: ", name);
  int x = 0;
  scanf("%d", &x);
  int *p = malloc((size_t)x);
  (void)p;
  return 0;
}
`,
    );
    queue.run();
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: 'Your name: ' },
      { type: 'waiting_input', runId: 1, received: 0 },
    ]);
    loop.handle({ type: 'input', runId: 1, text: 'Ada' });
    queue.run();
    expect(messages.slice(2)).toEqual([
      { type: 'output', runId: 1, text: 'Hi Ada!\nNum: ' },
      { type: 'waiting_input', runId: 1, received: 1 },
    ]);
    loop.handle({ type: 'input', runId: 1, text: '12' });
    queue.run();
    expect(text(messages)).toBe('Your name: Hi Ada!\nNum: ');
    expect(messages.at(-1)).toMatchObject({
      type: 'ended',
      runId: 1,
      reason: 'exit',
      status: 0,
      leaks: { totalBlocks: 1, totalBytes: 12 },
    });
  });

  it('sends output once per slice, and yields between slices', () => {
    const { queue, messages, run } = setup(40);
    run(1, program("for (int i = 0; i < 20; i++) putchar('a' + i);"));
    queue.run(1);
    expect(queue.size).toBe(1);
    queue.run();
    const outputs = messages.filter((m) => m.type === 'output');
    expect(outputs.length).toBeGreaterThan(2);
    expect(text(messages)).toBe('abcdefghijklmnopqrst');
    expect(messages.at(-1)).toEqual({ type: 'ended', runId: 1, reason: 'exit', status: 0 });
  });

  it('decodes UTF-8 as a stream: a character split across slices arrives whole', () => {
    const { queue, messages, run } = setup(1);
    run(1, program('puts("ñandú 😀");'));
    queue.run();
    for (const message of messages)
      if (message.type === 'output') {
        expect(message.text).not.toContain('\uFFFD');
      }
    expect(text(messages)).toBe('ñandú 😀\n');
  });

  it('turns invalid bytes, and an incomplete character at the end, into U+FFFD', () => {
    const { queue, messages, run } = setup();
    run(1, program("putchar(255); putchar('x'); putchar(0xE2); putchar(0x82);"));
    queue.run();
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: '\uFFFDx\uFFFD' },
      { type: 'ended', runId: 1, reason: 'exit', status: 0 },
    ]);
  });

  it('ends a run with its diagnostic after the output before it', () => {
    const { queue, messages, run } = setup();
    run(1, program('int zero = 0;\nputs("before");\nreturn 1 / zero;'));
    queue.run();
    expect(messages[0]).toEqual({ type: 'output', runId: 1, text: 'before\n' });
    expect(messages[1]).toMatchObject({
      type: 'ended',
      runId: 1,
      reason: 'diagnostic',
      diagnostic: { code: 'ub.division_by_zero' },
    });
  });

  it('stops an infinite loop between two slices', () => {
    const { queue, messages, run, loop } = setup(1000);
    run(7, program("for (;;) { putchar('.'); }"));
    queue.run(5);
    loop.handle({ type: 'stop', runId: 6 });
    queue.run(5);
    expect(messages.some((m) => m.type === 'ended')).toBe(false);
    loop.handle({ type: 'stop', runId: 7 });
    expect(messages.at(-1)).toEqual({ type: 'ended', runId: 7, reason: 'stopped' });
    const count = messages.length;
    queue.run();
    expect(messages.length).toBe(count);
    expect(text(messages)).toMatch(/^\.+$/);
  });

  it('ends the run with engine.internal when the engine throws, and stays usable', () => {
    const { queue, messages, reported, run } = setup();
    const bug = new Error('a bug');
    const advance = vi.spyOn(Run.prototype, 'advance').mockImplementationOnce(() => {
      throw bug;
    });
    run(1, program('return 0;'));
    queue.run();
    expect(messages).toEqual([
      {
        type: 'ended',
        runId: 1,
        reason: 'diagnostic',
        diagnostic: { code: 'engine.internal', args: {} },
      },
    ]);
    expect(reported).toEqual([bug]);
    advance.mockRestore();
    run(2, program('return 5;'));
    queue.run();
    expect(messages.at(-1)).toEqual({ type: 'ended', runId: 2, reason: 'exit', status: 5 });
  });

  it('stops a run before its first slice, and drops a stop that crossed its ended', () => {
    const { queue, messages, run, loop } = setup();
    run(1, program('return 0;'));
    loop.handle({ type: 'stop', runId: 1 });
    queue.run();
    expect(messages).toEqual([{ type: 'ended', runId: 1, reason: 'stopped' }]);
    run(2, program('return 4;'));
    queue.run();
    loop.handle({ type: 'stop', runId: 2 });
    expect(messages.slice(1)).toEqual([{ type: 'ended', runId: 2, reason: 'exit', status: 4 }]);
  });

  it('flushes an incomplete character as U+FFFD when stopped', () => {
    const { queue, messages, run, loop } = setup(3);
    run(1, program('putchar(0xC3); for (;;) {}'));
    queue.run(20);
    loop.handle({ type: 'stop', runId: 1 });
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: '\uFFFD' },
      { type: 'ended', runId: 1, reason: 'stopped' },
    ]);
  });

  it('keeps the output a failing slice wrote before the engine threw', () => {
    const { queue, messages, run } = setup();
    const advance = Run.prototype.advance;
    vi.spyOn(Run.prototype, 'advance').mockImplementationOnce(function (this: Run, steps) {
      advance.call(this, steps);
      throw new Error('a bug after the output');
    });
    run(1, program('puts("written");'));
    queue.run();
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: 'written\n' },
      {
        type: 'ended',
        runId: 1,
        reason: 'diagnostic',
        diagnostic: { code: 'engine.internal', args: {} },
      },
    ]);
  });

  it('ends with engine.internal when a run cannot be created, and stops the run it replaced', () => {
    const { queue, messages, run, loop } = setup(10);
    run(1, program('for (;;) {}'));
    queue.run(2);
    // Files that are not an array make the engine throw.
    loop.handle({ type: 'run', runId: 2, files: null as never });
    queue.run();
    expect(messages).toEqual([
      {
        type: 'ended',
        runId: 2,
        reason: 'diagnostic',
        diagnostic: { code: 'engine.internal', args: {} },
      },
    ]);
  });

  it('pauses on waiting_input with received count, resumes on input/end_input, and stops immediately', () => {
    const { queue, messages, run, loop } = setup(100);
    run(
      1,
      program(
        'int a = 0, b = 0;\nprintf("num:");\nint r = scanf("%d", &a);\nprintf("%d:%d;", r, a);\nint e = scanf("%d", &b);\nprintf("eof=%d", e == EOF);\nreturn 0;',
      ),
    );
    queue.run();
    expect(messages).toEqual([
      { type: 'output', runId: 1, text: 'num:' },
      { type: 'waiting_input', runId: 1, received: 0 },
    ]);

    // Input for a wrong run id is dropped.
    loop.handle({ type: 'input', runId: 99, text: 'ignored' });
    loop.handle({ type: 'input', runId: 1, text: '42' });
    queue.run();
    expect(messages.slice(2)).toEqual([
      { type: 'output', runId: 1, text: '1:42;' },
      { type: 'waiting_input', runId: 1, received: 1 },
    ]);

    loop.handle({ type: 'end_input', runId: 1 });
    queue.run();
    expect(messages.slice(4)).toEqual([
      { type: 'output', runId: 1, text: 'eof=1' },
      { type: 'ended', runId: 1, reason: 'exit', status: 0 },
    ]);

    // Stop while waiting_input ends immediately without waiting for further input.
    messages.length = 0;
    run(2, program('return getchar();'));
    queue.run();
    expect(messages).toEqual([{ type: 'waiting_input', runId: 2, received: 0 }]);
    loop.handle({ type: 'stop', runId: 2 });
    expect(messages.slice(1)).toEqual([{ type: 'ended', runId: 2, reason: 'stopped' }]);
  });
});
