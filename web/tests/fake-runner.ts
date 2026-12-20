import type { RunCallbacks } from '../src/runner';
import type { RunControl } from '../src/useRun';

/** A Runner stand-in: the test plays the Worker's part through the callbacks it keeps. */
export class FakeRunner implements RunControl {
  readonly runs: { files: { name: string; text: string }[]; callbacks: RunCallbacks }[] = [];
  readonly debugs: { files: { name: string; text: string }[]; callbacks: RunCallbacks }[] = [];
  readonly commands: string[] = [];
  readonly inputs: string[] = [];
  endInputs = 0;
  stops = 0;

  run(files: { name: string; text: string }[], callbacks: RunCallbacks): void {
    this.runs.push({ files, callbacks });
  }

  debug(files: { name: string; text: string }[], callbacks: RunCallbacks): void {
    this.debugs.push({ files, callbacks });
  }

  sendCommand(text: string): void {
    this.commands.push(text);
  }

  sendInput(text: string): void {
    this.inputs.push(text);
  }

  endInput(): void {
    this.endInputs++;
  }

  stop(): void {
    this.stops++;
  }

  get last(): RunCallbacks {
    return this.runs.at(-1)?.callbacks as RunCallbacks;
  }

  get lastDebug(): RunCallbacks {
    return this.debugs.at(-1)?.callbacks as RunCallbacks;
  }
}
