// Engine tests: each `name.c` or folder `name/` here runs through the engine and must end exactly
// as `name.json` says (design/testing.md#engine-tests).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type Diagnostic,
  type LeakReport,
  LIMITS,
  type Limits,
  Run,
  type SourceInput,
} from '../../src';

/** The expected end of a case. `limits` overrides the release's limits for this case only. */
interface Expected {
  limits?: Partial<Limits>;
  input?: string;
  output: string;
  diagnostic?: Diagnostic;
  status?: number;
  leaks?: LeakReport;
}

const SLICE = 10_000;
const dir = import.meta.dirname;
const cases = readdirSync(dir, { withFileTypes: true })
  .filter(
    (entry) =>
      (entry.isFile() && entry.name.endsWith('.c')) ||
      (entry.isDirectory() && !entry.name.startsWith('.')),
  )
  .map((entry) => (entry.isFile() ? entry.name.slice(0, -2) : entry.name))
  .sort();

function loadCaseFiles(name: string): SourceInput[] {
  const folderPath = join(dir, name);
  if (existsSync(folderPath)) {
    const files = readdirSync(folderPath, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    expect(files.length, `${name}/`).toBeGreaterThan(0);
    for (const file of files) {
      expect(file.isFile() && /\.(c|h)$/.test(file.name), `${name}/${file.name}`).toBe(true);
    }
    return files.map((file) => ({
      name: file.name,
      text: readFileSync(join(folderPath, file.name), 'utf8'),
    }));
  }
  return [{ name: 'main.c', text: readFileSync(join(dir, `${name}.c`), 'utf8') }];
}

function runToEnd(
  files: SourceInput[],
  limits: Limits,
  input: string,
): Omit<Expected, 'limits' | 'input'> {
  const run = new Run({ files, limits, input });
  const decoder = new TextDecoder();
  let output = '';
  for (;;) {
    const state = run.advance(SLICE);
    output += decoder.decode(run.takeOutput(), { stream: true });
    if (state.state === 'ended') {
      output += decoder.decode();
      const { end } = state;
      return end.reason === 'exit'
        ? {
            output,
            status: end.status,
            ...(end.leaks !== undefined && { leaks: end.leaks }),
          }
        : { output, diagnostic: end.diagnostic };
    }
  }
}

describe('engine tests', () => {
  it('has cases', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  for (const name of cases) {
    it(name, () => {
      const files = loadCaseFiles(name);
      const { limits, input, ...expected } = JSON.parse(
        readFileSync(join(dir, `${name}.json`), 'utf8'),
      ) as Expected;
      expect(runToEnd(files, { ...LIMITS, ...limits }, input ?? '')).toEqual(expected);
    });
  }
});
