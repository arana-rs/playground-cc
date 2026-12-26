// Oracle tests: each `name.c` or folder `name/` here must write the bytes of `name.out` and end
// with the status of `name.status`, which `generate.sh` wrote from GCC builds
// (design/testing.md#oracle-tests).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIMITS, Run, type RunEnd, type SourceInput } from '../../src';

const SLICE = 10_000;
const dir = import.meta.dirname;
const entries = readdirSync(dir, { withFileTypes: true });
const cases = entries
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
    expect(
      files.some((file) => file.name.endsWith('.c')),
      `${name}/ has at least one .c file`,
    ).toBe(true);
    return files.map((file) => ({
      name: file.name,
      text: readFileSync(join(folderPath, file.name), 'utf8'),
    }));
  }
  return [{ name: 'main.c', text: readFileSync(join(dir, `${name}.c`), 'utf8') }];
}

function runToEnd(files: SourceInput[], input: string): { output: Buffer; end: RunEnd } {
  const run = new Run({ files, limits: LIMITS, input });
  const chunks: Uint8Array[] = [];
  for (;;) {
    const state = run.advance(SLICE);
    chunks.push(run.takeOutput());
    if (state.state === 'ended') return { output: Buffer.concat(chunks), end: state.end };
  }
}

describe('oracle tests', () => {
  it('has cases, each with its expected results', () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const name of cases) {
      expect(existsSync(join(dir, `${name}.out`)), `${name}.out`).toBe(true);
      expect(existsSync(join(dir, `${name}.status`)), `${name}.status`).toBe(true);
    }
    // Expected results of a case that is gone would linger unchecked.
    for (const file of readdirSync(dir).filter((name) => /\.(out|status|in)$/.test(name))) {
      expect(cases, file).toContain(file.replace(/\.[a-z]+$/, ''));
    }
  });

  for (const name of cases) {
    it(name, () => {
      const files = loadCaseFiles(name);
      const inputPath = join(dir, `${name}.in`);
      const input = existsSync(inputPath) ? readFileSync(inputPath, 'utf8') : '';
      const first = runToEnd(files, input);
      expect(first.end).toEqual({
        reason: 'exit',
        status: Number(readFileSync(join(dir, `${name}.status`), 'utf8')),
      });
      expect(first.output).toEqual(readFileSync(join(dir, `${name}.out`)));
      // The same program gives the same results on every run (design/README.md#principles).
      const second = runToEnd(files, input);
      expect(second.end).toEqual(first.end);
      expect(second.output).toEqual(first.output);
    }, 15_000);
  }
});
