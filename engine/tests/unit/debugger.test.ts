import { describe, expect, it } from 'vitest';
import {
  type DebugAnswer,
  type DebugCommandResult,
  type DebugErrorCode,
  DebugSession,
  type DebugSessionState,
  LIMITS,
  type Limits,
  Run,
  type SourceInput,
} from '../../src';

function createLoadedSession(
  source: string | readonly SourceInput[],
  limits: Readonly<Limits> = LIMITS,
): DebugSession {
  const files: readonly SourceInput[] =
    typeof source === 'string' ? [{ name: 'main.c', text: source }] : source;
  const session = new DebugSession({ files, limits });
  let state: DebugSessionState = session.advance(10_000);
  while (state.state === 'loading') {
    state = session.advance(10_000);
  }
  expect(state.state).toBe('paused');
  return session;
}

function advanceUntilStop(
  session: DebugSession,
  slice = 10_000,
  maxSlices = 500,
): DebugSessionState {
  let state = session.advance(slice);
  for (let i = 0; i < maxSlices && state.state === 'running'; i++) {
    state = session.advance(slice);
  }
  return state;
}

function cmdPaused(session: DebugSession, line: string): readonly DebugAnswer[] {
  const result = session.command(line);
  expect(result.kind).toBe('paused');
  return (result as Extract<DebugCommandResult, { kind: 'paused' }>).answers;
}

function cmdRunToPause(
  session: DebugSession,
  line: string,
  slice = 10_000,
  maxSlices = 500,
): Extract<DebugSessionState, { state: 'paused' }> {
  const result = session.command(line);
  expect(result.kind).toBe('running');
  const state = advanceUntilStop(session, slice, maxSlices);
  expect(state.state).toBe('paused');
  return state as Extract<DebugSessionState, { state: 'paused' }>;
}

function findAnswer<K extends DebugAnswer['kind']>(
  answers: readonly DebugAnswer[],
  kind: K,
): Extract<DebugAnswer, { kind: K }> {
  const found = answers.find((a) => a.kind === kind);
  expect(found, `expected answer kind "${kind}" in ${JSON.stringify(answers)}`).toBeDefined();
  return found as Extract<DebugAnswer, { kind: K }>;
}

function expectErrorCode(answers: readonly DebugAnswer[], code: DebugErrorCode): void {
  const err = findAnswer(answers, 'error');
  expect(err.error.code).toBe(code);
}

function readOutputText(session: DebugSession): string {
  return new TextDecoder().decode(session.takeOutput());
}

describe('DebugSession', () => {
  describe('roadmap 0.7 exit tests', () => {
    it('(a) break on a line, run, next through it, and print a variable as it changes', () => {
      const code = [
        'int main(void) {', // 1
        '  int x = 1;', // 2
        '  x = x + 4;', // 3
        '  x = x * 3;', // 4
        '  return x;', // 5
        '}', // 6
      ].join('\n');
      const session = createLoadedSession(code);

      const bpAnswers = cmdPaused(session, 'break 3');
      const bp = findAnswer(bpAnswers, 'breakpoint_set');
      expect(bp.kindTag).toBe('breakpoint');
      expect(bp.range?.start.line).toBe(3);

      const stop1 = cmdRunToPause(session, 'run');
      expect(stop1.location?.start.line).toBe(3);
      expect(findAnswer(stop1.answers, 'breakpoint_hit').id).toBe(bp.id);

      const p1 = findAnswer(cmdPaused(session, 'print x'), 'value');
      expect(p1.historyIndex).toBe(1);
      expect(p1.value).toEqual({ kind: 'int', text: '1' });

      const stop2 = cmdRunToPause(session, 'next');
      expect(stop2.location?.start.line).toBe(4);
      expect(findAnswer(stop2.answers, 'stopped').reason).toBe('next');

      const p2 = findAnswer(cmdPaused(session, 'print x'), 'value');
      expect(p2.historyIndex).toBe(2);
      expect(p2.value).toEqual({ kind: 'int', text: '5' });

      const stop3 = cmdRunToPause(session, 'next');
      expect(stop3.location?.start.line).toBe(5);
      const p3 = findAnswer(cmdPaused(session, 'print x'), 'value');
      expect(p3.historyIndex).toBe(3);
      expect(p3.value).toEqual({ kind: 'int', text: '15' });

      const end = cmdRunToPause(session, 'continue');
      expect(findAnswer(end.answers, 'program_exited')).toEqual({
        kind: 'program_exited',
        status: 15,
      });
    });

    it('(b) breakpoint in a recursive function stops on each call with innermost-first backtrace and frame inspection', () => {
      const code = [
        'int fact(int n) {', // 1
        '  if (n <= 1) return 1;', // 2
        '  return n * fact(n - 1);', // 3
        '}', // 4
        'int main(void) {', // 5
        '  return fact(4);', // 6
        '}', // 7
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 2');

      const seenN: string[] = [];
      for (let expectedDepth = 2; expectedDepth <= 5; expectedDepth++) {
        const stop = cmdRunToPause(session, expectedDepth === 2 ? 'run' : 'continue');
        expect(stop.location?.start.line).toBe(2);
        const bt = findAnswer(cmdPaused(session, 'backtrace'), 'backtrace');
        expect(bt.total).toBe(expectedDepth);
        expect(bt.frames.map((f) => f.function)).toEqual([
          ...Array.from({ length: expectedDepth - 1 }, () => 'fact'),
          'main',
        ]);
        expect(bt.frames.map((f) => f.index)).toEqual(
          Array.from({ length: expectedDepth }, (_, i) => i),
        );
        const val = findAnswer(cmdPaused(session, 'print n'), 'value');
        expect(val.value.kind).toBe('int');
        if (val.value.kind === 'int') seenN.push(val.value.text);
      }
      expect(seenN).toEqual(['4', '3', '2', '1']);

      // Inspect caller frames using frame, up, down.
      const f0 = findAnswer(cmdPaused(session, 'info args'), 'args');
      expect(f0.entries).toEqual([{ name: 'n', value: { kind: 'int', text: '1' } }]);

      const upRes = findAnswer(cmdPaused(session, 'up'), 'frame');
      expect(upRes.frame.index).toBe(1);
      expect(upRes.frame.function).toBe('fact');
      expect(findAnswer(cmdPaused(session, 'print n'), 'value').value).toEqual({
        kind: 'int',
        text: '2',
      });

      const frame2 = findAnswer(cmdPaused(session, 'frame 2'), 'frame');
      expect(frame2.frame.index).toBe(2);
      expect(frame2.frame.function).toBe('fact');
      expect(findAnswer(cmdPaused(session, 'print n'), 'value').value).toEqual({
        kind: 'int',
        text: '3',
      });

      const downRes = findAnswer(cmdPaused(session, 'down'), 'frame');
      expect(downRes.frame.index).toBe(1);
      expect(findAnswer(cmdPaused(session, 'print n'), 'value').value).toEqual({
        kind: 'int',
        text: '2',
      });

      const mainFrame = findAnswer(cmdPaused(session, 'frame 4'), 'frame');
      expect(mainFrame.frame.index).toBe(4);
      expect(mainFrame.frame.function).toBe('main');

      expectErrorCode(cmdPaused(session, 'up'), 'no_frame');
      expectErrorCode(cmdPaused(session, 'frame 99'), 'no_frame');
    });

    it('(c) runtime diagnostic pauses at its line, print still works, and resuming ends the program', () => {
      const code = [
        'int main(void) {', // 1
        '  int a = 10;', // 2
        '  int b = 0;', // 3
        '  int c = a / b;', // 4
        '  return c;', // 5
        '}', // 6
      ].join('\n');

      for (const resumeCmd of ['continue', 'next', 'step', 'finish']) {
        const session = createLoadedSession(code);
        const stop = cmdRunToPause(session, 'run');
        expect(stop.location?.start.line).toBe(4);
        const diag = findAnswer(stop.answers, 'diagnostic');
        expect(diag.diagnostic.code).toBe('ub.division_by_zero');
        expect(diag.frame?.function).toBe('main');

        // Printing locals still works at the faulted line.
        expect(findAnswer(cmdPaused(session, 'print a'), 'value').value).toEqual({
          kind: 'int',
          text: '10',
        });
        expect(findAnswer(cmdPaused(session, 'print b'), 'value').value).toEqual({
          kind: 'int',
          text: '0',
        });

        // Any resuming command ends the program and returns the prompt.
        const killed = cmdPaused(session, resumeCmd);
        expect(findAnswer(killed, 'program_killed')).toEqual({ kind: 'program_killed' });
        expectErrorCode(cmdPaused(session, 'continue'), 'not_running');
      }

      // Also verify null pointer dereference pauses with inspectable locals.
      const nullCode = [
        'int main(void) {', // 1
        '  int x = 42;', // 2
        '  int *p = 0;', // 3
        '  return *p + x;', // 4
        '}', // 5
      ].join('\n');
      const session = createLoadedSession(nullCode);
      const stop = cmdRunToPause(session, 'run');
      expect(stop.location?.start.line).toBe(4);
      expect(findAnswer(stop.answers, 'diagnostic').diagnostic.code).toBe('ub.null_dereference');
      expect(findAnswer(cmdPaused(session, 'print x'), 'value').value).toEqual({
        kind: 'int',
        text: '42',
      });
      findAnswer(cmdPaused(session, 'continue'), 'program_killed');
    });
  });

  describe('commands, aliases, prefixes, errors, and repeat rules', () => {
    const sampleCode = [
      'int helper(int a) {', // 1
      '  int b = a + 1;', // 2
      '  return b;', // 3
      '}', // 4
      'int main(void) {', // 5
      '  int x = 10;', // 6
      '  int y = helper(x);', // 7
      '  return y;', // 8
      '}', // 9
    ].join('\n');

    it('supports all single-letter and short aliases', () => {
      const session = createLoadedSession(sampleCode);
      expect(findAnswer(cmdPaused(session, 'b 6'), 'breakpoint_set').kindTag).toBe('breakpoint');
      const stop = cmdRunToPause(session, 'r');
      expect(stop.location?.start.line).toBe(6);

      expect(findAnswer(cmdPaused(session, 'i b'), 'breakpoints').items).toHaveLength(1);
      expect(findAnswer(cmdPaused(session, 'i a'), 'args').entries).toEqual([]);
      expect(findAnswer(cmdPaused(session, 'bt'), 'backtrace').total).toBe(1);
      expect(findAnswer(cmdPaused(session, 'where'), 'backtrace').total).toBe(1);
      expect(findAnswer(cmdPaused(session, 'f 0'), 'frame').frame.index).toBe(0);
      expect(findAnswer(cmdPaused(session, 'l 6'), 'list').lines.length).toBeGreaterThan(0);
      expect(findAnswer(cmdPaused(session, 'h p'), 'help').topic).toBe('print');

      const nStop = cmdRunToPause(session, 'n');
      expect(nStop.location?.start.line).toBe(7);
      expect(findAnswer(cmdPaused(session, 'i l'), 'locals').entries.length).toBeGreaterThan(0);
      expect(findAnswer(cmdPaused(session, 'p x'), 'value').value).toEqual({
        kind: 'int',
        text: '10',
      });
      expect(findAnswer(cmdPaused(session, 'w x'), 'breakpoint_set').kindTag).toBe('watchpoint');

      const sStop = cmdRunToPause(session, 's');
      expect(sStop.location?.start.line).toBe(2);
      expect(findAnswer(sStop.answers, 'stopped').frame.function).toBe('helper');

      const cStop = cmdRunToPause(session, 'c');
      expect(findAnswer(cStop.answers, 'program_exited').status).toBe(11);

      cmdPaused(session, 'd 1');
      expect(findAnswer(cmdPaused(session, 'i b'), 'breakpoints').items).toEqual([]);

      cmdRunToPause(session, 'start');
      findAnswer(cmdPaused(session, 'k'), 'program_killed');
      expect(session.command('q')).toEqual({ kind: 'quit' });
    });

    it('supports unique prefixes for commands and info subcommands', () => {
      const session = createLoadedSession(sampleCode);
      expect(findAnswer(cmdPaused(session, 'br 6'), 'breakpoint_set').kindTag).toBe('breakpoint');
      expect(findAnswer(cmdPaused(session, 'in b'), 'breakpoints').items).toHaveLength(1);
      expect(findAnswer(cmdPaused(session, 'he'), 'help').topics?.length).toBeGreaterThan(0);
      expect(findAnswer(cmdPaused(session, 'li 1,3'), 'list').lines).toHaveLength(3);

      cmdRunToPause(session, 'sta');
      expect(findAnswer(cmdPaused(session, 'in a'), 'args').entries).toEqual([]);
      expect(findAnswer(cmdPaused(session, 'ba'), 'backtrace').total).toBe(1);
      expect(findAnswer(cmdPaused(session, 'fr 0'), 'frame').frame.index).toBe(0);

      cmdRunToPause(session, 'ne');
      expect(findAnswer(cmdPaused(session, 'in l'), 'locals').entries.length).toBeGreaterThan(0);
      expect(findAnswer(cmdPaused(session, 'pr x'), 'value').value).toEqual({
        kind: 'int',
        text: '10',
      });
      expect(findAnswer(cmdPaused(session, 'dis x'), 'display_set').id).toBe(1);
      expect(findAnswer(cmdPaused(session, 'und 1'), 'undisplayed').id).toBe(1);
      expect(findAnswer(cmdPaused(session, 'pt x'), 'ptype').typeText).toBe('int');
      expect(findAnswer(cmdPaused(session, 'wa x'), 'breakpoint_set').kindTag).toBe('watchpoint');
      cmdPaused(session, 'se x = 20');
      expect(findAnswer(cmdPaused(session, 'pr x'), 'value').value).toEqual({
        kind: 'int',
        text: '20',
      });

      cmdRunToPause(session, 'ste');
      cmdRunToPause(session, 'fin');
      cmdRunToPause(session, 'con');
      cmdPaused(session, 'del');

      cmdRunToPause(session, 'sta');
      findAnswer(cmdPaused(session, 'ki'), 'program_killed');
      expect(session.command('qu')).toEqual({ kind: 'quit' });
    });

    it('reports ambiguous prefixes and unknown commands accurately', () => {
      const session = createLoadedSession(sampleCode);
      // `st` collides between `start` and `step`; `u` collides between `undisplay` and `up`.
      const ambigSt = findAnswer(cmdPaused(session, 'st'), 'error');
      expect(ambigSt.error.code).toBe('ambiguous_command');
      expect(ambigSt.error.args.command).toBe('st');
      expect(String(ambigSt.error.args.matches)).toContain('start');
      expect(String(ambigSt.error.args.matches)).toContain('step');

      const ambigU = findAnswer(cmdPaused(session, 'u'), 'error');
      expect(ambigU.error.code).toBe('ambiguous_command');
      expect(ambigU.error.args.command).toBe('u');
      expect(String(ambigU.error.args.matches)).toContain('undisplay');
      expect(String(ambigU.error.args.matches)).toContain('up');

      // `s` is an alias for `step` (not ambiguous), `di` uniquely matches `display`, `do` matches `down`.
      cmdRunToPause(session, 'start');
      expect(findAnswer(cmdPaused(session, 'di x'), 'display_set').id).toBe(1);
    });

    it('distinguishes aliases/unique prefixes from unknown commands', () => {
      const session = createLoadedSession(sampleCode);
      cmdRunToPause(session, 'start');
      expect(findAnswer(cmdPaused(session, 'di x'), 'display_set').id).toBe(1);
      cmdRunToPause(session, 'next');
      cmdRunToPause(session, 's');
      expect(findAnswer(cmdPaused(session, 'do'), 'error').error.code).toBe('no_frame');

      const unk = findAnswer(cmdPaused(session, 'foobar'), 'error');
      expect(unk.error.code).toBe('unknown_command');
      expect(unk.error.args.command).toBe('foobar');

      expectErrorCode(cmdPaused(session, 'info unknown'), 'unknown_info');
      expectErrorCode(cmdPaused(session, 'print/z 1'), 'invalid_format');
      expectErrorCode(cmdPaused(session, 'next 0'), 'invalid_count');
      expectErrorCode(cmdPaused(session, 'next abc'), 'invalid_count');
      expectErrorCode(cmdPaused(session, 'frame -1'), 'invalid_frame');
      expectErrorCode(cmdPaused(session, 'watch'), 'missing_argument');
    });

    it('repeats only next, step, continue, finish, x, list, up, down on empty line', () => {
      const code = [
        'int leaf(int n) {', // 1
        '  int r = n + 1;', // 2
        '  return r;', // 3
        '}', // 4
        'int mid(int n) {', // 5
        '  int m = leaf(n);', // 6
        '  return m;', // 7
        '}', // 8
        'int main(void) {', // 9
        '  int arr[4] = {10, 20, 30, 40};', // 10
        '  int a = mid(arr[0]);', // 11
        '  int b = a + 1;', // 12
        '  int c = b + 1;', // 13
        '  return c;', // 14
        '}', // 15
      ].join('\n');
      const session = createLoadedSession(code);

      // Non-repeatable commands do nothing on empty line.
      const nonRepeatable = [
        'break 11',
        'info breakpoints',
        'help',
        'list 1,2', // overwritten by next non-repeatable
      ];
      for (const line of nonRepeatable) {
        cmdPaused(session, line);
      }
      // `list` IS repeatable, so test non-repeatable ones cleanly after start.
      cmdRunToPause(session, 'start');
      const clearedBy: readonly string[] = [
        'print 1',
        'break 12',
        'info locals',
        'watch a',
        'display a',
        'set var a = 0',
        'ptype a',
        'backtrace',
        'frame 0',
        'help',
      ];
      for (const line of clearedBy) {
        cmdPaused(session, line);
        expect(cmdPaused(session, '')).toEqual([]);
      }
      // Also run/start/kill clear repeat.
      cmdPaused(session, 'kill');
      expect(cmdPaused(session, '')).toEqual([]);
      cmdRunToPause(session, 'start');
      expect(cmdPaused(session, '')).toEqual([]);

      // Clean breakpoints/displays so repeat checks are exact.
      cmdPaused(session, 'delete');
      cmdPaused(session, 'undisplay');

      // Repeatable: next
      cmdRunToPause(session, 'next'); // line 11
      const nRepeat = cmdRunToPause(session, ''); // line 12
      expect(nRepeat.location?.start.line).toBe(12);

      // Repeatable: x (advances address)
      const x1 = findAnswer(cmdPaused(session, 'x/1wx arr'), 'examine');
      const x2 = findAnswer(cmdPaused(session, ''), 'examine');
      expect(x1.lines[0]?.values[0]).toEqual({ kind: 'int', text: '0xa' });
      expect(x2.lines[0]?.values[0]).toEqual({ kind: 'int', text: '0x14' });

      // Repeatable: list (advances forward)
      const l1 = findAnswer(cmdPaused(session, 'list 1,3'), 'list');
      expect(l1.lines.map((l) => l.line)).toEqual([1, 2, 3]);
      const l2 = findAnswer(cmdPaused(session, ''), 'list');
      expect(l2.lines[0]?.line).toBe(4);

      // Repeatable: step, up, down, finish, continue
      cmdPaused(session, 'break 11');
      cmdRunToPause(session, 'run'); // line 11
      const s1 = cmdRunToPause(session, 'step'); // enters mid (line 6)
      expect(findAnswer(s1.answers, 'stopped').frame.function).toBe('mid');
      const s2 = cmdRunToPause(session, ''); // enters leaf (line 2)
      expect(findAnswer(s2.answers, 'stopped').frame.function).toBe('leaf');

      const u1 = findAnswer(cmdPaused(session, 'up'), 'frame');
      expect(u1.frame.index).toBe(1);
      const u2 = findAnswer(cmdPaused(session, ''), 'frame');
      expect(u2.frame.index).toBe(2);

      const d1 = findAnswer(cmdPaused(session, 'down'), 'frame');
      expect(d1.frame.index).toBe(1);
      const d2 = findAnswer(cmdPaused(session, ''), 'frame');
      expect(d2.frame.index).toBe(0);

      const f1 = cmdRunToPause(session, 'finish'); // returns to mid
      expect(findAnswer(f1.answers, 'stopped').frame.function).toBe('mid');
      const f2 = cmdRunToPause(session, ''); // returns to main
      expect(findAnswer(f2.answers, 'stopped').frame.function).toBe('main');

      cmdPaused(session, 'break 13');
      const c1 = cmdRunToPause(session, 'continue');
      expect(c1.location?.start.line).toBe(13);
      const c2 = cmdRunToPause(session, '');
      expect(findAnswer(c2.answers, 'program_exited').status).toBe(13);
    });
  });

  describe('execution control', () => {
    it('supports start, break forms, blank/comment resolution, and invalid line errors', () => {
      const code = [
        'int add(int a, int b) {', // 1
        '  // comment line', // 2
        '', // 3
        '  return a + b;', // 4
        '}', // 5
        'int main(void) {', // 6
        '  int r = add(2, 3);', // 7
        '  return r;', // 8
        '}', // 9
      ].join('\n');
      const session = createLoadedSession(code);

      const bLine = findAnswer(cmdPaused(session, 'break 7'), 'breakpoint_set');
      expect(bLine.range?.start.line).toBe(7);

      const bFileLine = findAnswer(cmdPaused(session, 'break main.c:8'), 'breakpoint_set');
      expect(bFileLine.range?.start.line).toBe(8);

      const bFunc = findAnswer(cmdPaused(session, 'break add'), 'breakpoint_set');
      expect(bFunc.range?.start.line).toBe(4);

      // Blank/comment line resolves to next executable line.
      const bComment = findAnswer(cmdPaused(session, 'break 2'), 'breakpoint_set');
      expect(bComment.range?.start.line).toBe(4);

      // Non-existent line or unknown function or file errors.
      expectErrorCode(cmdPaused(session, 'break 999'), 'no_source_line');
      expectErrorCode(cmdPaused(session, 'break nope.c:1'), 'no_source_line');
      expectErrorCode(cmdPaused(session, 'break no_such_fn'), 'unknown_function');

      const started = cmdRunToPause(session, 'start');
      expect(started.location?.start.line).toBe(7);
      expect(findAnswer(started.answers, 'stopped').reason).toBe('start');
    });

    it('handles next [n], multi-statement single line = 1 stop, step [n] skipping libc, and returning', () => {
      const code = [
        '#include <stdio.h>', // 1
        'int dbl(int n) {', // 2
        '  return n * 2;', // 3
        '}', // 4
        'int main(void) {', // 5
        '  int a = 1; int b = 2; int c = a + b;', // 6
        '  int d = dbl(c);', // 7
        '  printf("%d\\n", d);', // 8
        '  int e = d + 1;', // 9
        '  return e;', // 10
        '}', // 11
      ].join('\n');
      const session = createLoadedSession(code);
      const s0 = cmdRunToPause(session, 'start');
      expect(s0.location?.start.line).toBe(6);

      // Multi-statement single line is a single stop; next moves straight to line 7.
      const s1 = cmdRunToPause(session, 'next');
      expect(s1.location?.start.line).toBe(7);
      expect(findAnswer(cmdPaused(session, 'print c'), 'value').value).toEqual({
        kind: 'int',
        text: '3',
      });

      // next steps over dbl call.
      const s2 = cmdRunToPause(session, 'next');
      expect(s2.location?.start.line).toBe(8);
      expect(findAnswer(cmdPaused(session, 'print d'), 'value').value).toEqual({
        kind: 'int',
        text: '6',
      });

      // step does NOT enter libc printf.
      const s3 = cmdRunToPause(session, 'step');
      expect(s3.location?.start.line).toBe(9);
      expect(findAnswer(s3.answers, 'stopped').frame.function).toBe('main');
      expect(readOutputText(session)).toBe('6\n');

      // next 2 advances two lines from 9 to exit.
      const s4 = cmdRunToPause(session, 'next 2');
      expect(findAnswer(s4.answers, 'program_exited').status).toBe(7);

      // step into user function and step back out on return.
      cmdPaused(session, 'break 7');
      cmdRunToPause(session, 'run');
      const inDbl = cmdRunToPause(session, 'step');
      expect(inDbl.location?.start.line).toBe(3);
      expect(findAnswer(inDbl.answers, 'stopped').frame.function).toBe('dbl');
      const back = cmdRunToPause(session, 'step');
      expect(findAnswer(back.answers, 'stopped').frame.function).toBe('main');
    });

    it('finish prints non-void return value, stores in $N, and rejects finish in main', () => {
      const code = [
        'void noop(void) {', // 1
        '  int x = 1;', // 2
        '  (void)x;', // 3
        '}', // 4
        'int triple(int n) {', // 5
        '  return n * 3;', // 6
        '}', // 7
        'int main(void) {', // 8
        '  noop();', // 9
        '  int y = triple(7);', // 10
        '  return y;', // 11
        '}', // 12
      ].join('\n');
      const session = createLoadedSession(code);
      cmdRunToPause(session, 'start');
      expectErrorCode(cmdPaused(session, 'finish'), 'cannot_finish_main');

      cmdRunToPause(session, 'step'); // into noop
      const finVoid = cmdRunToPause(session, 'finish');
      const stoppedVoid = findAnswer(finVoid.answers, 'stopped');
      expect(stoppedVoid.reason).toBe('finish');
      expect(stoppedVoid.returnInfo?.fn).toBe('noop');
      expect(stoppedVoid.returnInfo?.value).toBeUndefined();

      cmdRunToPause(session, 'next'); // advance from noop(); to line 10 (int y = triple(7);)
      cmdRunToPause(session, 'step'); // into triple
      const finInt = cmdRunToPause(session, 'finish');
      const stoppedInt = findAnswer(finInt.answers, 'stopped');
      expect(stoppedInt.reason).toBe('finish');
      expect(stoppedInt.returnInfo).toEqual({
        fn: 'triple',
        historyIndex: 1,
        value: { kind: 'int', text: '21' },
      });
      expect(findAnswer(cmdPaused(session, 'print $1'), 'value').value).toEqual({
        kind: 'int',
        text: '21',
      });
    });

    it('kill ends without exit status or leaks and preserves breakpoints/displays/global watchpoints', () => {
      const code = [
        '#include <stdlib.h>', // 1
        'int g = 0;', // 2
        'int main(void) {', // 3
        '  int *p = malloc(16);', // 4
        '  g = 5;', // 5
        '  return p == 0 ? 1 : 0;', // 6
        '}', // 7
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 5');
      cmdPaused(session, 'display g');
      cmdRunToPause(session, 'run');
      cmdPaused(session, 'watch g');

      const killed = cmdPaused(session, 'kill');
      expect(killed).toEqual([{ kind: 'program_killed' }]);

      // Breakpoint and global watchpoint remain.
      const bps = findAnswer(cmdPaused(session, 'info breakpoints'), 'breakpoints').items;
      expect(bps.map((b) => b.kind)).toEqual(['breakpoint', 'watchpoint']);

      // Re-run hits breakpoint and display still fires.
      const stop = cmdRunToPause(session, 'run');
      expect(findAnswer(stop.answers, 'breakpoint_hit').id).toBe(1);
      expect(findAnswer(stop.answers, 'display_value').expr).toBe('g');

      // Watchpoint fires on g = 5.
      const wpStop = cmdRunToPause(session, 'continue');
      const wpHit = findAnswer(wpStop.answers, 'watchpoint_hit');
      expect(wpHit.expr).toBe('g');
      expect(wpHit.oldValue).toEqual({ kind: 'int', text: '0' });
      expect(wpHit.newValue).toEqual({ kind: 'int', text: '5' });

      // Natural exit reports exit status AND leak report.
      const exitStop = cmdRunToPause(session, 'continue');
      const exited = findAnswer(exitStop.answers, 'program_exited');
      expect(exited.status).toBe(0);
      expect(exited.leaks).toBeDefined();
      expect(exited.leaks?.totalBlocks).toBe(1);
      expect(exited.leaks?.totalBytes).toBe(16);
    });

    it('ends session immediately on compile-time diagnostic', () => {
      const session = new DebugSession({
        files: [{ name: 'main.c', text: 'int main(void) { return unknown_var; }' }],
        limits: LIMITS,
      });
      let state = session.advance(10_000);
      while (state.state === 'loading') state = session.advance(10_000);
      expect(state.state).toBe('ended');
      if (state.state === 'ended') {
        expect(state.end.reason).toBe('diagnostic');
      }
    });

    it('pauses infinite loop and waiting_input cleanly and resets stdin on re-run', () => {
      const loopCode = [
        'int main(void) {', // 1
        '  int i = 0;', // 2
        '  while (1) { i++; }', // 3
        '  return i;', // 4
        '}', // 5
      ].join('\n');
      const loopSession = createLoadedSession(loopCode);
      expect(loopSession.command('run').kind).toBe('running');
      const runningState = loopSession.advance(50);
      expect(runningState.state).toBe('running');
      const pausedLoop = loopSession.pause();
      expect(pausedLoop.kind).toBe('paused');
      if (pausedLoop.kind === 'paused') {
        expect(findAnswer(pausedLoop.answers, 'stopped').reason).toBe('pause');
      }
      const iVal = findAnswer(cmdPaused(loopSession, 'print i'), 'value');
      expect(iVal.value.kind).toBe('int');
      expect(loopSession.command('continue').kind).toBe('running');

      const ioCode = [
        '#include <stdio.h>', // 1
        'int main(void) {', // 2
        '  int n = 0;', // 3
        '  if (scanf("%d", &n) == 1) printf("got=%d\\n", n);', // 4
        '  return n;', // 5
        '}', // 6
      ].join('\n');
      const ioSession = createLoadedSession(ioCode);
      expect(ioSession.command('run').kind).toBe('running');
      const waiting = advanceUntilStop(ioSession);
      expect(waiting.state).toBe('waiting_input');

      // Pause while waiting for input.
      const pausedWait = ioSession.pause();
      expect(pausedWait.kind).toBe('paused');
      expect(findAnswer(cmdPaused(ioSession, 'print n'), 'value').value).toEqual({
        kind: 'int',
        text: '0',
      });
      // Resume, supply input, finish.
      ioSession.sendInput('12\n');
      const done1 = cmdRunToPause(ioSession, 'continue');
      expect(findAnswer(done1.answers, 'program_exited').status).toBe(12);
      expect(readOutputText(ioSession)).toBe('got=12\n');

      // Re-run resets stdin so stale input is NOT reused.
      expect(ioSession.command('run').kind).toBe('running');
      const waiting2 = advanceUntilStop(ioSession);
      expect(waiting2.state).toBe('waiting_input');
      ioSession.sendInput('34\n');
      const done2 = advanceUntilStop(ioSession);
      expect(done2.state).toBe('paused');
      if (done2.state === 'paused') {
        expect(findAnswer(done2.answers, 'program_exited').status).toBe(34);
      }
      expect(readOutputText(ioSession)).toBe('got=34\n');
    });
  });

  describe('watchpoints', () => {
    it('triggers on scalar local write and auto-deletes when leaving scope', () => {
      const code = [
        'int fn(void) {', // 1
        '  int x = 1;', // 2
        '  x = 2;', // 3
        '  return x;', // 4
        '}', // 5
        'int main(void) {', // 6
        '  int y = fn();', // 7
        '  return y;', // 8
        '}', // 9
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 3');
      cmdRunToPause(session, 'run');

      const wpSet = findAnswer(cmdPaused(session, 'watch x'), 'breakpoint_set');
      expect(wpSet.kindTag).toBe('watchpoint');

      const wpHitStop = cmdRunToPause(session, 'continue');
      const hit = findAnswer(wpHitStop.answers, 'watchpoint_hit');
      expect(hit.id).toBe(wpSet.id);
      expect(hit.oldValue).toEqual({ kind: 'int', text: '1' });
      expect(hit.newValue).toEqual({ kind: 'int', text: '2' });

      const exitStop = cmdRunToPause(session, 'continue');
      const deleted = findAnswer(exitStop.answers, 'watchpoint_deleted');
      expect(deleted.id).toBe(wpSet.id);
      expect(deleted.reason).toBe('scope_left');
      expect(findAnswer(cmdPaused(session, 'info breakpoints'), 'breakpoints').items).toHaveLength(
        1,
      );
    });

    it('rejects non-scalar watchpoints and deletes breakpoints/watchpoints with delete', () => {
      const code = [
        'struct S { int a; };', // 1
        'union U { int a; double b; };', // 2
        'int main(void) {', // 3
        '  int arr[3] = {1, 2, 3};', // 4
        '  struct S s = {4};', // 5
        '  union U u = {5};', // 6
        '  int k = 0;', // 7
        '  return arr[0] + s.a + u.a + k;', // 8
        '}', // 9
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 8');
      cmdRunToPause(session, 'run');

      expectErrorCode(cmdPaused(session, 'watch arr'), 'not_scalar_watch');
      expectErrorCode(cmdPaused(session, 'watch s'), 'not_scalar_watch');
      expectErrorCode(cmdPaused(session, 'watch u'), 'not_scalar_watch');

      const w = findAnswer(cmdPaused(session, 'watch k'), 'breakpoint_set');
      const info = findAnswer(cmdPaused(session, 'info breakpoints'), 'breakpoints');
      expect(info.items.map((i) => i.kind)).toEqual(['breakpoint', 'watchpoint']);

      const delOne = findAnswer(cmdPaused(session, `delete ${w.id}`), 'deleted');
      expect(delOne.ids).toEqual([w.id]);
      expect(findAnswer(cmdPaused(session, 'info breakpoints'), 'breakpoints').items).toHaveLength(
        1,
      );

      expectErrorCode(cmdPaused(session, 'delete 999'), 'no_breakpoint');
      const delAll = findAnswer(cmdPaused(session, 'delete'), 'deleted');
      expect(delAll.ids).toEqual([1]);
      expect(findAnswer(cmdPaused(session, 'info breakpoints'), 'breakpoints').items).toEqual([]);
    });
  });

  describe('expressions, formatting, limits, and memory checks', () => {
    it('supports all 9 print formats', () => {
      const code = [
        'int main(void) {', // 1
        '  int n = 65;', // 2
        '  int neg = -1;', // 3
        '  char *msg = "hola";', // 4
        '  return n + neg + msg[0];', // 5
        '}', // 6
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 5');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'print/x n'), 'value').value).toEqual({
        kind: 'int',
        text: '0x41',
      });
      expect(findAnswer(cmdPaused(session, 'print/d neg'), 'value').value).toEqual({
        kind: 'int',
        text: '-1',
      });
      expect(findAnswer(cmdPaused(session, 'print/u neg'), 'value').value).toEqual({
        kind: 'int',
        text: '4294967295',
      });
      expect(findAnswer(cmdPaused(session, 'print/o n'), 'value').value).toEqual({
        kind: 'int',
        text: '0101',
      });
      expect(findAnswer(cmdPaused(session, 'print/t n'), 'value').value).toEqual({
        kind: 'int',
        text: '1000001',
      });
      expect(findAnswer(cmdPaused(session, 'print/c n'), 'value').value).toEqual({
        kind: 'int',
        text: '65',
        charText: "'A'",
      });
      expect(findAnswer(cmdPaused(session, 'print/a n'), 'value').value).toEqual({
        kind: 'int',
        text: '0x41',
      });
      expect(findAnswer(cmdPaused(session, 'print/f 1.5'), 'value').value).toEqual({
        kind: 'float',
        text: '1.5',
      });
      expect(findAnswer(cmdPaused(session, 'print/s msg'), 'value').value).toEqual({
        kind: 'string',
        text: 'hola',
      });
    });

    it('formats char, _Bool, enum, special floats, pointers with string preview, structs, unions, and arrays', () => {
      const code = [
        'enum Color { RED = 0, GREEN = 2, BLUE = 5 };', // 1
        'struct Point { int x; int y; };', // 2
        'union Num { int i; unsigned int u; };', // 3
        'int main(void) {', // 4
        "  char ch = 'Z';", // 5
        '  _Bool flag = 1;', // 6
        '  enum Color col = GREEN;', // 7
        '  double d_nan = 0.0 / 0.0;', // 8
        '  double d_inf = 1.0 / 0.0;', // 9
        '  double d_ninf = -1.0 / 0.0;', // 10
        '  double d_nz = -0.0;', // 11
        '  char *s = "hi";', // 12
        '  struct Point pt = {3, 4};', // 13
        '  union Num un = {7};', // 14
        '  int arr[3] = {10, 20, 30};', // 15
        '  (void)d_nan; (void)d_inf; (void)d_ninf; (void)d_nz;', // 16
        '  return ch + flag + col + s[0] + pt.x + un.i + arr[0];', // 17
        '}', // 18
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 17');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'print ch'), 'value').value).toEqual({
        kind: 'int',
        text: '90',
        charText: "'Z'",
      });
      expect(findAnswer(cmdPaused(session, 'print flag'), 'value').value).toEqual({
        kind: 'int',
        text: 'true',
      });
      expect(findAnswer(cmdPaused(session, 'print col'), 'value').value).toEqual({
        kind: 'enum',
        name: 'GREEN',
        value: '2',
      });
      const nanVal = findAnswer(cmdPaused(session, 'print d_nan'), 'value').value;
      expect(nanVal.kind).toBe('float');
      if (nanVal.kind === 'float') {
        expect(['nan', '-nan']).toContain(nanVal.text);
      }
      expect(findAnswer(cmdPaused(session, 'print d_inf'), 'value').value).toEqual({
        kind: 'float',
        text: 'inf',
      });
      expect(findAnswer(cmdPaused(session, 'print d_ninf'), 'value').value).toEqual({
        kind: 'float',
        text: '-inf',
      });
      expect(findAnswer(cmdPaused(session, 'print d_nz'), 'value').value).toEqual({
        kind: 'float',
        text: '-0',
      });
      const ptr = findAnswer(cmdPaused(session, 'print s'), 'value').value;
      expect(ptr.kind).toBe('pointer');
      if (ptr.kind === 'pointer') {
        expect(ptr.string).toBe('hi');
      }
      expect(findAnswer(cmdPaused(session, 'print pt'), 'value').value).toEqual({
        kind: 'record',
        fields: [
          { name: 'x', value: { kind: 'int', text: '3' } },
          { name: 'y', value: { kind: 'int', text: '4' } },
        ],
      });
      expect(findAnswer(cmdPaused(session, 'print un'), 'value').value).toEqual({
        kind: 'record',
        fields: [
          { name: 'i', value: { kind: 'int', text: '7' } },
          { name: 'u', value: { kind: 'int', text: '7' } },
        ],
      });
      expect(findAnswer(cmdPaused(session, 'print arr'), 'value').value).toEqual({
        kind: 'array',
        elements: [
          { value: { kind: 'int', text: '10' } },
          { value: { kind: 'int', text: '20' } },
          { value: { kind: 'int', text: '30' } },
        ],
      });
    });

    it('resolves shadowing, static locals, func::var, globals, and #define macros', () => {
      const code = [
        '#define ANSWER 42', // 1
        'int g = 100;', // 2
        'int counter(void) {', // 3
        '  static int count = 5;', // 4
        '  count++;', // 5
        '  return count;', // 6
        '}', // 7
        'int main(void) {', // 8
        '  int x = 1;', // 9
        '  {', // 10
        '    int x = 2;', // 11
        '    for (int x = 3; x < 4; x++) {', // 12
        '      g += x;', // 13
        '    }', // 14
        '    g += x;', // 15
        '  }', // 16
        '  int c = counter();', // 17
        '  return x + c + g + ANSWER;', // 18
        '}', // 19
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 13');
      cmdPaused(session, 'break 15');
      cmdPaused(session, 'break 18');

      cmdRunToPause(session, 'run'); // line 13 (for-loop x = 3)
      expect(findAnswer(cmdPaused(session, 'print x'), 'value').value).toEqual({
        kind: 'int',
        text: '3',
      });
      expect(findAnswer(cmdPaused(session, 'print g'), 'value').value).toEqual({
        kind: 'int',
        text: '100',
      });
      expect(findAnswer(cmdPaused(session, 'print ANSWER'), 'value').value).toEqual({
        kind: 'int',
        text: '42',
      });

      cmdRunToPause(session, 'continue'); // line 15 (inner block x = 2)
      expect(findAnswer(cmdPaused(session, 'print x'), 'value').value).toEqual({
        kind: 'int',
        text: '2',
      });

      cmdRunToPause(session, 'continue'); // line 18 (outer x = 1)
      expect(findAnswer(cmdPaused(session, 'print x'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print counter::count'), 'value').value).toEqual({
        kind: 'int',
        text: '6',
      });
    });

    it('supports value history ($, $1, $2, $$, $$2) and errors on truncated history values', () => {
      const code = [
        'int main(void) {', // 1
        '  int big[220];', // 2
        '  for (int i = 0; i < 220; i++) big[i] = i;', // 3
        '  return big[0];', // 4
        '}', // 5
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 4');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'print 10'), 'value').historyIndex).toBe(1);
      expect(findAnswer(cmdPaused(session, 'print 20'), 'value').historyIndex).toBe(2);
      expect(findAnswer(cmdPaused(session, 'print 30'), 'value').historyIndex).toBe(3);

      expect(findAnswer(cmdPaused(session, 'print $'), 'value').value).toEqual({
        kind: 'int',
        text: '30',
      });
      expect(findAnswer(cmdPaused(session, 'print $1'), 'value').value).toEqual({
        kind: 'int',
        text: '10',
      });
      expect(findAnswer(cmdPaused(session, 'print $2'), 'value').value).toEqual({
        kind: 'int',
        text: '20',
      });
      // History now: $1=10, $2=20, $3=30, $4=30($), $5=10($1), $6=20($2)
      expect(findAnswer(cmdPaused(session, 'print $$'), 'value').value).toEqual({
        kind: 'int',
        text: '10',
      });
      // History now: $1=10, $2=20, $3=30, $4=30, $5=10, $6=20, $7=10($$) -> $$2 is $5 = 10
      expect(findAnswer(cmdPaused(session, 'print $$2'), 'value').value).toEqual({
        kind: 'int',
        text: '10',
      });

      const bigVal = findAnswer(cmdPaused(session, 'print big'), 'value');
      expect(bigVal.truncated).toBe(true);
      expect(bigVal.historyIndex).toBeDefined();
      expectErrorCode(cmdPaused(session, `print $${bigVal.historyIndex}`), 'history_truncated');
    });

    it('supports @ artificial array slices and rejects calls and assignments in print', () => {
      const code = [
        'int f(void) { return 9; }', // 1
        'int main(void) {', // 2
        '  int arr[5] = {1, 2, 3, 4, 5};', // 3
        '  int *p = arr;', // 4
        '  return p[0] + f();', // 5
        '}', // 6
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 5');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'print arr[0]@3'), 'value').value).toEqual({
        kind: 'array',
        elements: [
          { value: { kind: 'int', text: '1' } },
          { value: { kind: 'int', text: '2' } },
          { value: { kind: 'int', text: '3' } },
        ],
      });
      expect(findAnswer(cmdPaused(session, 'print *p@4'), 'value').value).toEqual({
        kind: 'array',
        elements: [
          { value: { kind: 'int', text: '1' } },
          { value: { kind: 'int', text: '2' } },
          { value: { kind: 'int', text: '3' } },
          { value: { kind: 'int', text: '4' } },
        ],
      });
      expectErrorCode(cmdPaused(session, 'print f()'), 'call_unsupported');
      expectErrorCode(cmdPaused(session, 'print arr[0] = 9'), 'assignment_unsupported');
    });

    it('prints <unwritten> in print and x, and rejects unwritten in arithmetic', () => {
      const code = [
        'int main(void) {', // 1
        '  int u;', // 2
        '  int arr[2];', // 3
        '  arr[0] = 7;', // 4
        '  return arr[0];', // 5
        '}', // 6
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 5');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'print u'), 'value').value).toEqual({
        kind: 'unwritten',
      });
      expectErrorCode(cmdPaused(session, 'print u + 1'), 'unwritten_value');
      const ex = findAnswer(cmdPaused(session, 'x/2wx arr'), 'examine');
      expect(ex.lines[0]?.values).toEqual([{ kind: 'int', text: '0x7' }, { kind: 'unwritten' }]);
    });

    it('reports memory errors without stopping or changing the program', () => {
      const code = [
        '#include <stdlib.h>', // 1
        'int *dangling(void) {', // 2
        '  int local = 99;', // 3
        '  return &local;', // 4
        '}', // 5
        'int main(void) {', // 6
        '  int *np = 0;', // 7
        '  int arr[2] = {10, 20};', // 8
        '  int *dp = dangling();', // 9
        '  int *hp = malloc(sizeof(int));', // 10
        '  *hp = 77;', // 11
        '  free(hp);', // 12
        '  int ok = arr[0] + arr[1];', // 13
        '  return ok;', // 14
        '}', // 15
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 13');
      cmdRunToPause(session, 'run');

      expectErrorCode(cmdPaused(session, 'print *np'), 'memory_null_dereference');
      expectErrorCode(cmdPaused(session, 'print arr[5]'), 'memory_out_of_bounds');
      expectErrorCode(cmdPaused(session, 'print *dp'), 'memory_dangling_pointer');
      expectErrorCode(cmdPaused(session, 'print *hp'), 'memory_use_after_free');

      // Program continues and exits normally with expected value.
      const exitStop = cmdRunToPause(session, 'continue');
      expect(findAnswer(exitStop.answers, 'program_exited').status).toBe(30);
    });

    it('collapses >=10 equal elements into <repeats N times> while honoring printedElements (200)', () => {
      const code = [
        'int main(void) {', // 1
        '  int a[12] = {0};', // 2
        '  int b[250] = {0};', // 3
        '  return a[0] + b[0];', // 4
        '}', // 5
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 4');
      cmdRunToPause(session, 'run');

      const aVal = findAnswer(cmdPaused(session, 'print a'), 'value');
      expect(aVal.truncated).toBeUndefined();
      expect(aVal.value).toEqual({
        kind: 'array',
        elements: [{ value: { kind: 'int', text: '0' }, repeat: 12 }],
      });

      // b has 250 zeros; repeats still count toward the 200 element limit.
      const bVal = findAnswer(cmdPaused(session, 'print b'), 'value');
      expect(bVal.truncated).toBe(true);
      expect(bVal.value).toEqual({
        kind: 'array',
        elements: [{ value: { kind: 'int', text: '0' }, repeat: 200 }],
        truncated: true,
      });
    });

    it('shares printedElements (200) budget across info locals and multiple displays', () => {
      const code = [
        'int main(void) {', // 1
        '  int a[120] = {0};', // 2
        '  int b[120] = {0};', // 3
        '  int r = a[0] + b[0];', // 4
        '  return r;', // 5
        '}', // 6
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 4');
      cmdRunToPause(session, 'run');

      const locals = findAnswer(cmdPaused(session, 'info locals'), 'locals');
      expect(locals.truncated).toBe(true);
      expect(locals.entries).toHaveLength(2);
      expect(locals.entries[1]?.truncated).toBe(true);

      cmdPaused(session, 'display a');
      cmdPaused(session, 'display b');
      const stop = cmdRunToPause(session, 'next');
      const displays = stop.answers.filter((a) => a.kind === 'display_value');
      expect(displays).toHaveLength(2);
      expect(displays[0]?.truncated).toBeUndefined();
      expect(displays[1]?.truncated).toBe(true);
    });

    it('keeps display active when local goes out of scope and supports undisplay', () => {
      const code = [
        'int inner(void) {', // 1
        '  int secret = 7;', // 2
        '  return secret;', // 3
        '}', // 4
        'int main(void) {', // 5
        '  int r = inner();', // 6
        '  return r;', // 7
        '}', // 8
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 3');
      cmdRunToPause(session, 'run');

      const d = findAnswer(cmdPaused(session, 'display secret'), 'display_set');
      expect(d.value).toEqual({ kind: 'int', text: '7' });

      // Back in main, `secret` is out of scope -> error inside display_value, NOT deleted.
      const stop = cmdRunToPause(session, 'finish');
      const dv = findAnswer(stop.answers, 'display_value');
      expect(dv.id).toBe(d.id);
      expect(dv.error?.code).toBe('unknown_symbol');

      expect(findAnswer(cmdPaused(session, `undisplay ${d.id}`), 'undisplayed').id).toBe(d.id);
      expectErrorCode(cmdPaused(session, 'undisplay 999'), 'no_display');
    });

    it('set var modifies locals/globals/struct fields, syncs watchpoint baseline, and rejects invalid writes', () => {
      const code = [
        'struct S { int x; };', // 1
        'int g = 1;', // 2
        'int main(void) {', // 3
        '  int a = 10;', // 4
        '  const int c = 5;', // 5
        '  struct S s = {2};', // 6
        '  char *str = "abc";', // 7
        '  a = a + 1;', // 8
        '  return a + g + s.x + c + str[0];', // 9
        '}', // 10
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 8');
      cmdRunToPause(session, 'run');

      cmdPaused(session, 'watch a');
      cmdPaused(session, 'set var a = 50');
      cmdPaused(session, 'set var g = 20');
      cmdPaused(session, 'set var s.x = 30');

      expect(findAnswer(cmdPaused(session, 'print a'), 'value').value).toEqual({
        kind: 'int',
        text: '50',
      });
      expect(findAnswer(cmdPaused(session, 'print g'), 'value').value).toEqual({
        kind: 'int',
        text: '20',
      });
      expect(findAnswer(cmdPaused(session, 'print s.x'), 'value').value).toEqual({
        kind: 'int',
        text: '30',
      });

      // Next executes `a = a + 1`: old value must be the synced 50, not 10!
      const wpStop = cmdRunToPause(session, 'continue');
      const hit = findAnswer(wpStop.answers, 'watchpoint_hit');
      expect(hit.oldValue).toEqual({ kind: 'int', text: '50' });
      expect(hit.newValue).toEqual({ kind: 'int', text: '51' });

      expectErrorCode(cmdPaused(session, 'set var c = 9'), 'const_write');
      expectErrorCode(cmdPaused(session, "set var str[0] = 'z'"), 'string_literal_write');
      expectErrorCode(cmdPaused(session, 'set var 1 = 2'), 'not_lvalue');
    });

    it('supports x/NFU units, sticky defaults, repeat, non-pointer rejection, end_of_block, and 200-unit cap', () => {
      const code = [
        'int main(void) {', // 1
        '  unsigned char bytes[8] = {1, 2, 3, 4, 5, 6, 7, 8};', // 2
        '  unsigned char big[250] = {0};', // 3
        '  return bytes[0] + big[0];', // 4
        '}', // 5
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 4');
      cmdRunToPause(session, 'run');

      expect(findAnswer(cmdPaused(session, 'x/4bx bytes'), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x1' },
        { kind: 'int', text: '0x2' },
        { kind: 'int', text: '0x3' },
        { kind: 'int', text: '0x4' },
      ]);
      // Repeat advances offset.
      expect(findAnswer(cmdPaused(session, ''), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x5' },
        { kind: 'int', text: '0x6' },
        { kind: 'int', text: '0x7' },
        { kind: 'int', text: '0x8' },
      ]);

      expect(findAnswer(cmdPaused(session, 'x/2hx bytes'), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x201' },
        { kind: 'int', text: '0x403' },
      ]);
      expect(findAnswer(cmdPaused(session, 'x/1wx bytes'), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x4030201' },
      ]);
      expect(findAnswer(cmdPaused(session, 'x/1gx bytes'), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x807060504030201' },
      ]);

      // Sticky defaults: count omitted uses previous format/unit (gx).
      expect(findAnswer(cmdPaused(session, 'x bytes'), 'examine').lines[0]?.values).toEqual([
        { kind: 'int', text: '0x807060504030201' },
      ]);

      // Integer expression is rejected.
      expectErrorCode(cmdPaused(session, 'x/1wx 1234'), 'not_pointer');

      // Past block end returns already-read units + end_of_block error.
      const pastEnd = findAnswer(cmdPaused(session, 'x/4wx bytes'), 'examine');
      expect(pastEnd.lines[0]?.values).toHaveLength(2);
      expect(pastEnd.error?.code).toBe('end_of_block');

      // Capped at 200 units.
      const capped = findAnswer(cmdPaused(session, 'x/250bx big'), 'examine');
      expect(capped.truncated).toBe(true);
      const totalUnits = capped.lines.reduce((acc, line) => acc + line.values.length, 0);
      expect(totalUnits).toBe(200);
    });

    it('supports ptype for expressions, type names, outer-only expansion, enums, unions, functions, and cap', () => {
      const manyFields = Array.from({ length: 205 }, (_, i) => `  int f${i};`).join('\n');
      const code = [
        'typedef struct Inner { int z; } Inner;', // 1
        'typedef struct Outer { Inner in; int v; } Outer;', // 2
        'enum Mode { OFF = 0, ON = 1 };', // 3
        'union Val { int i; double d; };', // 4
        'struct Big {', // 5
        manyFields,
        '};',
        'int sum(int a, int b) { return a + b; }',
        'int main(void) {',
        '  Outer o = {{1}, 2};',
        '  enum Mode m = ON;',
        '  union Val v = {3};',
        '  int r = o.v + m + v.i + sum(1, 2);',
        '  return r;',
        '}',
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break main');
      cmdRunToPause(session, 'run');
      // Advance past declarations so o, m, v are in scope.
      cmdRunToPause(session, 'next 3');

      const ptOuter = findAnswer(cmdPaused(session, 'ptype o'), 'ptype');
      expect(ptOuter.body).toEqual({
        kind: 'struct',
        tag: 'Outer',
        members: [
          { name: 'in', type: 'Inner' }, // outer-only expansion
          { name: 'v', type: 'int' },
        ],
      });

      const ptEnum = findAnswer(cmdPaused(session, 'ptype enum Mode'), 'ptype');
      expect(ptEnum.body).toEqual({
        kind: 'enum',
        tag: 'Mode',
        enumerators: [
          { name: 'OFF', value: '0' },
          { name: 'ON', value: '1' },
        ],
      });

      const ptUnion = findAnswer(cmdPaused(session, 'ptype v'), 'ptype');
      expect(ptUnion.body).toEqual({
        kind: 'union',
        tag: 'Val',
        members: [
          { name: 'i', type: 'int' },
          { name: 'd', type: 'double' },
        ],
      });

      const ptFn = findAnswer(cmdPaused(session, 'ptype sum'), 'ptype');
      expect(ptFn.body).toEqual({
        kind: 'function',
        returnType: 'int',
        params: ['int', 'int'],
      });

      const ptBig = findAnswer(cmdPaused(session, 'ptype struct Big'), 'ptype');
      expect(ptBig.truncated).toBe(true);
      expect(ptBig.body?.kind).toBe('struct');
      if (ptBig.body?.kind === 'struct') {
        expect(ptBig.body.members).toHaveLength(200);
      }
    });

    it('caps backtrace at limits.frames (100) while reporting full total', () => {
      const code = [
        'int rec(int n) {', // 1
        '  if (n == 0)', // 2
        '    return 0;', // 3
        '  return 1 + rec(n - 1);', // 4
        '}', // 5
        'int main(void) {', // 6
        '  return rec(105);', // 7
        '}', // 8
      ].join('\n');
      const session = createLoadedSession(code);
      cmdPaused(session, 'break 3');
      cmdRunToPause(session, 'run');

      const bt = findAnswer(cmdPaused(session, 'backtrace'), 'backtrace');
      expect(bt.frames).toHaveLength(LIMITS.frames);
      expect(bt.total).toBe(107);
    });

    it('supports list default, list -, list <func>, list <start>,<end>, repeat, and 200-char truncation', () => {
      const longComment = `// ${'x'.repeat(250)}`;
      const lines = [
        'int target(void) { return 1; }',
        longComment,
        ...Array.from({ length: 20 }, (_, i) => `  int v${i} = ${i};`),
      ];
      const code = [
        lines[0],
        'int main(void) {',
        ...lines.slice(1),
        '  return target();',
        '}',
      ].join('\n');
      const session = createLoadedSession(code);

      const lRange = findAnswer(cmdPaused(session, 'list 1,5'), 'list');
      expect(lRange.lines.map((l) => l.line)).toEqual([1, 2, 3, 4, 5]);

      const lRepeat = findAnswer(cmdPaused(session, ''), 'list');
      expect(lRepeat.lines).toHaveLength(10);
      expect(lRepeat.lines[0]?.line).toBe(6);

      const lPrev = findAnswer(cmdPaused(session, 'list -'), 'list');
      expect(lPrev.lines.at(-1)?.line).toBe(5);

      const lFunc = findAnswer(cmdPaused(session, 'list target'), 'list');
      expect(lFunc.lines[0]?.line).toBe(1);
      expect(lFunc.lines).toHaveLength(10);
      // Line 3 holds the 253-char comment -> truncated to 200 chars ending in '…'.
      const longLine = lFunc.lines.find((l) => l.line === 3);
      expect(longLine?.text.length).toBe(LIMITS.text);
      expect(longLine?.text.endsWith('…')).toBe(true);
    });

    it('supports help for all topics, specific command, and alias', () => {
      const session = createLoadedSession('int main(void) { return 0; }');
      const all = findAnswer(cmdPaused(session, 'help'), 'help');
      expect(all.topics).toContain('run');
      expect(all.topics).toContain('backtrace');
      expect(all.topics?.length).toBe(24);

      expect(findAnswer(cmdPaused(session, 'help print'), 'help').topic).toBe('print');
      expect(findAnswer(cmdPaused(session, 'help bt'), 'help').topic).toBe('backtrace');
    });

    it('incurs zero step cost for debugging commands', () => {
      const code = [
        'int main(void) {', // 1
        '  int sum = 0;', // 2
        '  for (int i = 0; i < 100; i++) {', // 3
        '    sum += i;', // 4
        '  }', // 5
        '  return sum;', // 6
        '}', // 7
      ].join('\n');
      const stepLimits: Readonly<Limits> = { ...LIMITS, steps: 600 };

      // Baseline: straight Run hits limit.steps.
      const run = new Run({ files: [{ name: 'main.c', text: code }], limits: stepLimits });
      let runState = run.advance(100_000);
      while (runState.state === 'running') runState = run.advance(100_000);
      expect(runState.state).toBe('ended');
      const baselineEnd = (runState as Extract<typeof runState, { state: 'ended' }>).end;
      expect(baselineEnd.reason).toBe('diagnostic');
      expect(baselineEnd.reason === 'diagnostic' ? baselineEnd.diagnostic.code : undefined).toBe(
        'limit.steps',
      );

      // DebugSession: pause on line 4 and run lots of inspection commands, then continue.
      const session = createLoadedSession(code, stepLimits);
      cmdPaused(session, 'break 4');
      cmdRunToPause(session, 'run');
      for (let k = 0; k < 20; k++) {
        cmdPaused(session, 'print sum + i');
        cmdPaused(session, 'info locals');
        cmdPaused(session, 'backtrace');
        cmdPaused(session, 'ptype sum');
        cmdPaused(session, 'x/1wx &sum');
      }
      cmdPaused(session, 'display sum');
      cmdPaused(session, 'watch i');

      // Remove breakpoint and watchpoint so it runs directly to limit.steps.
      cmdPaused(session, 'delete');
      const stop = cmdRunToPause(session, 'continue', 100_000);
      const dbgDiag = findAnswer(stop.answers, 'diagnostic').diagnostic;
      expect(dbgDiag.code).toBe('limit.steps');
      expect(dbgDiag.range).toEqual(
        baselineEnd.reason === 'diagnostic' ? baselineEnd.diagnostic.range : undefined,
      );
    });

    it('steps over a multi-statement function-like macro as its invoking line', () => {
      const source = [
        '#define BUMP_TWICE(v) do { (v) += 1; (v) += 2; } while (0)',
        'int main(void) {',
        '  int x = 10;',
        '  BUMP_TWICE(x);',
        '  return x;',
        '}',
      ].join('\n');

      for (const stepCmd of ['next', 'step']) {
        const session = createLoadedSession(source);
        cmdRunToPause(session, 'start');
        const first = cmdRunToPause(session, stepCmd);
        expect(first.location?.start.line).toBe(4);
        const second = cmdRunToPause(session, stepCmd);
        expect(second.location?.start.line).toBe(5);
        const printed = cmdPaused(session, 'print x');
        expect(findAnswer(printed, 'value').value).toMatchObject({
          kind: 'int',
          text: '13',
        });
      }
    });
  });

  describe('multi-file debugging (0.9)', () => {
    it('defaults to the file defining main before run and supports file:line / file:func / list', () => {
      const files = [
        {
          name: 'shared.h',
          text: [
            '#ifndef SHARED_H',
            '#define SHARED_H',
            'extern int ext_total;',
            'extern int ext_arr[];',
            'int compute(int v);',
            '#endif',
          ].join('\n'),
        },
        {
          name: 'my-mod.c',
          text: [
            '#include "shared.h"',
            '#include <stddef.h>',
            '#define TAG 20',
            'typedef long Num;',
            'struct Box { int a; int b; };',
            'int ext_total = 5;',
            'int ext_arr[3] = { 10, 20, 30 };',
            'static int secret = 100;',
            'static int helper(int x) {',
            '  int y = x + secret;',
            '  return y;',
            '}',
            'int compute(int v) {',
            '  Num doubled = v * 2;',
            '  struct Box b = { .a = 1, .b = 2 };',
            '  int res = helper((int)doubled + b.b + TAG);',
            '  return res;',
            '}',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            '#include "shared.h"',
            '#define TAG 7',
            'typedef int Num;',
            'static int secret = 1;',
            'static int helper(int x) {',
            '  int y = x + secret;',
            '  return y;',
            '}',
            'int main(void) {',
            '  extern int ext_total;',
            '  int a = helper(TAG);',
            '  int b = compute(a);',
            '  return b + ext_total + ext_arr[1];',
            '}',
          ].join('\n'),
        },
      ];

      const session = createLoadedSession(files);
      // Before run, default file is main.c (defines main), even though shared.h and my-mod.c are earlier.
      const listedMain = findAnswer(cmdPaused(session, 'list 1,3'), 'list');
      expect(listedMain.lines[0]?.text).toBe('#include "shared.h"');
      expect(listedMain.lines[1]?.text).toBe('#define TAG 7');

      const listedHeader = findAnswer(cmdPaused(session, 'list shared.h:1,5'), 'list');
      expect(listedHeader.lines[2]?.text).toBe('extern int ext_total;');

      // `ptype` on file-scoped symbol works before run.
      const prePtype = findAnswer(cmdPaused(session, "ptype 'my-mod.c'::secret"), 'ptype');
      expect(prePtype.typeText).toBe('int');

      // Current file (`main.c`) has its own `static helper`, so `break helper` / `list helper` prefer it;
      // `file.c:func` selects a specific file's `static` function.
      const bpDefaultHelper = findAnswer(cmdPaused(session, 'break helper'), 'breakpoint_set');
      expect(bpDefaultHelper.range?.file).toBe('main.c');
      expect(bpDefaultHelper.range?.start.line).toBe(6);
      const listDefaultHelper = findAnswer(cmdPaused(session, 'list helper'), 'list');
      expect(listDefaultHelper.lines.some((l) => l.text.includes('x + secret'))).toBe(true);
      cmdPaused(session, 'delete 1');

      const bpModHelper = findAnswer(
        cmdPaused(session, "break 'my-mod.c':helper"),
        'breakpoint_set',
      );
      expect(bpModHelper.range?.file).toBe('my-mod.c');
      expect(bpModHelper.range?.start.line).toBe(10);

      const bpMainHelper = findAnswer(cmdPaused(session, 'break main.c:helper'), 'breakpoint_set');
      expect(bpMainHelper.range?.file).toBe('main.c');
      expect(bpMainHelper.range?.start.line).toBe(6);

      // `start` pauses at main.c:11.
      const startStop = cmdRunToPause(session, 'start');
      expect(startStop.location?.file).toBe('main.c');
      expect(startStop.location?.start.line).toBe(11);

      // `info locals` skips block-scope `extern int ext_total;`.
      const localsMain = findAnswer(cmdPaused(session, 'info locals'), 'locals');
      expect(localsMain.entries.map((e) => e.name)).not.toContain('ext_total');

      // Per-TU macros, typedefs, and offsetof isolation in main.c.
      expect(findAnswer(cmdPaused(session, 'print TAG'), 'value').value).toEqual({
        kind: 'int',
        text: '7',
      });
      expect(findAnswer(cmdPaused(session, 'ptype Num'), 'ptype').typeText).toBe('int');
      expectErrorCode(cmdPaused(session, 'print offsetof(struct Box, b)'), 'syntax_error');
      // Incomplete `extern int ext_arr[];` resolves to completed int[3] type.
      expect(findAnswer(cmdPaused(session, 'print ext_arr[2]'), 'value').value).toEqual({
        kind: 'int',
        text: '30',
      });
      // Quoted file-scope lookup and error cases.
      expect(findAnswer(cmdPaused(session, "print 'my-mod.c'::secret"), 'value').value).toEqual({
        kind: 'int',
        text: '100',
      });
      expectErrorCode(cmdPaused(session, "print 'missing.c'::secret"), 'no_source_line');
      expectErrorCode(cmdPaused(session, "print 'my-mod.c'::nope"), 'unknown_symbol');

      // `continue` hits main.c:helper first; advance past `int y = ...;` so `helper::y` is in scope.
      const hitMainHelper = cmdRunToPause(session, 'continue');
      expect(hitMainHelper.location?.file).toBe('main.c');
      cmdRunToPause(session, 'next');
      expect(findAnswer(cmdPaused(session, 'print helper::y'), 'value').value).toEqual({
        kind: 'int',
        text: '8',
      });

      // Set a watchpoint on `secret` while in main.c, and verify it rebinds to main.c's `secret` across run.
      cmdPaused(session, 'watch secret');

      // `continue` hits my-mod.c:helper.
      const hitModHelper = cmdRunToPause(session, 'continue');
      expect(hitModHelper.location?.file).toBe('my-mod.c');
      expect(hitModHelper.location?.start.line).toBe(10);
      cmdRunToPause(session, 'next');

      // In my-mod.c, macros/typedefs/offsetof switch to my-mod.c's TU.
      expect(findAnswer(cmdPaused(session, 'print TAG'), 'value').value).toEqual({
        kind: 'int',
        text: '20',
      });
      expect(findAnswer(cmdPaused(session, 'ptype Num'), 'ptype').typeText).toBe('long');
      expect(
        findAnswer(cmdPaused(session, 'print offsetof(struct Box, b)'), 'value').value,
      ).toEqual({ kind: 'int', text: '4' });
      expect(findAnswer(cmdPaused(session, 'print secret'), 'value').value).toEqual({
        kind: 'int',
        text: '100',
      });
      expect(findAnswer(cmdPaused(session, 'print main.c::secret'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print helper::y'), 'value').value).toEqual({
        kind: 'int',
        text: '138',
      });

      // `set var`, `x`, and `backtrace` across files.
      cmdPaused(session, 'set var main.c::secret = 9');
      expect(findAnswer(cmdPaused(session, 'print main.c::secret'), 'value').value).toEqual({
        kind: 'int',
        text: '9',
      });
      const mem = findAnswer(cmdPaused(session, "x/1dw &'my-mod.c'::secret"), 'examine');
      expect(mem.lines[0]?.values[0]).toEqual({ kind: 'int', text: '100' });

      const bt = findAnswer(cmdPaused(session, 'backtrace'), 'backtrace');
      expect(bt.frames.map((f) => [f.function, f.range?.file])).toEqual([
        ['helper', 'my-mod.c'],
        ['compute', 'my-mod.c'],
        ['main', 'main.c'],
      ]);

      // `up` switches frame to compute (my-mod.c), `up` again switches to main (main.c) and restores main.c scope.
      cmdPaused(session, 'up 2');
      expect(findAnswer(cmdPaused(session, 'print TAG'), 'value').value).toEqual({
        kind: 'int',
        text: '7',
      });
      expect(findAnswer(cmdPaused(session, 'ptype Num'), 'ptype').typeText).toBe('int');
      expect(findAnswer(cmdPaused(session, 'print secret'), 'value').value).toEqual({
        kind: 'int',
        text: '9',
      });

      // `finish` from my-mod.c:helper returns to compute.
      cmdPaused(session, 'down 2');
      const finished = cmdRunToPause(session, 'finish');
      expect(finished.location?.file).toBe('my-mod.c');
      expect(finished.location?.start.line).toBe(16);
    });

    it('rebinds file-scope static watchpoints to their original TU across runs', () => {
      const files = [
        {
          name: 'other.c',
          text: [
            'static int count = 10;',
            'int bump_other(void) {',
            '  count += 1;',
            '  return count;',
            '}',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            'extern int bump_other(void);',
            'static int count = 1;',
            'int main(void) {',
            '  bump_other();',
            '  count = 5;',
            '  return count;',
            '}',
          ].join('\n'),
        },
      ];
      const session = createLoadedSession(files);
      cmdPaused(session, 'break other.c:bump_other');
      cmdRunToPause(session, 'run');
      // Watch `other.c`'s `count` while paused inside `other.c`.
      cmdPaused(session, 'watch count');
      // Re-run: watchpoint must rebind to `other.c::count` (10 -> 11), not `main.c::count`.
      cmdPaused(session, 'delete 1');
      cmdRunToPause(session, 'start');
      const wpHit = cmdRunToPause(session, 'continue');
      expect(wpHit.location?.file).toBe('other.c');
      const hit = findAnswer(wpHit.answers, 'watchpoint_hit');
      expect(hit.oldValue).toEqual({ kind: 'int', text: '10' });
      expect(hit.newValue).toEqual({ kind: 'int', text: '11' });
    });

    it('prefers external function over static when names collide and steps across files', () => {
      const files = [
        {
          name: 'a.c',
          text: [
            'static int shared_fn(void) { return 1; }',
            'extern int helper(void);',
            'int main(void) {',
            '  int x = shared_fn();',
            '  int y = helper();',
            '  return x + y;',
            '}',
          ].join('\n'),
        },
        {
          name: 'b.c',
          text: [
            'int shared_fn(void) { return 2; }',
            'int helper(void) {',
            '  return shared_fn();',
            '}',
          ].join('\n'),
        },
      ];

      const session = createLoadedSession(files);
      const bp = findAnswer(cmdPaused(session, 'break shared_fn'), 'breakpoint_set');
      expect(bp.range?.file).toBe('b.c');

      const started = cmdRunToPause(session, 'start');
      expect(started.location?.file).toBe('a.c');
      const stepped = cmdRunToPause(session, 'step');
      expect(stepped.location?.file).toBe('a.c');
      expect(stepped.location?.start.line).toBe(1);
      const backToMain = cmdRunToPause(session, 'finish');
      expect(backToMain.location?.file).toBe('a.c');
      expect(backToMain.location?.start.line).toBe(4);
      const toY = cmdRunToPause(session, 'next');
      expect(toY.location?.start.line).toBe(5);
      const intoHelper = cmdRunToPause(session, 'step');
      expect(intoHelper.location?.file).toBe('b.c');
      expect(intoHelper.location?.start.line).toBe(3);

      // `shared_fn` breakpoint targets b.c's external definition, not a.c's static one.
      const hitExt = cmdRunToPause(session, 'continue');
      expect(hitExt.location?.file).toBe('b.c');
      expect(findAnswer(hitExt.answers, 'breakpoint_hit').frame.range?.file).toBe('b.c');
    });

    it('resolves file-scope declarations from included headers regardless of line numbers', () => {
      const files = [
        {
          name: 'defs.h',
          text: [
            '// 1',
            '// 2',
            '// 3',
            '// 4',
            '// 5',
            'typedef int MyInt;',
            'struct S { MyInt v; };',
            'extern int g_hdr;',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            '#include "defs.h"',
            'int g_hdr = 42;',
            'int main(void) {',
            '  struct S s = { .v = g_hdr };',
            '  return s.v;',
            '}',
          ].join('\n'),
        },
      ];

      const session = createLoadedSession(files);
      cmdRunToPause(session, 'start');
      // main.c line 4 is numerically < defs.h lines 6-8, yet header declarations must still resolve.
      expect(findAnswer(cmdPaused(session, 'print g_hdr'), 'value').value).toEqual({
        kind: 'int',
        text: '42',
      });
      expect(findAnswer(cmdPaused(session, 'ptype MyInt'), 'ptype').typeText).toBe('int');
      expect(findAnswer(cmdPaused(session, 'ptype struct S'), 'ptype').typeText).toBe('struct S');
    });

    it('resolves break/list on .h lines and handles missing header/source lines', () => {
      const files = [
        {
          name: 'helper.h',
          text: [
            '#ifndef HELPER_H',
            '#define HELPER_H',
            'static int inline_add(int a, int b) {',
            '  return a + b;',
            '}',
            '#endif',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: ['#include "helper.h"', 'int main(void) {', '  return inline_add(2, 3);', '}'].join(
            '\n',
          ),
        },
      ];
      const session = createLoadedSession(files);
      const bp = findAnswer(cmdPaused(session, 'break helper.h:4'), 'breakpoint_set');
      expect(bp.range?.file).toBe('helper.h');
      expect(bp.range?.start.line).toBe(4);
      const hit = cmdRunToPause(session, 'run');
      expect(hit.location?.file).toBe('helper.h');
      expect(hit.location?.start.line).toBe(4);
      expectErrorCode(cmdPaused(session, 'break main.c:999'), 'no_source_line');
    });

    it('reports ambiguous_function when a static function exists in multiple other files', () => {
      const files = [
        {
          name: 'a.c',
          text: [
            'static int dup(void) {',
            '  int v = 1;',
            '  return v;',
            '}',
            'int call_a(void) { return dup(); }',
          ].join('\n'),
        },
        {
          name: 'b.c',
          text: [
            'static int dup(void) {',
            '  int v = 2;',
            '  return v;',
            '}',
            'int call_b(void) { return dup(); }',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            'extern int call_a(void);',
            'extern int call_b(void);',
            'int main(void) { return call_a() + call_b(); }',
          ].join('\n'),
        },
      ];
      const session = createLoadedSession(files);
      expectErrorCode(cmdPaused(session, 'break dup'), 'ambiguous_function');
      expectErrorCode(cmdPaused(session, 'list dup'), 'ambiguous_function');
      cmdRunToPause(session, 'start');
      expectErrorCode(cmdPaused(session, 'print dup::v'), 'ambiguous_function');
      const bpA = findAnswer(cmdPaused(session, 'break a.c:dup'), 'breakpoint_set');
      expect(bpA.range?.file).toBe('a.c');
      const bpB = findAnswer(cmdPaused(session, 'break b.c:dup'), 'breakpoint_set');
      expect(bpB.range?.file).toBe('b.c');
      // Stepping into a.c:dup and past `int v = 1;` resolves `dup::v` to a.c's `dup`.
      cmdRunToPause(session, 'continue');
      cmdRunToPause(session, 'next');
      expect(findAnswer(cmdPaused(session, 'print dup::v'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
    });

    it('keeps pruned unused extern variables from colliding with argv', () => {
      const code = [
        'extern int ghost;',
        'int main(int argc, char *argv[]) {',
        '  (void)argc;',
        '  return argv[0] != 0 ? 0 : 1;',
        '}',
      ].join('\n');
      const session = createLoadedSession(code);
      cmdRunToPause(session, 'start');

      const before = findAnswer(cmdPaused(session, 'print argv[0]'), 'value');
      expect(before.value.kind).toBe('pointer');
      expectErrorCode(cmdPaused(session, 'print ghost'), 'not_in_scope');
      expectErrorCode(cmdPaused(session, 'set var ghost = 0'), 'not_in_scope');
      const after = findAnswer(cmdPaused(session, 'print argv[0]'), 'value');
      expect(after.value).toEqual(before.value);
    });

    it('bounds macro expansion in print and ptype with the step budget', () => {
      const defs = ['#define S1(x) #x', '#define S(x) S1(x)', '#define B0 a'];
      for (let i = 1; i <= 24; i++) {
        defs.push(`#define B${i} B${i - 1} B${i - 1}`);
      }
      defs.push('int main(void) { int x = 1; return x; }');
      const session = createLoadedSession(defs.join('\n'), { ...LIMITS, steps: 20_000 });
      cmdRunToPause(session, 'start');

      const printErr = findAnswer(cmdPaused(session, 'print S(B24)'), 'error');
      expect(printErr.error.diagnostic?.code).toBe('limit.steps');
      const ptypeErr = findAnswer(cmdPaused(session, 'ptype S(B24)'), 'error');
      expect(ptypeErr.error.diagnostic?.code).toBe('limit.steps');

      // Program still runs cleanly because debugger expansion uses a fresh budget.
      const end = cmdRunToPause(session, 'continue');
      expect(findAnswer(end.answers, 'program_exited').status).toBe(1);
    });

    it('supports cross-TU compatible struct pointer ops and rejects incompatible record ternaries', () => {
      const files = [
        {
          name: 'a.c',
          text: [
            'struct Box { int v; };',
            'struct Box ba[2] = { { 10 }, { 20 } };',
            'extern int touch(void);',
            'int main(void) {',
            '  int r = touch();',
            '  return r;',
            '}',
          ].join('\n'),
        },
        {
          name: 'b.c',
          text: [
            'struct Box { int v; };',
            'struct Other { double d; };',
            'static struct Box bb = { 30 };',
            'static struct Other other = { 1.5 };',
            'static struct Box *pb = &bb;',
            'int touch(void) { return pb->v + (int)other.d; }',
          ].join('\n'),
        },
      ];
      const session = createLoadedSession(files);
      cmdRunToPause(session, 'start');

      expect(
        findAnswer(cmdPaused(session, 'print &a.c::ba[0] == &b.c::bb'), 'value').value,
      ).toEqual({
        kind: 'int',
        text: '0',
      });
      const rel = findAnswer(cmdPaused(session, 'print &a.c::ba[0] < &b.c::bb'), 'value');
      expect(rel.value.kind).toBe('int');
      cmdPaused(session, 'set var b.c::pb = &a.c::ba[1]');
      expect(findAnswer(cmdPaused(session, 'print b.c::pb - &a.c::ba[0]'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(
        findAnswer(cmdPaused(session, 'print (1 ? &a.c::ba[0] : &b.c::bb)->v'), 'value').value,
      ).toEqual({
        kind: 'int',
        text: '10',
      });
      expectErrorCode(cmdPaused(session, 'ptype 1 ? a.c::ba[0] : b.c::other'), 'type_error');
    });

    it('supports quoted file names in list ranges', () => {
      const files = [
        { name: 'helper.c', text: 'int helper(void) {\n  return 7;\n}\n' },
        {
          name: 'main.c',
          text: 'extern int helper(void);\nint main(void) {\n  return helper();\n}\n',
        },
      ];
      const session = createLoadedSession(files);
      const listing = findAnswer(cmdPaused(session, "list 'helper.c':1,2"), 'list');
      expect(listing.lines.map((line) => line.line)).toEqual([1, 2]);
      expect(listing.lines[0]?.text).toBe('int helper(void) {');
    });

    it('prints, inspects, evaluates, watches, and sets function pointers', () => {
      const files = [
        {
          name: 'helper.c',
          text: [
            'int add(int a, int b) { return a + b; }',
            'int sub(int a, int b) { return a - b; }',
            'static int secret(int a, int b) { return a * b; }',
            'int (*get_secret(void))(int, int) { return secret; }',
          ].join('\n'),
        },
        {
          name: 'main.c',
          text: [
            '#include <stdio.h>',
            '#include <string.h>',
            'typedef int MyInt;',
            'typedef MyInt (*BinOp)(MyInt, MyInt);',
            'extern int add(int, int);',
            'extern int sub(int, int);',
            'extern BinOp get_secret(void);',
            'int apply(BinOp fn, int x, int y) {',
            '  return fn(x, y);',
            '}',
            'void take_void(void) {}',
            'int main(void) {',
            '  BinOp fp = add;',
            '  BinOp null_fp = NULL;',
            '  size_t (*len_fn)(const char *) = strlen;',
            '  BinOp sec = get_secret();',
            '  BinOp bad = add;',
            '  ((unsigned char *)&bad)[0] = 0;',
            '  void *vp = 0;',
            '  int r = apply(fp, 6, 2);',
            '  fp = sub;',
            '  return r + (int)len_fn("hi") + sec(2, 3) + (null_fp == NULL) + (bad != NULL) + (vp == NULL);',
            '}',
          ].join('\n'),
        },
      ];
      const session = createLoadedSession(files);
      cmdPaused(session, 'break 20');
      cmdRunToPause(session, 'run');

      const pFp = findAnswer(cmdPaused(session, 'print fp'), 'value');
      expect(pFp.value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: expect.stringMatching(/^0x2000[0-9a-f]{2}$/),
        fn: 'add',
      });
      expect(pFp.value.kind === 'pointer' ? pFp.value.null : undefined).toBeUndefined();

      const pAdd = findAnswer(cmdPaused(session, 'print add'), 'value');
      const pAddrAdd = findAnswer(cmdPaused(session, 'print &add'), 'value');
      const pDerefFp = findAnswer(cmdPaused(session, 'print *fp'), 'value');
      const pDeref2 = findAnswer(cmdPaused(session, 'print **fp'), 'value');
      const pAddrDeref = findAnswer(cmdPaused(session, 'print &*fp'), 'value');
      const pHist = findAnswer(cmdPaused(session, 'print $1'), 'value');
      expect(pAdd.value.kind).toBe('pointer');
      expect(pAdd.value).toEqual({
        kind: 'pointer',
        type: 'int (*)(int, int)',
        address: pFp.value.kind === 'pointer' ? pFp.value.address : '',
        fn: 'add',
      });
      const expectedDerefFp = {
        kind: 'pointer',
        type: 'MyInt (*)(MyInt, MyInt)',
        address: pFp.value.kind === 'pointer' ? pFp.value.address : '',
        fn: 'add',
      };
      expect(pAddrAdd.value).toEqual(pAdd.value);
      expect(pDerefFp.value).toEqual(expectedDerefFp);
      expect(pDeref2.value).toEqual(expectedDerefFp);
      expect(pAddrDeref.value).toEqual(expectedDerefFp);
      expect(pHist.value).toEqual(pFp.value);

      const pSec = findAnswer(cmdPaused(session, 'print sec'), 'value');
      expect(pSec.value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: expect.stringMatching(/^0x2000[0-9a-f]{2}$/),
        fn: 'secret',
      });
      expect(findAnswer(cmdPaused(session, 'print helper.c::secret'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'int (*)(int, int)',
        address: pSec.value.kind === 'pointer' ? pSec.value.address : '',
        fn: 'secret',
      });

      const pLib = findAnswer(cmdPaused(session, 'print len_fn'), 'value');
      expect(pLib.value).toEqual({
        kind: 'pointer',
        type: 'size_t (*)(const char *)',
        address: expect.stringMatching(/^0x2000[0-9a-f]{2}$/),
        fn: 'strlen',
      });

      const pNull = findAnswer(cmdPaused(session, 'print null_fp'), 'value');
      expect(pNull.value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: '0x0',
        null: true,
      });

      const pBad = findAnswer(cmdPaused(session, 'print bad'), 'value');
      expect(pBad.value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: expect.stringMatching(/^0x2000[0-9a-f]{2}$/),
        invalid: true,
      });
      expect(pBad.value.kind === 'pointer' ? pBad.value.fn : undefined).toBeUndefined();

      expect(findAnswer(cmdPaused(session, 'print fp == add'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print fp == &add'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print fp != NULL'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print null_fp == NULL'), 'value').value).toEqual({
        kind: 'int',
        text: '1',
      });
      expect(findAnswer(cmdPaused(session, 'print (int (*)(int))NULL'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'int (*)(int)',
        address: '0x0',
        null: true,
      });
      expect(findAnswer(cmdPaused(session, 'print (void (*)(void))fp'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'void (*)(void)',
        address: pFp.value.kind === 'pointer' ? pFp.value.address : '',
        fn: 'add',
      });
      expect(
        findAnswer(cmdPaused(session, 'print (int (*)(int))fp == (int (*)(int))add'), 'value')
          .value,
      ).toEqual({ kind: 'int', text: '1' });
      expect(findAnswer(cmdPaused(session, 'print 1 ? fp : NULL'), 'value').value).toEqual(
        pFp.value,
      );
      expect(findAnswer(cmdPaused(session, 'print sizeof(fp)'), 'value').value).toEqual({
        kind: 'int',
        text: '8',
      });
      expect(findAnswer(cmdPaused(session, 'print sizeof(&add)'), 'value').value).toEqual({
        kind: 'int',
        text: '8',
      });
      expectErrorCode(cmdPaused(session, 'print sizeof(add)'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print sizeof(*fp)'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print (void *)fp'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print (int (*)(int, int))vp'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print fp + 1'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print fp < sec'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print fp == vp'), 'type_error');
      expectErrorCode(cmdPaused(session, 'print fp(1, 2)'), 'call_unsupported');
      expectErrorCode(cmdPaused(session, 'print printf'), 'type_error');
      expect(findAnswer(cmdPaused(session, 'x fp'), 'examine').error?.code).toBe(
        'memory_invalid_pointer',
      );
      expect(findAnswer(cmdPaused(session, 'x &add'), 'examine').error?.code).toBe(
        'memory_invalid_pointer',
      );
      expect(findAnswer(cmdPaused(session, 'x add'), 'examine').error?.code).toBe(
        'memory_invalid_pointer',
      );

      // ptype expands outer typedef while keeping inner typedef names.
      expect(findAnswer(cmdPaused(session, 'ptype BinOp'), 'ptype').typeText).toBe(
        'MyInt (*)(MyInt, MyInt)',
      );
      expect(findAnswer(cmdPaused(session, 'ptype fp'), 'ptype').typeText).toBe(
        'MyInt (*)(MyInt, MyInt)',
      );
      expect(findAnswer(cmdPaused(session, 'ptype *fp'), 'ptype').body).toEqual({
        kind: 'function',
        returnType: 'MyInt',
        params: ['MyInt', 'MyInt'],
      });
      expect(findAnswer(cmdPaused(session, 'ptype int (*)(int, int)'), 'ptype').typeText).toBe(
        'int (*)(int, int)',
      );

      // info locals and display show function pointer entries.
      const locals = findAnswer(cmdPaused(session, 'info locals'), 'locals');
      expect(locals.entries.find((e) => e.name === 'fp')?.value).toEqual(pFp.value);
      expect(locals.entries.find((e) => e.name === 'null_fp')?.value).toEqual(pNull.value);
      expect(locals.entries.find((e) => e.name === 'len_fn')?.value).toEqual(pLib.value);
      expect(locals.entries.find((e) => e.name === 'sec')?.value).toEqual(pSec.value);
      expect(locals.entries.find((e) => e.name === 'bad')?.value).toEqual(pBad.value);

      const disp = findAnswer(cmdPaused(session, 'display fp'), 'display_set');
      expect(disp.value).toEqual(pFp.value);

      // Reject incompatible set var assignments, accept valid ones.
      expectErrorCode(cmdPaused(session, 'set var fp = take_void'), 'type_error');
      expectErrorCode(cmdPaused(session, 'set var fp = vp'), 'type_error');
      cmdPaused(session, 'set var fp = helper.c::secret');
      expect(findAnswer(cmdPaused(session, 'print fp'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: pSec.value.kind === 'pointer' ? pSec.value.address : '',
        fn: 'secret',
      });
      cmdPaused(session, 'set var fp = NULL');
      expect(findAnswer(cmdPaused(session, 'print fp'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: '0x0',
        null: true,
      });
      cmdPaused(session, 'set var fp = 0');
      expect(findAnswer(cmdPaused(session, 'print fp'), 'value').value).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: '0x0',
        null: true,
      });
      cmdPaused(session, 'set var fp = add');

      // Watchpoint triggers when line 21 changes fp from add to sub.
      cmdPaused(session, 'watch fp');
      cmdPaused(session, 'break apply');
      const applyStop = cmdRunToPause(session, 'continue');
      const args = findAnswer(cmdPaused(session, 'info args'), 'args');
      expect(args.entries.find((e) => e.name === 'fn')?.value).toEqual(pFp.value);
      expect(findAnswer(applyStop.answers, 'breakpoint_hit').kind).toBe('breakpoint_hit');

      const watchStop = cmdRunToPause(session, 'continue');
      const hit = findAnswer(watchStop.answers, 'watchpoint_hit');
      expect(hit.oldValue).toEqual(pFp.value);
      expect(hit.newValue).toEqual({
        kind: 'pointer',
        type: 'BinOp',
        address: expect.stringMatching(/^0x2000[0-9a-f]{2}$/),
        fn: 'sub',
      });
      // `set var fp = sub` is persisted into execution if changed before apply.
      const session2 = createLoadedSession(files);
      cmdPaused(session2, 'break 20');
      cmdRunToPause(session2, 'run');
      cmdPaused(session2, 'set var fp = sub');
      cmdPaused(session2, 'break 22');
      cmdRunToPause(session2, 'continue');
      expect(findAnswer(cmdPaused(session2, 'print r'), 'value').value).toEqual({
        kind: 'int',
        text: '4',
      });
    });

    it('truncates ptype function-pointer parameter lists at limits.printedElements', () => {
      const code = [
        'typedef int (*Many)(int, int, int, int);',
        'int main(void) { return 0; }',
      ].join('\n');
      const session = createLoadedSession(code, { ...LIMITS, printedElements: 2 });
      const pt = findAnswer(cmdPaused(session, 'ptype Many'), 'ptype');
      expect(pt.typeText).toBe('int (*)(int, int, ...)');
      expect(pt.truncated).toBe(true);
    });
  });
});
