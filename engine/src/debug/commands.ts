// Parses gdb-style debugger command lines into structured command objects.
import type { DebugError, ExamineUnit, HelpTopic, PrintFormat } from './types';

export type LocationSpec =
  | { readonly kind: 'line'; readonly line: number; readonly file?: string }
  | { readonly kind: 'function'; readonly name: string; readonly file?: string };

export type ListSpec =
  | { readonly kind: 'default' }
  | { readonly kind: 'prev' }
  | { readonly kind: 'location'; readonly location: LocationSpec }
  | {
      readonly kind: 'range';
      readonly start: number;
      readonly end: number;
      readonly file?: string;
    };

export interface RawExamineSpec {
  readonly count?: number;
  readonly format?: PrintFormat;
  readonly unit?: ExamineUnit;
}

export type ParsedCommand =
  | { readonly kind: 'empty' }
  | { readonly kind: 'run' }
  | { readonly kind: 'start' }
  | { readonly kind: 'continue' }
  | { readonly kind: 'next'; readonly count: number }
  | { readonly kind: 'step'; readonly count: number }
  | { readonly kind: 'finish' }
  | { readonly kind: 'kill' }
  | { readonly kind: 'quit' }
  | { readonly kind: 'break'; readonly location?: LocationSpec }
  | { readonly kind: 'watch'; readonly expr: string }
  | { readonly kind: 'delete'; readonly ids?: readonly number[] }
  | { readonly kind: 'info'; readonly subcommand: 'breakpoints' | 'locals' | 'args' }
  | { readonly kind: 'print'; readonly format?: PrintFormat; readonly expr: string }
  | { readonly kind: 'display'; readonly format?: PrintFormat; readonly expr: string }
  | { readonly kind: 'undisplay'; readonly ids?: readonly number[] }
  | { readonly kind: 'set'; readonly target: string; readonly value: string }
  | { readonly kind: 'x'; readonly spec: RawExamineSpec; readonly expr: string }
  | { readonly kind: 'ptype'; readonly expr: string }
  | { readonly kind: 'backtrace'; readonly count?: number }
  | { readonly kind: 'frame'; readonly index?: number }
  | { readonly kind: 'up'; readonly count: number }
  | { readonly kind: 'down'; readonly count: number }
  | { readonly kind: 'list'; readonly spec: ListSpec }
  | { readonly kind: 'help'; readonly topic?: HelpTopic };

export type ParseCommandResult =
  | { readonly ok: true; readonly command: ParsedCommand }
  | { readonly ok: false; readonly error: DebugError };

export const HELP_TOPICS: readonly HelpTopic[] = [
  'run',
  'start',
  'continue',
  'next',
  'step',
  'finish',
  'kill',
  'quit',
  'break',
  'watch',
  'delete',
  'info',
  'print',
  'display',
  'undisplay',
  'set',
  'x',
  'ptype',
  'backtrace',
  'frame',
  'up',
  'down',
  'list',
  'help',
];

const COMMAND_SET: ReadonlySet<string> = new Set(HELP_TOPICS);

const COMMAND_ALIASES: Readonly<Record<string, HelpTopic>> = {
  b: 'break',
  c: 'continue',
  d: 'delete',
  f: 'frame',
  h: 'help',
  i: 'info',
  k: 'kill',
  l: 'list',
  n: 'next',
  p: 'print',
  q: 'quit',
  r: 'run',
  s: 'step',
  w: 'watch',
  bt: 'backtrace',
  where: 'backtrace',
};

const INFO_SUBCOMMANDS: readonly ('breakpoints' | 'locals' | 'args')[] = [
  'breakpoints',
  'locals',
  'args',
];

const PRINT_FORMATS: ReadonlySet<string> = new Set(['x', 'd', 'u', 'o', 't', 'c', 'a', 'f', 's']);
const EXAMINE_UNITS: ReadonlySet<string> = new Set(['b', 'h', 'w', 'g']);

function fail(
  code: DebugError['code'],
  args: Readonly<Record<string, string | number>> = {},
): ParseCommandResult {
  return { ok: false, error: { code, args } };
}

function cut(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}

function resolveCommand(
  word: string,
  textLimit: number,
): { ok: true; topic: HelpTopic } | { ok: false; error: DebugError } {
  if (COMMAND_SET.has(word)) return { ok: true, topic: word as HelpTopic };
  const alias = COMMAND_ALIASES[word];
  if (alias !== undefined) return { ok: true, topic: alias };
  const matches = HELP_TOPICS.filter((cmd) => cmd.startsWith(word));
  if (matches.length === 1) return { ok: true, topic: matches[0] as HelpTopic };
  if (matches.length > 1) {
    return {
      ok: false,
      error: {
        code: 'ambiguous_command',
        args: { command: cut(word, textLimit), matches: matches.join(', ') },
      },
    };
  }
  return { ok: false, error: { code: 'unknown_command', args: { command: cut(word, textLimit) } } };
}

function resolveInfoSubcommand(
  word: string,
  textLimit: number,
): { ok: true; sub: 'breakpoints' | 'locals' | 'args' } | { ok: false; error: DebugError } {
  const matches = INFO_SUBCOMMANDS.filter((sub) => sub.startsWith(word));
  if (matches.length === 1)
    return { ok: true, sub: matches[0] as 'breakpoints' | 'locals' | 'args' };
  if (matches.length > 1) {
    return {
      ok: false,
      error: {
        code: 'ambiguous_command',
        args: { command: cut(`info ${word}`, textLimit), matches: matches.join(', ') },
      },
    };
  }
  return { ok: false, error: { code: 'unknown_info', args: { name: cut(word, textLimit) } } };
}

function parsePositiveInt(text: string): number | undefined {
  if (!/^[0-9]+$/.test(text)) return undefined;
  const n = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  return n;
}

function parseNonNegativeInt(text: string): number | undefined {
  if (!/^[0-9]+$/.test(text)) return undefined;
  const n = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(n) || n < 0) return undefined;
  return n;
}

function parsePrintFormat(
  raw: string,
  textLimit: number,
): { ok: true; format: PrintFormat } | { ok: false; error: DebugError } {
  if (raw.length === 1 && PRINT_FORMATS.has(raw)) {
    return { ok: true, format: raw as PrintFormat };
  }
  return { ok: false, error: { code: 'invalid_format', args: { format: cut(raw, textLimit) } } };
}

function parseExamineSpec(
  raw: string,
  textLimit: number,
): { ok: true; spec: RawExamineSpec } | { ok: false; error: DebugError } {
  if (raw.length === 0)
    return { ok: false, error: { code: 'invalid_format', args: { format: '' } } };
  let i = 0;
  let count: number | undefined;
  const startDigits = i;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === undefined || ch < '0' || ch > '9') break;
    i++;
  }
  if (i > startDigits) {
    const parsed = parsePositiveInt(raw.slice(startDigits, i));
    if (parsed === undefined) {
      return {
        ok: false,
        error: {
          code: 'invalid_count',
          args: { count: cut(raw.slice(startDigits, i), textLimit) },
        },
      };
    }
    count = parsed;
  }
  let format: PrintFormat | undefined;
  let unit: ExamineUnit | undefined;
  for (; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (PRINT_FORMATS.has(ch)) {
      format = ch as PrintFormat;
    } else if (EXAMINE_UNITS.has(ch)) {
      unit = ch as ExamineUnit;
    } else {
      return { ok: false, error: { code: 'invalid_format', args: { format: cut(ch, textLimit) } } };
    }
  }
  return {
    ok: true,
    spec: {
      ...(count !== undefined && { count }),
      ...(format !== undefined && { format }),
      ...(unit !== undefined && { unit }),
    },
  };
}

function unquoteFile(raw: string): string {
  return raw.length > 2 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw;
}

function parseLocation(
  arg: string,
  textLimit: number,
): { ok: true; location: LocationSpec } | { ok: false; error: DebugError } {
  const lineOnly = parsePositiveInt(arg);
  if (lineOnly !== undefined) return { ok: true, location: { kind: 'line', line: lineOnly } };

  const colon = arg.lastIndexOf(':');
  if (colon > 0) {
    const file = unquoteFile(arg.slice(0, colon).trim());
    const target = arg.slice(colon + 1).trim();
    const line = parsePositiveInt(target);
    if (file.length > 0 && line !== undefined) {
      return { ok: true, location: { kind: 'line', line, file } };
    }
    if (file.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) {
      return { ok: true, location: { kind: 'function', name: target, file } };
    }
  }

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg)) {
    return { ok: true, location: { kind: 'function', name: arg } };
  }

  return {
    ok: false,
    error: { code: 'invalid_argument', args: { argument: cut(arg, textLimit) } },
  };
}

function parseIdList(
  rest: string,
  textLimit: number,
): { ok: true; ids?: readonly number[] } | { ok: false; error: DebugError } {
  if (rest.length === 0) return { ok: true };
  const parts = rest.split(/\s+/);
  const ids: number[] = [];
  for (const part of parts) {
    const id = parsePositiveInt(part);
    if (id === undefined) {
      return {
        ok: false,
        error: { code: 'invalid_argument', args: { argument: cut(part, textLimit) } },
      };
    }
    ids.push(id);
  }
  return { ok: true, ids };
}

function findTopLevelEquals(text: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== undefined) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth--;
      continue;
    }
    if (depth === 0 && ch === '=') {
      const prev = i > 0 ? text[i - 1] : '';
      const next = i + 1 < text.length ? text[i + 1] : '';
      if (prev === '!' || prev === '<' || prev === '>' || prev === '=') continue;
      if (next === '=') {
        i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Splits the command word and optional `/fmt` modifier from the argument string. */
function splitHead(trimmed: string): { word: string; fmt?: string; rest: string } {
  let i = 0;
  while (i < trimmed.length && !/\s/.test(trimmed[i] as string) && trimmed[i] !== '/') i++;
  const word = trimmed.slice(0, i);
  let rest = trimmed.slice(i);
  if (rest.startsWith('/')) {
    let j = 1;
    while (j < rest.length && !/\s/.test(rest[j] as string)) j++;
    return { word, fmt: rest.slice(1, j), rest: rest.slice(j).trim() };
  }
  rest = rest.trim();
  if (
    rest.startsWith('/') &&
    (word === 'p' ||
      word === 'x' ||
      (word.length >= 2 && ('print'.startsWith(word) || 'display'.startsWith(word))))
  ) {
    let j = 1;
    while (j < rest.length && !/\s/.test(rest[j] as string)) j++;
    return { word, fmt: rest.slice(1, j), rest: rest.slice(j).trim() };
  }
  return { word, rest };
}

export function parseCommand(rawLine: string, textLimit: number): ParseCommandResult {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return { ok: true, command: { kind: 'empty' } };

  const { word, fmt, rest } = splitHead(trimmed);
  const resolved = resolveCommand(word, textLimit);
  if (!resolved.ok) return resolved;
  const cmd = resolved.topic;

  if (fmt !== undefined && cmd !== 'print' && cmd !== 'display' && cmd !== 'x') {
    return fail('invalid_format', { format: cut(fmt, textLimit) });
  }

  switch (cmd) {
    case 'run':
    case 'start':
    case 'continue':
    case 'finish':
    case 'kill':
    case 'quit':
      if (rest.length > 0) return fail('invalid_argument', { argument: cut(rest, textLimit) });
      return { ok: true, command: { kind: cmd } };

    case 'next':
    case 'step': {
      if (rest.length === 0) return { ok: true, command: { kind: cmd, count: 1 } };
      const count = parsePositiveInt(rest);
      if (count === undefined) return fail('invalid_count', { count: cut(rest, textLimit) });
      return { ok: true, command: { kind: cmd, count } };
    }

    case 'break': {
      if (rest.length === 0) return { ok: true, command: { kind: 'break' } };
      const loc = parseLocation(rest, textLimit);
      if (!loc.ok) return loc;
      return { ok: true, command: { kind: 'break', location: loc.location } };
    }

    case 'watch':
      if (rest.length === 0) return fail('missing_argument', { command: 'watch' });
      return { ok: true, command: { kind: 'watch', expr: rest } };

    case 'delete': {
      const parsed = parseIdList(rest, textLimit);
      if (!parsed.ok) return parsed;
      return {
        ok: true,
        command: { kind: 'delete', ...(parsed.ids !== undefined && { ids: parsed.ids }) },
      };
    }

    case 'undisplay': {
      const parsed = parseIdList(rest, textLimit);
      if (!parsed.ok) return parsed;
      return {
        ok: true,
        command: { kind: 'undisplay', ...(parsed.ids !== undefined && { ids: parsed.ids }) },
      };
    }

    case 'info': {
      if (rest.length === 0) return fail('missing_argument', { command: 'info' });
      const parts = rest.split(/\s+/);
      if (parts.length > 1) return fail('invalid_argument', { argument: cut(rest, textLimit) });
      const sub = resolveInfoSubcommand(parts[0] as string, textLimit);
      if (!sub.ok) return sub;
      return { ok: true, command: { kind: 'info', subcommand: sub.sub } };
    }

    case 'print':
    case 'display': {
      let format: PrintFormat | undefined;
      if (fmt !== undefined) {
        const parsedFmt = parsePrintFormat(fmt, textLimit);
        if (!parsedFmt.ok) return parsedFmt;
        format = parsedFmt.format;
      }
      if (rest.length === 0) return fail('missing_argument', { command: cmd });
      return {
        ok: true,
        command: {
          kind: cmd,
          ...(format !== undefined && { format }),
          expr: rest,
        },
      };
    }

    case 'x': {
      let spec: RawExamineSpec = {};
      if (fmt !== undefined) {
        const parsedSpec = parseExamineSpec(fmt, textLimit);
        if (!parsedSpec.ok) return parsedSpec;
        spec = parsedSpec.spec;
      }
      if (rest.length === 0) return fail('missing_argument', { command: 'x' });
      return { ok: true, command: { kind: 'x', spec, expr: rest } };
    }

    case 'set': {
      if (rest.length === 0) return fail('missing_argument', { command: 'set' });
      let assignText = rest;
      const prefixMatch = /^(?:var|variable)\s+([\s\S]*)$/.exec(rest);
      if (prefixMatch !== null) assignText = (prefixMatch[1] as string).trim();
      const eq = findTopLevelEquals(assignText);
      if (eq === -1) return fail('invalid_argument', { argument: cut(rest, textLimit) });
      const target = assignText.slice(0, eq).trim();
      const value = assignText.slice(eq + 1).trim();
      if (target.length === 0 || value.length === 0) {
        return fail('invalid_argument', { argument: cut(rest, textLimit) });
      }
      return { ok: true, command: { kind: 'set', target, value } };
    }

    case 'ptype':
      if (rest.length === 0) return fail('missing_argument', { command: 'ptype' });
      return { ok: true, command: { kind: 'ptype', expr: rest } };

    case 'backtrace': {
      if (rest.length === 0) return { ok: true, command: { kind: 'backtrace' } };
      const count = parsePositiveInt(rest);
      if (count === undefined) return fail('invalid_count', { count: cut(rest, textLimit) });
      return { ok: true, command: { kind: 'backtrace', count } };
    }

    case 'frame': {
      if (rest.length === 0) return { ok: true, command: { kind: 'frame' } };
      const index = parseNonNegativeInt(rest);
      if (index === undefined) return fail('invalid_frame', { frame: cut(rest, textLimit) });
      return { ok: true, command: { kind: 'frame', index } };
    }

    case 'up':
    case 'down': {
      if (rest.length === 0) return { ok: true, command: { kind: cmd, count: 1 } };
      const count = parsePositiveInt(rest);
      if (count === undefined) return fail('invalid_count', { count: cut(rest, textLimit) });
      return { ok: true, command: { kind: cmd, count } };
    }

    case 'list': {
      if (rest.length === 0)
        return { ok: true, command: { kind: 'list', spec: { kind: 'default' } } };
      if (rest === '-') return { ok: true, command: { kind: 'list', spec: { kind: 'prev' } } };
      const comma = rest.indexOf(',');
      if (comma !== -1) {
        const left = rest.slice(0, comma).trim();
        const right = rest.slice(comma + 1).trim();
        const end = parsePositiveInt(right);
        if (end === undefined) return fail('invalid_argument', { argument: cut(rest, textLimit) });
        const colon = left.lastIndexOf(':');
        if (colon > 0) {
          const file = unquoteFile(left.slice(0, colon).trim());
          const start = parsePositiveInt(left.slice(colon + 1).trim());
          if (file.length > 0 && start !== undefined) {
            return {
              ok: true,
              command: { kind: 'list', spec: { kind: 'range', start, end, file } },
            };
          }
          return fail('invalid_argument', { argument: cut(rest, textLimit) });
        }
        const start = parsePositiveInt(left);
        if (start === undefined)
          return fail('invalid_argument', { argument: cut(rest, textLimit) });
        return { ok: true, command: { kind: 'list', spec: { kind: 'range', start, end } } };
      }
      const loc = parseLocation(rest, textLimit);
      if (!loc.ok) return loc;
      return {
        ok: true,
        command: { kind: 'list', spec: { kind: 'location', location: loc.location } },
      };
    }

    case 'help': {
      if (rest.length === 0) return { ok: true, command: { kind: 'help' } };
      const target = resolveCommand(rest, textLimit);
      if (!target.ok) return target;
      return { ok: true, command: { kind: 'help', topic: target.topic } };
    }
  }
}
