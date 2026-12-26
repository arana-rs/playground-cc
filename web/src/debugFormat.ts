// Pure helpers converting structured engine debugger data into localized text
// (design/debugger.md#where-it-lives, design/frontend.md#i18n).
import type { DebugError, DebugValue, HelpTopic, PtypeBody } from 'engine';
import { formatNumber, messageOf } from './diagnostics';
import { m } from './paraglide/messages';

type MessageFn = (params?: Record<string, string>) => string;
const messages = m as unknown as Record<string, MessageFn | undefined>;

/** Formats a structured `DebugValue` in gdb's syntax. Values are never translated. */
export function formatDebugValue(value: DebugValue): string {
  switch (value.kind) {
    case 'int':
      return value.charText !== undefined ? `${value.text} ${value.charText}` : value.text;
    case 'enum':
      return value.name !== undefined ? value.name : value.value;
    case 'float':
      return value.text;
    case 'pointer':
      if (value.string !== undefined) {
        return `${value.address} "${value.string}"${value.stringTruncated ? '...' : ''}`;
      }
      if (value.fn !== undefined) {
        return `(${value.type}) ${value.address} <${value.fn}>`;
      }
      return `(${value.type}) ${value.address}`;
    case 'string':
      return `"${value.text}"${value.truncated ? '...' : ''}`;
    case 'unwritten':
      return '<unwritten>';
    case 'truncated':
      return '...';
    case 'void':
      return 'void';
    case 'array': {
      const parts = value.elements.map((item) => {
        const rendered = formatDebugValue(item.value);
        return item.repeat !== undefined
          ? `${rendered} ${m.debug_repeats({ count: item.repeat })}`
          : rendered;
      });
      if (value.truncated) parts.push('...');
      return `{${parts.join(', ')}}`;
    }
    case 'record': {
      const parts = value.fields.map((field) => `${field.name} = ${formatDebugValue(field.value)}`);
      if (value.truncated) parts.push('...');
      return `{${parts.join(', ')}}`;
    }
  }
}

/** Formats a `DebugError`, reusing engine diagnostic messages whenever attached. */
export function formatDebugError(error: DebugError): string {
  if (error.diagnostic !== undefined) {
    return messageOf(error.diagnostic);
  }
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(error.args)) {
    params[key] =
      typeof value === 'number' &&
      ((key === 'index' && error.code === 'no_frame') ||
        (key === 'line' && error.code === 'no_source_line'))
        ? formatNumber(value)
        : String(value);
  }
  let key = `debug_error_${error.code}`;
  if (error.code === 'no_frame' && error.args.index !== undefined) {
    key = 'debug_error_no_frame_index';
  } else if (error.code === 'no_history' && error.args.index !== undefined) {
    key = 'debug_error_no_history_index';
  } else if (error.code === 'no_source_line') {
    if (error.args.file !== undefined && error.args.line !== undefined) {
      key = 'debug_error_no_source_line_at';
    } else if (error.args.file !== undefined) {
      key = 'debug_error_no_source_line_file';
    }
  } else if (error.code === 'not_pointer' && error.args.type !== undefined) {
    key = 'debug_error_not_pointer_type';
  }
  const fn = messages[key] ?? messages[`debug_error_${error.code}`];
  return fn !== undefined ? fn(params) : m.diagnostic_unknown({ code: error.code });
}

const HELP_SEPARATOR = ' — ';

/** Splits a localized help line into command syntax and description. */
export function helpTopicParts(topic: HelpTopic): { syntax: string; description: string } {
  const fn = messages[`debug_help_${topic}`];
  const full = fn !== undefined ? fn() : topic;
  const idx = full.indexOf(HELP_SEPARATOR);
  if (idx === -1) return { syntax: full, description: '' };
  return {
    syntax: full.slice(0, idx),
    description: full.slice(idx + HELP_SEPARATOR.length),
  };
}

/** Returns the localized help line for a command topic (command names remain in English). */
export function formatHelpTopic(topic: HelpTopic): string {
  const { syntax, description } = helpTopicParts(topic);
  return description !== '' ? `${syntax}${HELP_SEPARATOR}${description}` : syntax;
}

/** Formats a `ptype` answer body expanding only the outer level, as gdb does. */
export function formatPtypeLines(
  typeText: string,
  body?: PtypeBody,
  truncated?: boolean,
): readonly string[] {
  if (body === undefined) return [`type = ${typeText}`];
  if (body.kind === 'function') {
    const params = [...body.params];
    if (body.variadic) params.push('...');
    if (truncated) params.push('...');
    return [`type = ${body.returnType} (${params.join(', ')})`];
  }
  const header = `${body.kind}${body.tag !== undefined ? ` ${body.tag}` : ''} {`;
  const lines = [header];
  if (body.kind === 'enum') {
    for (const item of body.enumerators) {
      lines.push(`    ${item.name} = ${item.value},`);
    }
  } else {
    for (const member of body.members) {
      lines.push(`    ${member.type} ${member.name};`);
    }
  }
  if (truncated) lines.push('    ...');
  lines.push(`}${body.suffix ?? ''}`);
  return lines;
}
