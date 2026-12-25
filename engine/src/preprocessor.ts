// Translation phase 4 (C11 5.1.1.2) as 0.9 step 0.8.1 has it: `#include` of the supported
// standard headers and their macros, object-like `#define` (with `##` pasting and hide-sets),
// `#undef`, conditional compilation (`#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`,
// `defined`), the null directive and `#error`; later directives are reported
// (design/language.md#supported-by-phase).
import { DiagnosticError, type Range, type SyntaxCode } from './diagnostic';
import { Lexer, type PPToken, type PPTokenKind } from './lexer';
import { LIMITS } from './limits';
import { SourceFile, utf8Length } from './source';
import { Steps } from './steps';
import {
  characterValue,
  identifierName,
  type PPTokenSource,
  preprocessorInteger,
  strayError,
} from './tokens';

export interface MacroToken {
  readonly kind: PPTokenKind;
  readonly text: string;
  readonly spaceBefore: boolean;
}

export type MacroBody = readonly MacroToken[];

export interface PreprocessorOptions {
  readonly initialMacros?: ReadonlyMap<string, MacroBody>;
  readonly nesting?: number;
}

interface QueuedToken extends PPToken {
  hideSet?: ReadonlySet<string>;
}

interface ConditionalFrame {
  readonly parentActive: boolean;
  branchTaken: boolean;
  active: boolean;
  sawElse: boolean;
  readonly startRange: Range;
}

/** Tokenizes a header macro definition string once at load time with zero run steps. */
function headerMacro(text: string): MacroBody {
  const lexer = new Lexer(new SourceFile('<header>', text), new Steps(10_000));
  const tokens: MacroToken[] = [];
  for (let token = lexer.next(); token.kind !== 'eof'; token = lexer.next()) {
    tokens.push({ kind: token.kind, text: token.text, spaceBefore: token.spaceBefore });
  }
  return tokens;
}

function macroMap(entries: Readonly<Record<string, string>>): ReadonlyMap<string, MacroBody> {
  return new Map(Object.entries(entries).map(([name, body]) => [name, headerMacro(body)]));
}

/** The standard headers of 0.3 and the macros each defines, as glibc defines them on LP64 Linux. */
const HEADERS: ReadonlyMap<string, ReadonlyMap<string, MacroBody>> = new Map([
  ['stdio.h', macroMap({ EOF: '(-1)', NULL: '((void *)0)' })],
  ['stdlib.h', macroMap({ EXIT_SUCCESS: '0', EXIT_FAILURE: '1', NULL: '((void *)0)' })],
  [
    'stdbool.h',
    macroMap({
      bool: '_Bool',
      true: '1',
      false: '0',
      __bool_true_false_are_defined: '1',
    }),
  ],
  [
    'limits.h',
    macroMap({
      CHAR_BIT: '8',
      SCHAR_MIN: '(-128)',
      SCHAR_MAX: '127',
      UCHAR_MAX: '255',
      CHAR_MIN: '(-128)',
      CHAR_MAX: '127',
      MB_LEN_MAX: '16',
      SHRT_MIN: '(-32768)',
      SHRT_MAX: '32767',
      USHRT_MAX: '65535',
      INT_MIN: '(-2147483647 - 1)',
      INT_MAX: '2147483647',
      UINT_MAX: '4294967295U',
      LONG_MIN: '(-9223372036854775807L - 1)',
      LONG_MAX: '9223372036854775807L',
      ULONG_MAX: '18446744073709551615UL',
      LLONG_MIN: '(-9223372036854775807LL - 1)',
      LLONG_MAX: '9223372036854775807LL',
      ULLONG_MAX: '18446744073709551615ULL',
    }),
  ],
  ['stddef.h', macroMap({ NULL: '((void *)0)' })],
  ['string.h', macroMap({ NULL: '((void *)0)' })],
  [
    'stdint.h',
    macroMap({
      INT8_MIN: '(-128)',
      INT8_MAX: '127',
      UINT8_MAX: '(255)',
      INT16_MIN: '(-32767 - 1)',
      INT16_MAX: '32767',
      UINT16_MAX: '(65535)',
      INT32_MIN: '(-2147483647 - 1)',
      INT32_MAX: '2147483647',
      UINT32_MAX: '(4294967295U)',
      INT64_MIN: '(-9223372036854775807L - 1)',
      INT64_MAX: '9223372036854775807L',
      UINT64_MAX: '(18446744073709551615UL)',
      INT_LEAST8_MIN: '(-128)',
      INT_LEAST8_MAX: '127',
      UINT_LEAST8_MAX: '(255)',
      INT_LEAST16_MIN: '(-32767 - 1)',
      INT_LEAST16_MAX: '32767',
      UINT_LEAST16_MAX: '(65535)',
      INT_LEAST32_MIN: '(-2147483647 - 1)',
      INT_LEAST32_MAX: '2147483647',
      UINT_LEAST32_MAX: '(4294967295U)',
      INT_LEAST64_MIN: '(-9223372036854775807L - 1)',
      INT_LEAST64_MAX: '9223372036854775807L',
      UINT_LEAST64_MAX: '(18446744073709551615UL)',
      INT_FAST8_MIN: '(-128)',
      INT_FAST8_MAX: '127',
      UINT_FAST8_MAX: '(255)',
      INT_FAST16_MIN: '(-9223372036854775807L - 1)',
      INT_FAST16_MAX: '9223372036854775807L',
      UINT_FAST16_MAX: '(18446744073709551615UL)',
      INT_FAST32_MIN: '(-9223372036854775807L - 1)',
      INT_FAST32_MAX: '9223372036854775807L',
      UINT_FAST32_MAX: '(18446744073709551615UL)',
      INT_FAST64_MIN: '(-9223372036854775807L - 1)',
      INT_FAST64_MAX: '9223372036854775807L',
      UINT_FAST64_MAX: '(18446744073709551615UL)',
      INTPTR_MIN: '(-9223372036854775807L - 1)',
      INTPTR_MAX: '9223372036854775807L',
      UINTPTR_MAX: '(18446744073709551615UL)',
      INTMAX_MIN: '(-9223372036854775807L - 1)',
      INTMAX_MAX: '9223372036854775807L',
      UINTMAX_MAX: '(18446744073709551615UL)',
      PTRDIFF_MIN: '(-9223372036854775807L - 1)',
      PTRDIFF_MAX: '9223372036854775807L',
      SIG_ATOMIC_MIN: '(-2147483647 - 1)',
      SIG_ATOMIC_MAX: '2147483647',
      SIZE_MAX: '(18446744073709551615UL)',
      WCHAR_MIN: '(-2147483647 - 1)',
      WCHAR_MAX: '2147483647',
      WINT_MIN: '(0u)',
      WINT_MAX: '(4294967295u)',
    }),
  ],
  [
    'float.h',
    macroMap({
      FLT_RADIX: '2',
      FLT_ROUNDS: '1',
      FLT_EVAL_METHOD: '0',
      DECIMAL_DIG: '21',
      FLT_DECIMAL_DIG: '9',
      FLT_MANT_DIG: '24',
      FLT_DIG: '6',
      FLT_MIN_EXP: '(-125)',
      FLT_MIN_10_EXP: '(-37)',
      FLT_MAX_EXP: '128',
      FLT_MAX_10_EXP: '38',
      FLT_MAX: '3.40282346638528859811704183484516925e+38F',
      FLT_MIN: '1.17549435082228750796873653722224568e-38F',
      FLT_EPSILON: '1.19209289550781250000000000000000000e-7F',
      FLT_TRUE_MIN: '1.40129846432481707092372958328991613e-45F',
      FLT_HAS_SUBNORM: '1',
      DBL_DECIMAL_DIG: '17',
      DBL_MANT_DIG: '53',
      DBL_DIG: '15',
      DBL_MIN_EXP: '(-1021)',
      DBL_MIN_10_EXP: '(-307)',
      DBL_MAX_EXP: '1024',
      DBL_MAX_10_EXP: '308',
      DBL_MAX: '1.79769313486231570814527423731704357e+308',
      DBL_MIN: '2.22507385850720138309023271733240406e-308',
      DBL_EPSILON: '2.22044604925031308084726333618164062e-16',
      DBL_TRUE_MIN: '4.94065645841246544176568792868221372e-324',
      DBL_HAS_SUBNORM: '1',
    }),
  ],
]);

/** Directives of a later phase, or not supported at all, with their `unsupported.construct` key. */
const DIRECTIVE_KEYS: ReadonlyMap<string, string> = new Map([
  ['line', 'line_directive'],
  ['pragma', 'pragma'],
]);

/**
 * Runs the directives and expands object-like macros. An `#include` of a supported header passes
 * on as its `header` token, where the header's declarations and types start.
 */
export class Preprocessor implements PPTokenSource {
  readonly #lexer: Lexer;
  readonly #steps: Steps;
  readonly #nesting: number;
  readonly #macros = new Map<string, MacroBody>();
  readonly #included = new Set<string>();
  readonly #conditionals: ConditionalFrame[] = [];
  /** Tokens read ahead, or produced by a macro, to hand out before reading more. */
  readonly #queue: QueuedToken[] = [];

  constructor(lexer: Lexer, steps: Steps, options?: PreprocessorOptions) {
    this.#lexer = lexer;
    this.#steps = steps;
    this.#nesting = options?.nesting ?? LIMITS.nesting;
    if (options?.initialMacros !== undefined) {
      for (const [name, body] of options.initialMacros) {
        this.#macros.set(name, body);
      }
    }
  }

  /** Returns a read-only copy of the current object-like macro table. */
  macros(): ReadonlyMap<string, MacroBody> {
    return new Map(this.#macros);
  }

  #isActive(): boolean {
    return (
      this.#conditionals.length === 0 ||
      (this.#conditionals[this.#conditionals.length - 1] as ConditionalFrame).active
    );
  }

  next(): PPToken {
    for (;;) {
      const token = this.#read();
      if (token.kind === 'eof') {
        const open = this.#conditionals[this.#conditionals.length - 1];
        if (open !== undefined) {
          throw syntaxError('syntax.unterminated_conditional', {}, open.startRange);
        }
        return token;
      }
      if (!this.#isActive()) {
        if (isDirectiveStart(token)) {
          this.#skippedDirective(token);
        }
        continue;
      }
      if (isDirectiveStart(token)) {
        const header = this.#directive(token);
        if (header !== undefined) return header;
      } else if (token.kind === 'identifier' && token.text === '_Pragma') {
        throw this.#pragmaOperator(token);
      } else if (
        token.kind === 'identifier' &&
        !token.hideSet?.has(token.text) &&
        this.#macros.has(token.text)
      ) {
        this.#expand(token, this.#macros.get(token.text) as MacroBody);
      } else {
        return token;
      }
    }
  }

  #read(): QueuedToken {
    return this.#queue.shift() ?? this.#lexer.next();
  }

  /** A token of the directive being read: inside one, only spaces and tabs separate tokens. */
  #readInDirective(): QueuedToken {
    const token = this.#read();
    if (!token.lineStart && token.kind !== 'eof' && token.formFeedBefore) {
      throw syntaxError('syntax.directive_whitespace', {}, rangeOf(token, token));
    }
    return token;
  }

  /** The tokens left on the directive's line; the next line's first token waits in the queue. */
  #restOfLine(): QueuedToken[] {
    const tokens: QueuedToken[] = [];
    for (let token = this.#readInDirective(); ; token = this.#readInDirective()) {
      if (token.lineStart || token.kind === 'eof') {
        this.#queue.unshift(token);
        return tokens;
      }
      tokens.push(token);
    }
  }

  /** Skips the rest of the current directive line without directive-whitespace validation. */
  #discardRestOfLine(): void {
    for (let token = this.#read(); ; token = this.#read()) {
      if (token.lineStart || token.kind === 'eof') {
        this.#queue.unshift(token);
        return;
      }
    }
  }

  /** Tracks nested conditionals inside an inactive branch while ignoring all other directives. */
  #skippedDirective(hash: QueuedToken): void {
    const name = this.#read();
    if (name.lineStart || name.kind === 'eof') {
      this.#queue.unshift(name);
      return;
    }
    if (name.kind !== 'identifier') {
      this.#discardRestOfLine();
      return;
    }
    const checkDirectiveWhitespace = () => {
      if (!name.lineStart && name.formFeedBefore) {
        throw syntaxError('syntax.directive_whitespace', {}, rangeOf(name, name));
      }
    };
    switch (name.text) {
      case 'if':
      case 'ifdef':
      case 'ifndef':
        checkDirectiveWhitespace();
        this.#pushConditional(
          {
            parentActive: false,
            branchTaken: true,
            active: false,
            sawElse: false,
            startRange: rangeOf(hash, name),
          },
          rangeOf(hash, name),
        );
        this.#discardRestOfLine();
        return;
      case 'elif':
        checkDirectiveWhitespace();
        this.#elif(hash, name);
        return;
      case 'else':
        checkDirectiveWhitespace();
        this.#else(hash, name);
        return;
      case 'endif':
        checkDirectiveWhitespace();
        this.#endif(hash, name);
        return;
      default:
        this.#discardRestOfLine();
    }
  }

  /** Runs the directive starting at `hash`; returns the header token of an `#include`. */
  #directive(hash: QueuedToken): PPToken | undefined {
    const name = this.#readInDirective();
    if (name.lineStart || name.kind === 'eof') {
      this.#queue.unshift(name); // the null directive
      return undefined;
    }
    if (name.kind !== 'identifier') {
      throw syntaxError('syntax.invalid_directive', { directive: name.text }, rangeOf(name, name));
    }
    if (name.text === 'include') return this.#include(hash, name);
    if (name.text === 'define') {
      this.#define(hash, name);
      return undefined;
    }
    if (name.text === 'undef') {
      this.#undef(hash, name);
      return undefined;
    }
    if (name.text === 'if') {
      this.#if(hash, name);
      return undefined;
    }
    if (name.text === 'ifdef') {
      this.#ifdef(hash, name, false);
      return undefined;
    }
    if (name.text === 'ifndef') {
      this.#ifdef(hash, name, true);
      return undefined;
    }
    if (name.text === 'elif') {
      this.#elif(hash, name);
      return undefined;
    }
    if (name.text === 'else') {
      this.#else(hash, name);
      return undefined;
    }
    if (name.text === 'endif') {
      this.#endif(hash, name);
      return undefined;
    }
    if (name.text === 'error') {
      const tokens = this.#restOfLine();
      const message = tokens
        .map((token, i) => (i > 0 && token.spaceBefore ? ' ' : '') + token.text)
        .join('');
      throw new DiagnosticError({
        code: 'directive.error',
        args: { message },
        range: rangeOf(hash, tokens.at(-1) ?? name),
      });
    }
    if (!DIRECTIVE_KEYS.has(name.text)) {
      throw syntaxError('syntax.invalid_directive', { directive: name.text }, rangeOf(name, name));
    }
    const tokens = this.#restOfLine();
    throw unsupported(
      DIRECTIVE_KEYS.get(name.text) as string,
      rangeOf(hash, tokens.at(-1) ?? name),
    );
  }

  #define(hash: QueuedToken, directive: QueuedToken): void {
    const tokens = this.#restOfLine();
    const macro = tokens[0];
    if (macro === undefined) {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(hash, directive));
    }
    if (macro.kind !== 'identifier' || macro.text === 'defined') {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(macro, macro));
    }
    const second = tokens[1];
    if (second !== undefined && !second.spaceBefore) {
      if (second.kind === 'punctuator' && second.text === '(') {
        throw unsupported('function_macro', rangeOf(hash, tokens.at(-1) as PPToken));
      }
      throw syntaxError('syntax.define_whitespace', {}, rangeOf(second, second));
    }
    const replacement = tokens.slice(1);
    for (let i = 0; i < replacement.length; i++) {
      const token = replacement[i] as QueuedToken;
      if (!isPaste(token)) continue;
      if (i === 0 || i === replacement.length - 1 || isPaste(replacement[i - 1] as QueuedToken)) {
        throw syntaxError('syntax.invalid_paste', {}, rangeOf(token, token));
      }
    }
    const body: MacroBody = replacement.map((token, i) => ({
      kind: token.kind,
      text: token.text,
      spaceBefore: i > 0 && token.spaceBefore,
    }));
    const existing = this.#macros.get(macro.text);
    if (existing !== undefined && !sameMacroBody(existing, body)) {
      throw syntaxError('syntax.macro_redefined', { name: macro.text }, rangeOf(macro, macro));
    }
    this.#macros.set(macro.text, body);
  }

  #undef(hash: QueuedToken, directive: QueuedToken): void {
    const tokens = this.#restOfLine();
    const macro = tokens[0];
    if (macro === undefined) {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(hash, directive));
    }
    if (macro.kind !== 'identifier' || macro.text === 'defined') {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(macro, macro));
    }
    if (tokens.length > 1) {
      throw syntaxError(
        'syntax.extra_tokens',
        { directive: directive.text },
        rangeOf(tokens[1] as QueuedToken, tokens.at(-1) as QueuedToken),
      );
    }
    this.#macros.delete(macro.text);
  }

  #pushConditional(frame: ConditionalFrame, range: Range): void {
    if (this.#conditionals.length >= this.#nesting) {
      throw new DiagnosticError({ code: 'limit.nesting', args: { limit: this.#nesting }, range });
    }
    this.#conditionals.push(frame);
  }

  #ifdef(hash: QueuedToken, directive: QueuedToken, negate: boolean): void {
    const tokens = this.#restOfLine();
    const macro = tokens[0];
    if (macro === undefined) {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(hash, directive));
    }
    if (macro.kind !== 'identifier') {
      throw syntaxError('syntax.expected_identifier', {}, rangeOf(macro, macro));
    }
    if (tokens.length > 1) {
      throw syntaxError(
        'syntax.extra_tokens',
        { directive: directive.text },
        rangeOf(tokens[1] as QueuedToken, tokens.at(-1) as QueuedToken),
      );
    }
    const defined = this.#macros.has(macro.text);
    const cond = negate ? !defined : defined;
    const range = rangeOf(hash, directive);
    this.#pushConditional(
      { parentActive: true, branchTaken: cond, active: cond, sawElse: false, startRange: range },
      range,
    );
  }

  #if(hash: QueuedToken, directive: QueuedToken): void {
    const cond = this.#evalIfDirective(hash, directive);
    const range = rangeOf(hash, directive);
    this.#pushConditional(
      { parentActive: true, branchTaken: cond, active: cond, sawElse: false, startRange: range },
      range,
    );
  }

  #elif(hash: QueuedToken, directive: QueuedToken): void {
    const top = this.#conditionals[this.#conditionals.length - 1];
    if (top === undefined || top.sawElse) {
      throw syntaxError(
        'syntax.unexpected_directive',
        { directive: directive.text },
        rangeOf(hash, directive),
      );
    }
    if (!top.parentActive || top.branchTaken) {
      this.#discardRestOfLine();
      top.active = false;
      return;
    }
    const cond = this.#evalIfDirective(hash, directive);
    top.active = cond;
    if (cond) top.branchTaken = true;
  }

  #else(hash: QueuedToken, directive: QueuedToken): void {
    const top = this.#conditionals[this.#conditionals.length - 1];
    if (top === undefined || top.sawElse) {
      throw syntaxError(
        'syntax.unexpected_directive',
        { directive: directive.text },
        rangeOf(hash, directive),
      );
    }
    if (top.parentActive) {
      const extra = this.#restOfLine();
      const first = extra[0];
      if (first !== undefined) {
        throw syntaxError(
          'syntax.extra_tokens',
          { directive: directive.text },
          rangeOf(first, extra.at(-1) as QueuedToken),
        );
      }
    } else {
      this.#discardRestOfLine();
    }
    top.sawElse = true;
    top.active = top.parentActive && !top.branchTaken;
    top.branchTaken = true;
  }

  #endif(hash: QueuedToken, directive: QueuedToken): void {
    const top = this.#conditionals[this.#conditionals.length - 1];
    if (top === undefined) {
      throw syntaxError(
        'syntax.unexpected_directive',
        { directive: directive.text },
        rangeOf(hash, directive),
      );
    }
    if (top.parentActive) {
      const extra = this.#restOfLine();
      const first = extra[0];
      if (first !== undefined) {
        throw syntaxError(
          'syntax.extra_tokens',
          { directive: directive.text },
          rangeOf(first, extra.at(-1) as QueuedToken),
        );
      }
    } else {
      this.#discardRestOfLine();
    }
    this.#conditionals.pop();
  }

  #evalIfDirective(hash: QueuedToken, directive: QueuedToken): boolean {
    const raw = this.#restOfLine();
    if (raw.length === 0) {
      throw syntaxError('syntax.expected_expression', {}, rangeOf(hash, directive));
    }
    const expanded = this.#expandIfLine(raw);
    if (expanded.length === 0) {
      throw syntaxError(
        'syntax.expected_expression',
        {},
        rangeOf(raw[0] as QueuedToken, raw.at(-1) as QueuedToken),
      );
    }
    return evalIfExpression(expanded, directive.text, this.#steps, this.#nesting);
  }

  #expandIfLine(raw: QueuedToken[]): QueuedToken[] {
    const queue: QueuedToken[] = [...raw];
    const out: QueuedToken[] = [];
    for (;;) {
      const tok = queue.shift();
      if (tok === undefined) return out;
      if (tok.kind === 'identifier' && tok.text === 'defined') {
        const arg = queue.shift();
        if (arg === undefined) {
          throw syntaxError('syntax.expected_identifier', {}, rangeOf(tok, tok));
        }
        if (arg.kind === 'punctuator' && arg.text === '(') {
          const ident = queue.shift();
          if (ident === undefined || ident.kind !== 'identifier') {
            throw syntaxError(
              'syntax.expected_identifier',
              {},
              rangeOf(ident ?? arg, ident ?? arg),
            );
          }
          const close = queue.shift();
          if (close === undefined || close.kind !== 'punctuator' || close.text !== ')') {
            throw syntaxError(
              'syntax.expected_token',
              { token: ')' },
              rangeOf(close ?? ident, close ?? ident),
            );
          }
          out.push({
            ...tok,
            kind: 'number',
            text: this.#macros.has(ident.text) ? '1' : '0',
            end: close.end,
            expanded: true,
          });
        } else if (arg.kind === 'identifier') {
          out.push({
            ...tok,
            kind: 'number',
            text: this.#macros.has(arg.text) ? '1' : '0',
            end: arg.end,
            expanded: true,
          });
        } else {
          throw syntaxError('syntax.expected_identifier', {}, rangeOf(arg, arg));
        }
      } else if (
        tok.kind === 'identifier' &&
        !tok.hideSet?.has(tok.text) &&
        this.#macros.has(tok.text)
      ) {
        queue.unshift(...this.#expandTokens(tok, this.#macros.get(tok.text) as MacroBody));
      } else {
        out.push(tok);
      }
    }
  }

  #include(hash: QueuedToken, name: QueuedToken): PPToken | undefined {
    let header = this.#lexer.headerName();
    if (header === undefined) {
      const raw = this.#restOfLine();
      if (raw.length === 0) throw syntaxError('syntax.invalid_include', {}, rangeOf(hash, name));
      const first = raw[0] as QueuedToken;
      const expanded = this.#expandLine(raw);
      const headerText = reconstructHeader(expanded);
      if (headerText === undefined) {
        throw syntaxError('syntax.invalid_include', {}, rangeOf(first, first));
      }
      header = { ...first, kind: 'header', text: headerText, end: (raw.at(-1) as PPToken).end };
    } else {
      if (!header.lineStart && header.formFeedBefore) {
        throw syntaxError('syntax.directive_whitespace', {}, rangeOf(header, header));
      }
      const extra = this.#restOfLine();
      const [first] = extra;
      if (first !== undefined) {
        throw syntaxError(
          'syntax.extra_tokens',
          { directive: name.text },
          rangeOf(first, extra.at(-1) as PPToken),
        );
      }
    }
    if (header.text.startsWith('"')) throw unsupported('local_include', rangeOf(hash, header));
    const headerName = header.text.slice(1, -1);
    const macros = HEADERS.get(headerName);
    if (macros === undefined) {
      throw new DiagnosticError({
        code: 'unsupported.header',
        args: { header: header.text },
        range: rangeOf(header, header),
      });
    }
    if (!this.#included.has(headerName)) {
      this.#included.add(headerName);
      for (const [macro, body] of macros) {
        const existing = this.#macros.get(macro);
        if (existing !== undefined && !sameMacroBody(existing, body)) {
          throw syntaxError('syntax.macro_redefined', { name: macro }, rangeOf(header, header));
        }
        this.#macros.set(macro, body);
      }
    }
    return header;
  }

  /** Expands object-like macros inside a line's token list (used for `#include <MACRO>`). */
  #expandLine(tokens: QueuedToken[]): QueuedToken[] {
    const saved = this.#queue.splice(0);
    const sentinel: QueuedToken = {
      ...(tokens[0] as QueuedToken),
      kind: 'eof',
      text: '',
      lineStart: true,
    };
    this.#queue.push(...tokens, sentinel);
    const out: QueuedToken[] = [];
    for (;;) {
      const token = this.#read();
      if (token === sentinel) break;
      if (
        token.kind === 'identifier' &&
        !token.hideSet?.has(token.text) &&
        this.#macros.has(token.text)
      ) {
        this.#expand(token, this.#macros.get(token.text) as MacroBody);
      } else {
        out.push(token);
      }
    }
    this.#queue.push(...saved);
    return out;
  }

  /**
   * Replaces a macro name with its body: evaluates `##` pasting (charging one step per byte of
   * each pasted token) and charges one step per produced token.
   */
  #expand(name: QueuedToken, body: MacroBody): void {
    this.#queue.unshift(...this.#expandTokens(name, body));
  }

  #expandTokens(name: QueuedToken, body: MacroBody): QueuedToken[] {
    const site = rangeOf(name, name);
    const resolved: MacroToken[] = [];
    for (let i = 0; i < body.length; i++) {
      const token = body[i] as MacroToken;
      if (isPaste(token)) {
        const left = resolved.pop() as MacroToken;
        const right = body[++i] as MacroToken;
        const pasted = this.#paste(left, right, name.logical.file.name, site);
        resolved.push(pasted);
      } else {
        resolved.push(token);
      }
    }
    this.#steps.charge(resolved.length, site);
    const hideSet = new Set(name.hideSet);
    hideSet.add(name.text);
    return resolved.map(
      (token, i): QueuedToken => ({
        ...name,
        kind: token.kind,
        text: token.text,
        lineStart: false,
        spaceBefore: i === 0 ? name.spaceBefore : token.spaceBefore,
        formFeedBefore: false,
        expanded: true,
        hideSet,
      }),
    );
  }

  #paste(left: MacroToken, right: MacroToken, fileName: string, site: Range): MacroToken {
    const text = left.text + right.text;
    this.#steps.charge(utf8Length(text), site);
    try {
      const lexer = new Lexer(new SourceFile(fileName, text), new Steps(1000));
      const first = lexer.next();
      const second = lexer.next();
      if (first.kind === 'eof' || first.kind === 'other' || second.kind !== 'eof') {
        throw syntaxError('syntax.invalid_paste', {}, site);
      }
      return { kind: first.kind, text: first.text, spaceBefore: left.spaceBefore };
    } catch (error) {
      if (error instanceof DiagnosticError && error.diagnostic.code === 'limit.steps') throw error;
      throw syntaxError('syntax.invalid_paste', {}, site);
    }
  }

  /** `_Pragma ( string-literal )`, a pragma like `#pragma`: not supported. */
  #pragmaOperator(name: PPToken): DiagnosticError {
    let last = name;
    for (const matches of [
      (token: PPToken) => token.text === '(',
      (token: PPToken) => token.kind === 'string',
      (token: PPToken) => token.text === ')',
    ]) {
      const token = this.#read();
      if (!matches(token)) return unsupported('pragma', rangeOf(name, name));
      last = token;
    }
    return unsupported('pragma', rangeOf(name, last));
  }
}

function isPaste(token: { kind: PPTokenKind; text: string }): boolean {
  return token.kind === 'punctuator' && (token.text === '##' || token.text === '%:%:');
}

function sameMacroBody(a: MacroBody, b: MacroBody): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (token, i) =>
      token.kind === b[i]?.kind &&
      token.text === b[i]?.text &&
      token.spaceBefore === b[i]?.spaceBefore,
  );
}

function reconstructHeader(tokens: readonly PPToken[]): string | undefined {
  if (tokens.length === 1 && tokens[0]?.kind === 'string') {
    const text = tokens[0].text;
    return text.length >= 3 && text.startsWith('"') && text.endsWith('"') ? text : undefined;
  }
  if (
    tokens.length >= 3 &&
    tokens[0]?.kind === 'punctuator' &&
    tokens[0].text === '<' &&
    tokens.at(-1)?.kind === 'punctuator' &&
    tokens.at(-1)?.text === '>'
  ) {
    const inner = tokens
      .slice(1, -1)
      .map((t, i) => (i > 0 && t.spaceBefore ? ' ' : '') + t.text)
      .join('');
    return inner.length > 0 ? `<${inner}>` : undefined;
  }
  return undefined;
}

function isDirectiveStart(token: PPToken): boolean {
  return (
    token.lineStart && token.kind === 'punctuator' && (token.text === '#' || token.text === '%:')
  );
}

function rangeOf(first: PPToken, last: PPToken): Range {
  return first.logical.file.range(first.start, last.end);
}

function syntaxError(
  code: SyntaxCode,
  args: Record<string, string>,
  range: Range,
): DiagnosticError {
  return new DiagnosticError({ code, args, range });
}

function unsupported(construct: string, range: Range): DiagnosticError {
  return new DiagnosticError({ code: 'unsupported.construct', args: { construct }, range });
}

interface IfValue {
  readonly value: bigint;
  readonly unsigned: boolean;
}

const INTMAX_MIN = -(1n << 63n);
const INTMAX_MAX = (1n << 63n) - 1n;
const UINTMAX_MASK = (1n << 64n) - 1n;

function checkSigned(value: bigint, range: Range): IfValue {
  if (value < INTMAX_MIN || value > INTMAX_MAX) {
    throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
  }
  return { value, unsigned: false };
}

class IfExpressionEvaluator {
  readonly #tokens: readonly QueuedToken[];
  readonly #steps: Steps;
  readonly #nesting: number;
  #pos = 0;
  #depth = 0;

  constructor(tokens: readonly QueuedToken[], steps: Steps, nesting: number) {
    this.#tokens = tokens;
    this.#steps = steps;
    this.#nesting = nesting;
  }

  evaluate(directiveName: string): boolean {
    const result = this.#parseConditional(true);
    const extra = this.#peek();
    if (extra !== undefined) {
      if (extra.kind === 'punctuator' && extra.text === ',') {
        throw new DiagnosticError({
          code: 'type.not_constant',
          args: {},
          range: rangeOf(extra, extra),
        });
      }
      throw syntaxError(
        'syntax.extra_tokens',
        { directive: directiveName },
        rangeOf(extra, this.#tokens.at(-1) as QueuedToken),
      );
    }
    return result.value !== 0n;
  }

  #peek(): QueuedToken | undefined {
    return this.#tokens[this.#pos];
  }

  #take(): QueuedToken {
    return this.#tokens[this.#pos++] as QueuedToken;
  }

  #matchPunct(...spellings: string[]): QueuedToken | undefined {
    const tok = this.#peek();
    if (tok !== undefined && tok.kind === 'punctuator' && spellings.includes(tok.text)) {
      this.#pos++;
      return tok;
    }
    return undefined;
  }

  #enter(range: Range): void {
    this.#depth++;
    if (this.#depth > this.#nesting) {
      throw new DiagnosticError({
        code: 'limit.nesting',
        args: { limit: this.#nesting },
        range,
      });
    }
  }

  #parseConditional(evaluate: boolean): IfValue {
    const cond = this.#parseBinary(0, evaluate);
    const q = this.#matchPunct('?');
    if (q === undefined) return cond;
    const range = rangeOf(q, q);
    this.#enter(range);
    try {
      this.#steps.charge(1, range);
      const cons = this.#parseConditional(evaluate && cond.value !== 0n);
      const colon = this.#matchPunct(':');
      if (colon === undefined) {
        const at = this.#peek() ?? (this.#tokens.at(-1) as QueuedToken);
        throw syntaxError('syntax.expected_token', { token: ':' }, rangeOf(at, at));
      }
      const alt = this.#parseConditional(evaluate && cond.value === 0n);
      const unsigned = cons.unsigned || alt.unsigned;
      if (!evaluate) return { value: 0n, unsigned };
      const chosen = cond.value !== 0n ? cons.value : alt.value;
      return { value: unsigned ? chosen & UINTMAX_MASK : chosen, unsigned };
    } finally {
      this.#depth--;
    }
  }

  #parseBinary(level: number, evaluate: boolean): IfValue {
    if (level === BINARY_LEVELS.length) return this.#parseUnary(evaluate);
    const ops = BINARY_LEVELS[level] as readonly string[];
    let left = this.#parseBinary(level + 1, evaluate);
    let entered = 0;
    try {
      for (;;) {
        const op = this.#matchPunct(...ops);
        if (op === undefined) break;
        const range = rangeOf(op, op);
        this.#enter(range);
        entered++;
        this.#steps.charge(1, range);
        if (op.text === '||') {
          const rhsEval = evaluate && left.value === 0n;
          const right = this.#parseBinary(level + 1, rhsEval);
          left = {
            value: left.value !== 0n || (rhsEval && right.value !== 0n) ? 1n : 0n,
            unsigned: false,
          };
          continue;
        }
        if (op.text === '&&') {
          const rhsEval = evaluate && left.value !== 0n;
          const right = this.#parseBinary(level + 1, rhsEval);
          left = {
            value: left.value !== 0n && rhsEval && right.value !== 0n ? 1n : 0n,
            unsigned: false,
          };
          continue;
        }
        const right = this.#parseBinary(level + 1, evaluate);
        left = applyBinaryOp(op.text, left, right, evaluate, range);
      }
    } finally {
      this.#depth -= entered;
    }
    return left;
  }

  #parseUnary(evaluate: boolean): IfValue {
    const op = this.#matchPunct('+', '-', '~', '!');
    if (op === undefined) return this.#parsePrimary(evaluate);
    const range = rangeOf(op, op);
    this.#enter(range);
    try {
      this.#steps.charge(1, range);
      const operand = this.#parseUnary(evaluate);
      if (op.text === '+') return operand;
      if (op.text === '!') return { value: operand.value === 0n ? 1n : 0n, unsigned: false };
      if (op.text === '~') {
        return {
          value: operand.unsigned ? ~operand.value & UINTMAX_MASK : ~operand.value,
          unsigned: operand.unsigned,
        };
      }
      if (operand.unsigned) {
        return { value: -operand.value & UINTMAX_MASK, unsigned: true };
      }
      if (evaluate && operand.value === INTMAX_MIN) {
        throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
      }
      return { value: evaluate ? -operand.value : 0n, unsigned: false };
    } finally {
      this.#depth--;
    }
  }

  #parsePrimary(evaluate: boolean): IfValue {
    const tok = this.#peek();
    if (tok === undefined) {
      const last = this.#tokens.at(-1) as QueuedToken;
      throw syntaxError('syntax.expected_expression', {}, rangeOf(last, last));
    }
    const range = rangeOf(tok, tok);
    if (tok.kind === 'punctuator' && tok.text === '(') {
      this.#take();
      this.#enter(range);
      try {
        this.#steps.charge(1, range);
        const value = this.#parseConditional(evaluate);
        const next = this.#peek();
        if (next !== undefined && next.kind === 'punctuator' && next.text === ',') {
          throw new DiagnosticError({
            code: 'type.not_constant',
            args: {},
            range: rangeOf(next, next),
          });
        }
        const close = this.#matchPunct(')');
        if (close === undefined) {
          const at = this.#peek() ?? (this.#tokens.at(-1) as QueuedToken);
          throw syntaxError('syntax.expected_token', { token: ')' }, rangeOf(at, at));
        }
        return value;
      } finally {
        this.#depth--;
      }
    }
    if (tok.kind === 'number') {
      this.#take();
      this.#steps.charge(1, range);
      return preprocessorInteger(tok);
    }
    if (tok.kind === 'character') {
      this.#take();
      this.#steps.charge(1, range);
      return { value: BigInt(characterValue(tok)), unsigned: false };
    }
    if (tok.kind === 'identifier') {
      this.#take();
      this.#steps.charge(1, range);
      identifierName(tok);
      return { value: 0n, unsigned: false };
    }
    if (tok.kind === 'string') {
      throw new DiagnosticError({ code: 'type.expected_integer', args: { type: 'char *' }, range });
    }
    if (tok.kind === 'other') {
      throw strayError(tok);
    }
    throw syntaxError('syntax.expected_expression', {}, range);
  }
}

const BINARY_LEVELS: readonly (readonly string[])[] = [
  ['||'],
  ['&&'],
  ['|'],
  ['^'],
  ['&'],
  ['==', '!='],
  ['<', '<=', '>', '>='],
  ['<<', '>>'],
  ['+', '-'],
  ['*', '/', '%'],
];

function applyBinaryOp(
  op: string,
  left: IfValue,
  right: IfValue,
  evaluate: boolean,
  range: Range,
): IfValue {
  if (op === '<<' || op === '>>') {
    const unsigned = left.unsigned;
    if (!evaluate) return { value: 0n, unsigned };
    if (right.value < 0n || right.value >= 64n) {
      throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
    }
    if (op === '<<') {
      if (unsigned) return { value: (left.value << right.value) & UINTMAX_MASK, unsigned: true };
      if (left.value < 0n) {
        throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
      }
      const shifted = left.value << right.value;
      if (shifted > INTMAX_MAX) {
        throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
      }
      return { value: shifted, unsigned: false };
    }
    return { value: left.value >> right.value, unsigned };
  }

  const unsigned = left.unsigned || right.unsigned;
  const lv = unsigned ? left.value & UINTMAX_MASK : left.value;
  const rv = unsigned ? right.value & UINTMAX_MASK : right.value;

  switch (op) {
    case '==':
      return { value: lv === rv ? 1n : 0n, unsigned: false };
    case '!=':
      return { value: lv !== rv ? 1n : 0n, unsigned: false };
    case '<':
      return { value: lv < rv ? 1n : 0n, unsigned: false };
    case '<=':
      return { value: lv <= rv ? 1n : 0n, unsigned: false };
    case '>':
      return { value: lv > rv ? 1n : 0n, unsigned: false };
    case '>=':
      return { value: lv >= rv ? 1n : 0n, unsigned: false };
    case '|':
      return { value: unsigned ? (lv | rv) & UINTMAX_MASK : lv | rv, unsigned };
    case '^':
      return { value: unsigned ? (lv ^ rv) & UINTMAX_MASK : lv ^ rv, unsigned };
    case '&':
      return { value: unsigned ? lv & rv & UINTMAX_MASK : lv & rv, unsigned };
  }

  if (!evaluate) return { value: 0n, unsigned };

  switch (op) {
    case '+':
      return unsigned
        ? { value: (lv + rv) & UINTMAX_MASK, unsigned: true }
        : checkSigned(lv + rv, range);
    case '-':
      return unsigned
        ? { value: (lv - rv) & UINTMAX_MASK, unsigned: true }
        : checkSigned(lv - rv, range);
    case '*':
      return unsigned
        ? { value: (lv * rv) & UINTMAX_MASK, unsigned: true }
        : checkSigned(lv * rv, range);
    case '/':
      if (rv === 0n) throw new DiagnosticError({ code: 'type.not_constant', args: {}, range });
      if (!unsigned && lv === INTMAX_MIN && rv === -1n) {
        throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
      }
      return { value: lv / rv, unsigned };
    case '%':
      if (rv === 0n) throw new DiagnosticError({ code: 'type.not_constant', args: {}, range });
      if (!unsigned && lv === INTMAX_MIN && rv === -1n) {
        throw new DiagnosticError({ code: 'type.constant_overflow', args: {}, range });
      }
      return { value: lv % rv, unsigned };
    default:
      throw new Error(`unexpected binary operator: ${op}`);
  }
}

function evalIfExpression(
  tokens: readonly QueuedToken[],
  directiveName: string,
  steps: Steps,
  nesting: number,
): boolean {
  return new IfExpressionEvaluator(tokens, steps, nesting).evaluate(directiveName);
}
