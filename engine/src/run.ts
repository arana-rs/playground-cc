import { Checker, type Program } from './checker';
import { type Diagnostic, DiagnosticError } from './diagnostic';
import { InputStream } from './input';
import { Interpreter } from './interpreter';
import { Lexer } from './lexer';
import type { Limits } from './limits';
import type { LeakReport } from './memory';
import { Parser } from './parser';
import { type MacroDef, Preprocessor } from './preprocessor';
import { SourceFile, utf8Length } from './source';
import { Steps } from './steps';
import { TokenStream } from './tokens';

export interface SourceInput {
  name: string;
  text: string;
}

export interface RunOptions {
  files: SourceInput[];
  limits: Readonly<Limits>;
  input?: string;
}

/** How a run ended: on its own with an exit status, or with a diagnostic. */
export type RunEnd =
  | { reason: 'exit'; status: number; leaks?: LeakReport }
  | { reason: 'diagnostic'; diagnostic: Diagnostic };

export type RunState =
  | { state: 'running' }
  | { state: 'waiting_input' }
  | { state: 'ended'; end: RunEnd };

export interface CompiledProgram {
  readonly files: SourceFile[];
  readonly program: Program;
  readonly macros: ReadonlyMap<string, MacroDef>;
  readonly macrosByFile: ReadonlyMap<string, ReadonlyMap<string, MacroDef>>;
  readonly steps: Steps;
}

export interface CompilationTask {
  readonly generator: Generator<void, CompiledProgram, void>;
  setPauseAt(pauseAt: number): void;
}

/**
 * Checks source size and runs Lexer -> Preprocessor -> TokenStream -> Parser -> Checker
 * as a pausable generator so `Run` and `DebugSession` share one compilation pipeline.
 */
export function createCompilation(
  files: SourceFile[],
  steps: Steps,
  limits: Readonly<Limits>,
): CompilationTask {
  let parser: Parser | undefined;
  let checker: Checker | undefined;
  let currentPauseAt = 0;

  function* run(): Generator<void, CompiledProgram, void> {
    let size = 0;
    for (const file of files) size += utf8Length(file.text);
    if (size > limits.source) {
      throw new DiagnosticError({ code: 'limit.source', args: { limit: limits.source } });
    }
    const cFiles = files.filter((f) => f.name.endsWith('.c'));
    if (cFiles.length === 0) {
      throw new DiagnosticError({ code: 'name.missing_main', args: {} });
    }
    checker = new Checker([], steps, limits);
    checker.pauseAt = currentPauseAt;
    const macrosByFile = new Map<string, ReadonlyMap<string, MacroDef>>();
    for (const file of cFiles) {
      const lexer = new Lexer(file, steps);
      const preprocessor = new Preprocessor(lexer, steps, {
        nesting: limits.nesting,
        files,
        includeDepth: limits.includeDepth,
      });
      const tokens = new TokenStream(preprocessor, steps);
      parser = new Parser(tokens, steps, limits.nesting);
      parser.pauseAt = currentPauseAt;
      const unit = yield* parser.parse();
      parser = undefined;
      macrosByFile.set(file.name, preprocessor.macros());
      checker.pauseAt = currentPauseAt;
      yield* checker.checkUnit(unit);
    }
    const program = checker.link();
    const firstFile = cFiles[0] as SourceFile;
    return {
      files,
      program,
      macros: macrosByFile.get(firstFile.name) ?? new Map(),
      macrosByFile,
      steps,
    };
  }

  return {
    generator: run(),
    setPauseAt(pauseAt: number): void {
      currentPauseAt = pauseAt;
      if (parser !== undefined) parser.pauseAt = pauseAt;
      if (checker !== undefined) checker.pauseAt = pauseAt;
    },
  };
}

/**
 * One run of a program. The caller advances it in slices of steps; between two calls the run
 * keeps its whole state. An exception thrown by `advance` is a bug in the engine.
 */
export class Run {
  readonly #steps: Steps;
  readonly #files: SourceFile[];
  readonly #limits: Readonly<Limits>;
  readonly #input = new InputStream();
  #compilation: CompilationTask | undefined;
  #interpreter: Interpreter | undefined;
  #end: RunEnd | undefined;

  constructor(options: RunOptions) {
    this.#files = options.files.map((file) => new SourceFile(file.name, file.text));
    this.#limits = options.limits;
    this.#steps = new Steps(options.limits.steps);
    if (options.input !== undefined) {
      this.#input.push(options.input);
      this.#input.close();
    }
  }

  /** Appends text to `stdin` (interactive lines usually end with `\n`). */
  sendInput(text: string): void {
    this.#input.push(text);
  }

  /** Signals end-of-file on `stdin` so further reads return EOF instead of waiting. */
  endInput(): void {
    this.#input.close();
  }

  /** Advances the run by about `maxSteps` steps: one piece of work may take it a little past. */
  advance(maxSteps: number): RunState {
    if (this.#end === undefined) {
      try {
        this.#compilation ??= createCompilation(this.#files, this.#steps, this.#limits);
        const pauseAt = this.#steps.used + maxSteps;
        if (this.#interpreter === undefined) {
          this.#compilation.setPauseAt(pauseAt);
          const translated = this.#compilation.generator.next();
          if (!translated.done) return { state: 'running' };
          this.#interpreter = new Interpreter(
            translated.value.program,
            this.#steps,
            this.#limits,
            this.#input,
          );
        }
        const status = this.#interpreter.advance(pauseAt);
        if (status === undefined) {
          return this.#interpreter.waitingInput ? { state: 'waiting_input' } : { state: 'running' };
        }
        const leaks = this.#interpreter.leaks();
        this.#end = { reason: 'exit', status, ...(leaks !== undefined && { leaks }) };
      } catch (error) {
        if (!(error instanceof DiagnosticError)) throw error;
        this.#end = {
          reason: 'diagnostic',
          diagnostic: cutArgs(error.diagnostic, this.#limits.text),
        };
      }
    }
    return { state: 'ended', end: this.#end };
  }

  /** The program output written since the last call, as bytes. */
  takeOutput(): Uint8Array {
    return this.#interpreter?.takeOutput() ?? new Uint8Array(0);
  }
}

/**
 * The diagnostic with each string arg, and each frame's function name, longer than `length`
 * characters cut to that length, `…` last.
 */
export function cutArgs(diagnostic: Diagnostic, length: number): Diagnostic {
  const cut = (value: string): string => {
    const characters = Array.from(value);
    return characters.length > length ? `${characters.slice(0, length - 1).join('')}…` : value;
  };
  const args = Object.fromEntries(
    Object.entries(diagnostic.args).map(([name, value]) => [
      name,
      typeof value === 'string' ? cut(value) : value,
    ]),
  );
  const { stack } = diagnostic;
  return {
    ...diagnostic,
    args,
    ...(stack && {
      stack: { ...stack, frames: stack.frames.map((f) => ({ ...f, function: cut(f.function) })) },
    }),
  };
}
