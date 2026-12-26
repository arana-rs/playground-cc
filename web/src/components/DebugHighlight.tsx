// Subtle Tokyo Night syntax highlighting for debugger commands, C source lines, and structured
// values, rendered strictly as React text nodes with `<Visible>` marks
// (design/security.md, design/debugger.md).
import { cppLanguage } from '@codemirror/lang-cpp';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import type { DebugValue } from 'engine';
import { Fragment, memo, type ReactNode } from 'react';
import { m } from '../paraglide/messages';
import { Visible } from './Console';

const highlighter = tagHighlighter([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.modifier,
    ],
    class: 'dbg-syn-keyword',
  },
  { tag: [tags.typeName, tags.standard(tags.typeName)], class: 'dbg-syn-type' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.definition(tags.variableName))],
    class: 'dbg-syn-function',
  },
  { tag: [tags.string, tags.character], class: 'dbg-syn-string' },
  { tag: [tags.number, tags.bool], class: 'dbg-syn-number' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'dbg-syn-comment' },
  { tag: [tags.processingInstruction, tags.macroName], class: 'dbg-syn-preprocessor' },
  { tag: [tags.operator, tags.escape], class: 'dbg-syn-operator' },
]);

const COMMAND_PATTERN = /^(\s*)([a-zA-Z]+)(\/[a-zA-Z0-9]+)?(.*)$/s;

/** Highlights a single C source or type line using CodeMirror's C/C++ Lezer grammar. */
export const CodeHighlight = memo(function CodeHighlight({ text }: { text: string }) {
  if (text.length === 0) return null;
  const tree = cppLanguage.parser.parse(text);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  highlightTree(tree, highlighter, (from, to, classes) => {
    if (from > cursor) {
      nodes.push(<Visible key={cursor} text={text.slice(cursor, from)} />);
    }
    nodes.push(
      <span key={from} className={classes}>
        <Visible text={text.slice(from, to)} />
      </span>,
    );
    cursor = to;
  });
  if (cursor < text.length) {
    nodes.push(<Visible key={cursor} text={text.slice(cursor)} />);
  }
  return nodes;
});

/** Highlights the command verb and optional `/fmt` modifier of an echoed gdb command. */
export const DebugCommandHighlight = memo(function DebugCommandHighlight({
  text,
}: {
  text: string;
}) {
  const match = COMMAND_PATTERN.exec(text);
  if (match === null) return <Visible text={text} />;
  const [, lead = '', cmd = '', mod, rest = ''] = match;
  return (
    <>
      {lead !== '' && <Visible text={lead} />}
      <span className="dbg-cmd">
        <Visible text={cmd} />
      </span>
      {mod !== undefined && (
        <span className="dbg-syn-operator">
          <Visible text={mod} />
        </span>
      )}
      {rest !== '' && <Visible text={rest} />}
    </>
  );
});

/** Renders a structured `DebugValue` matching `formatDebugValue` character for character. */
export function DebugValueView({ value }: { value: DebugValue }): ReactNode {
  switch (value.kind) {
    case 'int':
      return (
        <>
          <span className="dbg-syn-number">
            <Visible text={value.text} />
          </span>
          {value.charText !== undefined && (
            <>
              {' '}
              <span className="dbg-syn-string">
                <Visible text={value.charText} />
              </span>
            </>
          )}
        </>
      );
    case 'enum':
      return value.name !== undefined ? (
        <span className="dbg-syn-preprocessor">
          <Visible text={value.name} />
        </span>
      ) : (
        <span className="dbg-syn-number">
          <Visible text={value.value} />
        </span>
      );
    case 'float':
      return (
        <span className="dbg-syn-number">
          <Visible text={value.text} />
        </span>
      );
    case 'pointer':
      if (value.string !== undefined) {
        return (
          <>
            <span className="dbg-syn-preprocessor">
              <Visible text={value.address} />
            </span>{' '}
            <span className="dbg-syn-string">
              <Visible text={`"${value.string}"`} />
            </span>
            {value.stringTruncated ? '...' : null}
          </>
        );
      }
      return (
        <>
          {'('}
          <span className="dbg-syn-type">
            <Visible text={value.type} />
          </span>
          {') '}
          <span className="dbg-syn-preprocessor">
            <Visible text={value.address} />
          </span>
          {value.fn !== undefined && (
            <>
              {' <'}
              <span className="dbg-syn-function">
                <Visible text={value.fn} />
              </span>
              {'>'}
            </>
          )}
        </>
      );
    case 'string':
      return (
        <>
          <span className="dbg-syn-string">
            <Visible text={`"${value.text}"`} />
          </span>
          {value.truncated ? '...' : null}
        </>
      );
    case 'unwritten':
      return <span className="dbg-unwritten">{'<unwritten>'}</span>;
    case 'truncated':
      return '...';
    case 'void':
      return <span className="dbg-syn-type">{'void'}</span>;
    case 'array':
      return (
        <>
          {'{'}
          {value.elements.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: array elements are immutable snapshots.
            <Fragment key={i}>
              {i > 0 && ', '}
              <DebugValueView value={item.value} />
              {item.repeat !== undefined && (
                <>
                  {' '}
                  <span className="dbg-syn-comment">
                    <Visible text={m.debug_repeats({ count: item.repeat })} />
                  </span>
                </>
              )}
            </Fragment>
          ))}
          {value.truncated && (value.elements.length > 0 ? ', ...' : '...')}
          {'}'}
        </>
      );
    case 'record':
      return (
        <>
          {'{'}
          {value.fields.map((field, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: record fields are immutable snapshots.
            <Fragment key={i}>
              {i > 0 && ', '}
              <span className="dbg-name">
                <Visible text={field.name} />
              </span>
              {' = '}
              <DebugValueView value={field.value} />
            </Fragment>
          ))}
          {value.truncated && (value.fields.length > 0 ? ', ...' : '...')}
          {'}'}
        </>
      );
  }
}
