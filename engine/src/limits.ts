// Run limits, fixed by the release; the values and their status live in design/limits.md.

export interface Limits {
  /** Step budget, before the run and during it (`limit.steps`). */
  steps: number;
  /** Source size in UTF-8 bytes, all files together (`limit.source`). */
  source: number;
  /** Text length in characters: longer diagnostic string args are cut with `…` (a display cap). */
  text: number;
  /** Nesting depth of expressions, statements and declarators (`limit.nesting`). */
  nesting: number;
  /** Maximum nested `#include` depth (`limit.include_depth`). */
  includeDepth: number;
  /** Static data in bytes: globals, `static` variables and string literals (`limit.static_data`). */
  staticData: number;
  /** Stack size in bytes: a call whose frame does not fit stops the run (`limit.stack`). */
  stack: number;
  /** Heap size in live bytes plus per-block overhead (`malloc` returns `NULL` past it). */
  heap: number;
  /** Fixed overhead per live heap block in bytes. */
  heapOverhead: number;
  /** Output in bytes, the run's total: a write past it stops the run (`limit.output`). */
  output: number;
  /** Stack frames listed in a diagnostic, innermost first; the total counts them all (a display cap). */
  frames: number;
  /** Unfreed heap blocks listed in the leak report (a display cap). */
  leakEntries: number;
  /** Elements, characters, type entries or memory units one debugger command or stop shows (a display cap). */
  printedElements: number;
  /** Maximum boxes drawn per block in the memory view (last box shows remaining count past it). */
  memoryViewBlock: number;
  /** Maximum boxes drawn per snapshot in the memory view. */
  memoryViewSnapshot: number;
}

export const LIMITS: Readonly<Limits> = {
  steps: 50_000_000, // provisional
  source: 256 * 1024, // provisional
  text: 200, // chosen
  nesting: 256, // provisional
  includeDepth: 200, // provisional
  staticData: 16 * 1024 * 1024, // provisional
  stack: 8 * 1024 * 1024, // provisional
  heap: 16 * 1024 * 1024, // provisional
  heapOverhead: 16, // provisional
  frames: 100, // chosen
  leakEntries: 100, // chosen
  printedElements: 200, // chosen
  memoryViewBlock: 10, // chosen display cap
  memoryViewSnapshot: 1024, // provisional
  output: 1024 * 1024, // provisional
};
