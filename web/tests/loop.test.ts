import { Run } from 'engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STARTER_FILES } from '../src/starter';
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
    const { queue, messages, loop } = setup();
    loop.handle({ type: 'run', runId: 1, files: STARTER_FILES.map((file) => ({ ...file })) });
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

describe('WorkerLoop debug sessions', () => {
  const debug = (loop: WorkerLoop, runId: number, text: string) =>
    loop.handle({ type: 'debug', runId, files: [{ name: 'main.c', text }] });

  it('runs a full debug session and flushes stdout before program_exited', () => {
    const { queue, messages, loop } = setup();
    debug(
      loop,
      1,
      `#include <stdio.h>
int main(void) {
  int x = 10;
  printf("out=%d", x);
  return 0;
}
`,
    );
    queue.run();
    expect(messages).toEqual([{ type: 'prompt', runId: 1 }]);

    messages.length = 0;
    loop.handle({ type: 'command', runId: 1, text: 'break main' });
    expect(messages[0]).toMatchObject({
      type: 'answers',
      runId: 1,
      items: [{ kind: 'breakpoint_set', id: 1 }],
    });
    expect(messages[1]).toEqual({ type: 'prompt', runId: 1 });

    messages.length = 0;
    loop.handle({ type: 'command', runId: 1, text: 'run' });
    queue.run();
    expect(messages[0]).toMatchObject({
      type: 'answers',
      runId: 1,
      items: [{ kind: 'program_starting' }],
    });
    expect(messages[1]).toMatchObject({
      type: 'answers',
      runId: 1,
      items: [{ kind: 'breakpoint_hit', id: 1 }],
    });
    expect(messages[2]).toMatchObject({
      type: 'prompt',
      runId: 1,
      location: { file: 'main.c', start: { line: 3 } },
    });

    messages.length = 0;
    loop.handle({ type: 'command', runId: 1, text: 'continue' });
    queue.run();
    const outputIdx = messages.findIndex((m) => m.type === 'output' && m.text === 'out=10');
    const exitedIdx = messages.findIndex(
      (m) => m.type === 'answers' && m.items.some((item) => item.kind === 'program_exited'),
    );
    expect(outputIdx).toBeGreaterThanOrEqual(0);
    expect(exitedIdx).toBeGreaterThan(outputIdx);
    expect(messages.at(-1)).toEqual({ type: 'prompt', runId: 1 });
  });

  it('supports start, next, print, and quit (ended with reason stopped)', () => {
    const { queue, messages, loop } = setup();
    debug(
      loop,
      2,
      `#include <stdio.h>
int main(void) {
  int a = 41;
  a = a + 1;
  return 0;
}
`,
    );
    queue.run();
    expect(messages).toEqual([{ type: 'prompt', runId: 2 }]);

    messages.length = 0;
    loop.handle({ type: 'command', runId: 2, text: 'start' });
    queue.run();
    expect(messages.at(-1)).toMatchObject({
      type: 'prompt',
      runId: 2,
      location: { start: { line: 3 } },
    });

    messages.length = 0;
    loop.handle({ type: 'command', runId: 2, text: 'next' });
    queue.run();
    expect(messages.at(-1)).toMatchObject({
      type: 'prompt',
      runId: 2,
      location: { start: { line: 4 } },
    });

    messages.length = 0;
    loop.handle({ type: 'command', runId: 2, text: 'print a' });
    expect(messages[0]).toMatchObject({
      type: 'answers',
      runId: 2,
      items: [{ kind: 'value', historyIndex: 1, value: { kind: 'int', text: '41' } }],
    });
    expect(messages[1]).toMatchObject({
      type: 'prompt',
      runId: 2,
      location: { start: { line: 4 } },
    });

    messages.length = 0;
    loop.handle({ type: 'command', runId: 2, text: 'quit' });
    expect(messages).toEqual([{ type: 'ended', runId: 2, reason: 'stopped' }]);
  });

  it('ignores command while running and ignores input/end_input while at prompt', () => {
    const { queue, messages, loop } = setup(20);
    debug(loop, 3, program('for (int i = 0; i < 50; i++) {} return getchar();'));
    queue.run();
    expect(messages).toEqual([{ type: 'prompt', runId: 3 }]);

    // While at prompt, input and end_input are ignored (do not increment received or affect run).
    messages.length = 0;
    loop.handle({ type: 'input', runId: 3, text: 'ignored-at-prompt' });
    loop.handle({ type: 'end_input', runId: 3 });
    expect(messages).toEqual([]);

    loop.handle({ type: 'command', runId: 3, text: 'run' });
    // Before first slice finishes, mode is 'running' so command is ignored.
    messages.length = 0;
    loop.handle({ type: 'command', runId: 3, text: 'print 1' });
    expect(messages).toEqual([]);

    queue.run();
    // Because input/end_input at prompt were ignored, received is still 0.
    expect(messages.at(-1)).toEqual({ type: 'waiting_input', runId: 3, received: 0 });
  });

  it('pauses an infinite loop on stop and replies with prompt without ending the session', () => {
    const { queue, messages, loop } = setup(200);
    debug(loop, 4, program('int i = 0;\nfor (;;) { i++; }\nreturn i;'));
    queue.run();
    expect(messages).toEqual([{ type: 'prompt', runId: 4 }]);

    messages.length = 0;
    loop.handle({ type: 'command', runId: 4, text: 'run' });
    queue.run(5);
    expect(messages.some((m) => m.type === 'ended')).toBe(false);

    loop.handle({ type: 'stop', runId: 4 });
    expect(messages.some((m) => m.type === 'ended')).toBe(false);
    expect(messages.at(-1)).toMatchObject({ type: 'prompt', runId: 4 });
    expect(
      messages.some(
        (m) =>
          m.type === 'answers' &&
          m.items.some((item) => item.kind === 'stopped' && item.reason === 'pause'),
      ),
    ).toBe(true);

    // No more slices run after pause until the user resumes.
    const count = messages.length;
    queue.run();
    expect(messages.length).toBe(count);
  });

  it('pauses on stop while waiting_input and replies with prompt', () => {
    const { queue, messages, loop } = setup(100);
    debug(loop, 5, program('int x = getchar();\nreturn x;'));
    queue.run();
    loop.handle({ type: 'command', runId: 5, text: 'run' });
    queue.run();
    expect(messages.at(-1)).toEqual({ type: 'waiting_input', runId: 5, received: 0 });

    messages.length = 0;
    loop.handle({ type: 'stop', runId: 5 });
    expect(messages.some((m) => m.type === 'ended')).toBe(false);
    expect(messages.at(-1)).toMatchObject({ type: 'prompt', runId: 5 });
  });

  it('keeps received monotonic across re-runs with interactive stdin in one session', () => {
    const { queue, messages, loop } = setup(100);
    debug(loop, 6, program('int n = 0;\nif (scanf("%d", &n) == 1) printf("n=%d;", n);\nreturn 0;'));
    queue.run();

    // First run
    messages.length = 0;
    loop.handle({ type: 'command', runId: 6, text: 'run' });
    queue.run();
    expect(messages.at(-1)).toEqual({ type: 'waiting_input', runId: 6, received: 0 });
    loop.handle({ type: 'input', runId: 6, text: '11' });
    queue.run();
    expect(text(messages)).toBe('n=11;');
    expect(messages.at(-1)).toEqual({ type: 'prompt', runId: 6 });

    // Second run inside the same session: received continues at 1
    messages.length = 0;
    loop.handle({ type: 'command', runId: 6, text: 'run' });
    queue.run();
    expect(messages.at(-1)).toEqual({ type: 'waiting_input', runId: 6, received: 1 });
    loop.handle({ type: 'input', runId: 6, text: '22' });
    queue.run();
    expect(text(messages)).toBe('n=22;');
    expect(messages.at(-1)).toEqual({ type: 'prompt', runId: 6 });
  });

  it('flushes incomplete UTF-8 before program_exited and resets decoder on re-run', () => {
    const { queue, messages, loop } = setup(1);
    debug(
      loop,
      7,
      `#include <stdio.h>
int main(void) {
  int mode = 0;
  scanf("%d", &mode);
  if (mode == 1) {
    putchar(0xC3);
  } else {
    puts("ñandú");
  }
  return 0;
}
`,
    );
    queue.run();

    // First run emits an incomplete UTF-8 lead byte and exits -> flushed as U+FFFD before program_exited.
    messages.length = 0;
    loop.handle({ type: 'command', runId: 7, text: 'run' });
    queue.run();
    loop.handle({ type: 'input', runId: 7, text: '1' });
    queue.run();
    const flushIdx = messages.findIndex((m) => m.type === 'output' && m.text === '\uFFFD');
    const exitedIdx = messages.findIndex(
      (m) => m.type === 'answers' && m.items.some((item) => item.kind === 'program_exited'),
    );
    expect(flushIdx).toBeGreaterThanOrEqual(0);
    expect(exitedIdx).toBeGreaterThan(flushIdx);

    // Second run streams valid multi-byte UTF-8 with slice=1 -> no U+FFFD leftover.
    messages.length = 0;
    loop.handle({ type: 'command', runId: 7, text: 'run' });
    queue.run();
    loop.handle({ type: 'input', runId: 7, text: '2' });
    queue.run();
    for (const m of messages) {
      if (m.type === 'output') expect(m.text).not.toContain('\uFFFD');
    }
    expect(text(messages)).toBe('ñandú\n');
  });

  it('resets streaming UTF-8 decoder when re-running after pausing mid-character', () => {
    const { queue, messages, loop } = setup(5);
    debug(
      loop,
      8,
      `#include <stdio.h>
int main(void) {
  putchar(0xC3);
  for (;;) {}
}
`,
    );
    queue.run();
    loop.handle({ type: 'command', runId: 8, text: 'run' });
    queue.run(20);
    // Pause while 0xC3 is buffered in the decoder.
    loop.handle({ type: 'stop', runId: 8 });
    expect(messages.at(-1)).toMatchObject({ type: 'prompt', runId: 8 });

    // Re-run: decoder is replaced so no stale 0xC3 leaks as U+FFFD before the fresh run's output.
    messages.length = 0;
    loop.handle({ type: 'command', runId: 8, text: 'run' });
    queue.run(20);
    expect(messages.some((m) => m.type === 'output' && m.text.includes('\uFFFD'))).toBe(false);
  });

  it('ends session with ended (reason diagnostic) on compile-time diagnostic', () => {
    const { queue, messages, loop } = setup();
    debug(loop, 9, 'int main(void) { return missing_var; }\n');
    queue.run();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'ended',
      runId: 9,
      reason: 'diagnostic',
      diagnostic: { code: 'name.undeclared' },
    });
  });

  it('pauses with diagnostic answer and prompt on runtime diagnostic without ending session', () => {
    const { queue, messages, loop } = setup();
    debug(loop, 10, program('int zero = 0;\nreturn 1 / zero;'));
    queue.run();
    messages.length = 0;
    loop.handle({ type: 'command', runId: 10, text: 'run' });
    queue.run();
    expect(messages.some((m) => m.type === 'ended')).toBe(false);
    expect(
      messages.some(
        (m) =>
          m.type === 'answers' &&
          m.items.some(
            (item) => item.kind === 'diagnostic' && item.diagnostic.code === 'ub.division_by_zero',
          ),
      ),
    ).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: 'prompt', runId: 10 });
  });

  it('ends cleanly with reason stopped when stopped while loading', () => {
    const { queue, messages, loop } = setup();
    debug(loop, 11, program('return 0;'));
    // Still in 'loading' mode because queue hasn't run yet.
    loop.handle({ type: 'stop', runId: 11 });
    expect(messages).toEqual([{ type: 'ended', runId: 11, reason: 'stopped' }]);
    const count = messages.length;
    queue.run();
    expect(messages.length).toBe(count);
  });

  it('runs, debugs, and steps memory view across multiple files', () => {
    const files = [
      { name: 'math.h', text: 'int add(int a, int b);\n' },
      { name: 'math.c', text: '#include "math.h"\nint add(int a, int b) {\nreturn a + b;\n}\n' },
      {
        name: 'main.c',
        text: '#include <stdio.h>\n#include "math.h"\nint main(void) {\nprintf("%d\\n", add(20, 22));\nreturn 0;\n}\n',
      },
    ];

    // Plain run.
    const runCtx = setup();
    runCtx.loop.handle({ type: 'run', runId: 20, files });
    runCtx.queue.run();
    expect(runCtx.messages).toEqual([
      { type: 'output', runId: 20, text: '42\n' },
      { type: 'ended', runId: 20, reason: 'exit', status: 0 },
    ]);

    // Debug session: breakpoint in math.c and continue.
    const dbgCtx = setup();
    dbgCtx.loop.handle({ type: 'debug', runId: 21, files });
    dbgCtx.queue.run();
    dbgCtx.messages.length = 0;
    dbgCtx.loop.handle({ type: 'command', runId: 21, text: 'break math.c:3' });
    dbgCtx.loop.handle({ type: 'command', runId: 21, text: 'run' });
    dbgCtx.queue.run();
    const bpPrompt = dbgCtx.messages.filter((m) => m.type === 'prompt').at(-1);
    expect(bpPrompt).toMatchObject({ type: 'prompt', runId: 21, location: { file: 'math.c' } });
    dbgCtx.messages.length = 0;
    dbgCtx.loop.handle({ type: 'command', runId: 21, text: 'continue' });
    dbgCtx.queue.run();
    expect(text(dbgCtx.messages)).toBe('42\n');

    // Memory view session: step forward from main.c into math.c, then back to main.c.
    const viewCtx = setup();
    viewCtx.loop.handle({
      type: 'view',
      runId: 22,
      files,
      io: false,
      input: [],
      endInput: false,
      toDiagnostic: false,
    });
    viewCtx.queue.run();
    const firstPause = viewCtx.messages.filter((m) => m.type === 'paused').at(-1);
    expect(firstPause).toMatchObject({
      type: 'paused',
      runId: 22,
      location: { file: 'main.c' },
      canStepBack: false,
    });

    viewCtx.messages.length = 0;
    viewCtx.loop.handle({ type: 'step', runId: 22, direction: 'forward' });
    viewCtx.queue.run();
    const secondPause = viewCtx.messages.filter((m) => m.type === 'paused').at(-1);
    expect(secondPause).toMatchObject({
      type: 'paused',
      runId: 22,
      location: { file: 'math.c' },
      canStepBack: true,
    });

    viewCtx.messages.length = 0;
    viewCtx.loop.handle({ type: 'step', runId: 22, direction: 'back' });
    viewCtx.queue.run();
    const backPause = viewCtx.messages.filter((m) => m.type === 'paused').at(-1);
    expect(backPause).toMatchObject({
      type: 'paused',
      runId: 22,
      location: { file: 'main.c' },
      canStepBack: false,
    });
  });
});
