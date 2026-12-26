// The parser of the C that 0.5 accepts. Every function is a generator, so parsing pauses between
// slices like the run does (design/engine.md#before-the-run). One step per syntax node built.
import type {
  AssignOperator,
  BaseSpecifier,
  BinaryOperator,
  Block,
  Declaration,
  Declarator,
  DeclaratorPart,
  Enumerator,
  Expression,
  FunctionDefinition,
  Include,
  Initializer,
  InitializerItem,
  MemberDesignatorPart,
  Parameter,
  Parameters,
  Statement,
  StaticAssert,
  StructBodyItem,
  StructDeclarator,
  TranslationUnit,
  TypeName,
} from './ast';
import { DiagnosticError, type Range, type SyntaxCode } from './diagnostic';
import type { Steps } from './steps';
import type { Keyword, Token, TokenStream } from './tokens';
import { type BaseType, HEADER_TYPES, INT_TYPE, scalarType } from './types';

type Gen<T> = Generator<void, T, void>;

/** A declarator before it is known to have a name: in a parameter it may not. */
type NamedDeclarator = Omit<Declarator, 'name'> & { name?: string };

/** Keywords that start a declaration: specifiers, qualifiers, storage classes, `_Static_assert`. */
const DECLARATION_KEYWORDS: ReadonlySet<string> = new Set([
  ...['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', '_Bool'],
  ...['_Complex', '_Imaginary', 'struct', 'union', 'enum', 'typedef', 'extern', 'static', 'auto'],
  ...['register', 'const', 'restrict', 'volatile', '_Atomic', 'inline', '_Noreturn'],
  ...['_Thread_local', '_Alignas', '_Static_assert'],
]);

const UNSUPPORTED_SPECIFIERS: ReadonlySet<string> = new Set([
  ...['auto', 'register', 'inline', '_Noreturn'],
  ...['_Thread_local', '_Alignas', '_Atomic', '_Complex', '_Imaginary', 'volatile', 'restrict'],
]);

/** Binary operators by precedence, loosest first. */
const PRECEDENCE: ReadonlyMap<string, number> = new Map([
  ['||', 1],
  ['&&', 2],
  ['|', 3],
  ['^', 4],
  ['&', 5],
  ['==', 6],
  ['!=', 6],
  ['<', 7],
  ['>', 7],
  ['<=', 7],
  ['>=', 7],
  ['<<', 8],
  ['>>', 8],
  ['+', 9],
  ['-', 9],
  ['*', 10],
  ['/', 10],
  ['%', 10],
]);

/** GNU extension keywords: in C11 they are reserved identifiers. */
const EXTENSION_NAMES: ReadonlySet<string> = new Set([
  ...['__attribute__', '__attribute', '__typeof__', '__typeof', '__extension__', '__asm__'],
  ...['__asm', '__builtin_va_arg', '__label__', '__auto_type'],
]);

const ASSIGN: ReadonlySet<string> = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
]);

export function span(first: Range, last: Range): Range {
  return first.file === last.file ? { file: first.file, start: first.start, end: last.end } : first;
}

function syntaxError(code: SyntaxCode, range: Range, args: Record<string, string> = {}) {
  return new DiagnosticError({ code, args, range });
}

function unsupported(construct: string, range: Range): DiagnosticError {
  return new DiagnosticError({ code: 'unsupported.construct', args: { construct }, range });
}

function hasFunctionPointer(parts: readonly DeclaratorPart[], inParamOrTypeName: boolean): boolean {
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as DeclaratorPart;
    if (part.kind === 'function') {
      if (inParamOrTypeName) return true;
      for (let j = 0; j < i; j++) {
        if (parts[j]?.kind === 'pointer') return true;
      }
    }
  }
  return false;
}

function drain<T>(generator: Generator<void, T, void>): T {
  for (;;) {
    const result = generator.next();
    if (result.done) return result.value;
  }
}

export class Parser {
  /** The step count at which the parser pauses until the next slice. */
  pauseAt = 0;
  readonly #tokens: TokenStream;
  readonly #steps: Steps;
  readonly #nesting: number;
  readonly #debug: boolean;
  readonly #buffer: Token[] = [];
  /** Scopes of typedef names (`true` = typedef, `false` = shadowed by an ordinary identifier). */
  readonly #typedefScopes: Map<string, boolean>[] = [new Map()];
  #hasOffsetof = false;
  #depth = 0;

  constructor(tokens: TokenStream, steps: Steps, nesting: number, options?: { debug?: boolean }) {
    this.#tokens = tokens;
    this.#steps = steps;
    this.#nesting = nesting;
    this.#debug = options?.debug ?? false;
  }

  /** Parses a single debugger expression using seeded typedef names and verifies `eof`. */
  parseExpression(typedefs: ReadonlyMap<string, boolean>, hasOffsetof: boolean): Expression {
    this.#resetForDebug(typedefs, hasOffsetof);
    const expression = drain(this.#expression());
    const next = this.#peek();
    if (next.kind !== 'eof') {
      throw syntaxError('syntax.expected_expression', next.range);
    }
    return expression;
  }

  /** Parses a single abstract type name using seeded typedef names and verifies `eof`. */
  parseTypeName(typedefs: ReadonlyMap<string, boolean>, hasOffsetof: boolean): TypeName {
    this.#resetForDebug(typedefs, hasOffsetof);
    const typeName = drain(this.#typeName());
    const next = this.#peek();
    if (next.kind !== 'eof') {
      throw syntaxError('syntax.expected_type', next.range);
    }
    return typeName;
  }

  #resetForDebug(typedefs: ReadonlyMap<string, boolean>, hasOffsetof: boolean): void {
    this.pauseAt = Number.POSITIVE_INFINITY;
    this.#typedefScopes.length = 0;
    this.#typedefScopes.push(new Map(typedefs));
    this.#hasOffsetof = hasOffsetof;
    this.#depth = 0;
  }

  *parse(): Gen<TranslationUnit> {
    const items: TranslationUnit['items'] = [];
    const first = this.#peek();
    while (this.#peek().kind !== 'eof') {
      const token = this.#peek();
      if (token.kind === 'include') items.push(yield* this.#include());
      else if (this.#isKeyword('_Static_assert')) items.push(yield* this.#staticAssert());
      else if (this.#startsDeclaration()) items.push(yield* this.#declaration(true));
      else if (token.kind === 'identifier') throw syntaxError('syntax.expected_type', token.range);
      else throw syntaxError('syntax.expected_declaration', token.range);
    }
    const eof = this.#peek();
    const file = eof.range.file;
    const range =
      first.range.file === file
        ? span(first.range, eof.range)
        : { file, start: { line: 1, column: 1 }, end: eof.range.end };
    return { file, items, range };
  }

  // Tokens and typedef scopes.

  #peek(ahead = 0): Token {
    while (this.#buffer.length <= ahead) {
      const token = this.#tokens.next();
      if (token.kind === 'identifier' && EXTENSION_NAMES.has(token.name)) {
        throw this.#extension(token);
      }
      this.#buffer.push(token);
    }
    return this.#buffer[ahead] as Token;
  }

  #isTypedef(name: string): boolean {
    for (let i = this.#typedefScopes.length - 1; i >= 0; i--) {
      const scope = this.#typedefScopes[i];
      if (scope?.has(name)) return scope.get(name) === true;
    }
    return false;
  }

  #addTypedef(name: string): void {
    this.#typedefScopes[this.#typedefScopes.length - 1]?.set(name, true);
  }

  #shadowName(name: string): void {
    this.#typedefScopes[this.#typedefScopes.length - 1]?.set(name, false);
  }

  /**
   * A GNU extension keyword, with its parenthesized operand when it has one. It reads ahead
   * without pausing, within the source size limit, and always ends the run.
   */
  #extension(name: Token): DiagnosticError {
    let last = name;
    let next = this.#tokens.next();
    if (next.kind === 'punctuator' && next.punctuator === '(') {
      for (let depth = 0; next.kind !== 'eof'; next = this.#tokens.next()) {
        last = next;
        if (next.kind !== 'punctuator') continue;
        if (next.punctuator === '(') depth++;
        else if (next.punctuator === ')' && --depth === 0) break;
      }
    }
    return unsupported('extension', span(name.range, last.range));
  }

  *#take(): Gen<Token> {
    const token = this.#peek();
    if (token.kind !== 'eof') this.#buffer.shift();
    yield* this.#pause();
    return token;
  }

  *#pause(): Gen<void> {
    if (this.#steps.used >= this.pauseAt) yield;
  }

  #is(punctuator: string, ahead = 0): boolean {
    const token = this.#peek(ahead);
    return token.kind === 'punctuator' && token.punctuator === punctuator;
  }

  #isKeyword(keyword: Keyword, ahead = 0): boolean {
    const token = this.#peek(ahead);
    return token.kind === 'keyword' && token.keyword === keyword;
  }

  #scopedPrefixTokens(ahead = 0): number {
    if (!this.#debug) return 0;
    const first = this.#peek(ahead);
    if (first.kind === 'debug_scope' && this.#is('::', ahead + 1)) return 1;
    if (first.kind === 'identifier' && this.#is('::', ahead + 1)) return 1;
    if (first.kind === 'identifier' || first.kind === 'keyword') {
      let k = 1;
      while (this.#is('.', ahead + k)) {
        const next = this.#peek(ahead + k + 1);
        if (next.kind !== 'identifier' && next.kind !== 'keyword') break;
        k += 2;
      }
      if (k > 1 && this.#is('::', ahead + k)) return k;
    }
    return 0;
  }

  #startsDeclaration(ahead = 0): boolean {
    if (this.#debug && this.#scopedPrefixTokens(ahead) > 0) return false;
    const token = this.#peek(ahead);
    if (token.kind === 'keyword') return DECLARATION_KEYWORDS.has(token.keyword);
    return token.kind === 'identifier' && this.#isTypedef(token.name);
  }

  *#expect(punctuator: string): Gen<Token> {
    if (!this.#is(punctuator)) {
      throw syntaxError('syntax.expected_token', this.#peek().range, { token: punctuator });
    }
    return yield* this.#take();
  }

  /** Takes a bracketed group from its opening token to the matching closing one. */
  *#skipGroup(): Gen<Token> {
    const open = (yield* this.#take()) as Token & { kind: 'punctuator' };
    const close = open.punctuator === '(' ? ')' : open.punctuator === '[' ? ']' : '}';
    let depth = 1;
    for (;;) {
      const token = this.#peek();
      if (token.kind === 'eof') {
        throw syntaxError('syntax.expected_token', token.range, { token: close });
      }
      yield* this.#take();
      if (token.kind !== 'punctuator') continue;
      if (token.punctuator === open.punctuator) depth++;
      else if (token.punctuator === close && --depth === 0) return token;
    }
  }

  /** One step for a syntax node, charged at its range; then the node. */
  *#node<T extends { range: Range }>(node: T): Gen<T> {
    this.#steps.charge(1, node.range);
    yield* this.#pause();
    return node;
  }

  /** One level deeper; past the nesting limit, ends with `limit.nesting`. */
  #enter(range: Range): void {
    if (++this.#depth > this.#nesting) {
      throw new DiagnosticError({ code: 'limit.nesting', args: { limit: this.#nesting }, range });
    }
  }

  #leave(levels = 1): void {
    this.#depth -= levels;
  }

  // Declarations.

  *#include(): Gen<Include> {
    const token = (yield* this.#take()) as Token & { kind: 'include' };
    if (token.header === 'stddef.h') this.#hasOffsetof = true;
    const types = HEADER_TYPES.get(token.header);
    if (types !== undefined) {
      const scope = this.#typedefScopes[this.#typedefScopes.length - 1];
      for (const name of Object.keys(types)) scope?.set(name, true);
    }
    return yield* this.#node({ kind: 'include', header: token.header, range: token.range });
  }

  *#staticAssert(): Gen<StaticAssert> {
    const start = yield* this.#take();
    this.#enter(start.range);
    yield* this.#expect('(');
    const test = yield* this.#conditional();
    yield* this.#expect(',');
    const messageToken = this.#peek();
    if (messageToken.kind !== 'string') {
      throw syntaxError('syntax.expected_string', messageToken.range);
    }
    yield* this.#take();
    yield* this.#expect(')');
    const end = yield* this.#expect(';');
    this.#leave();
    return yield* this.#node({
      kind: 'static_assert',
      test,
      message: messageToken.bytes,
      range: span(start.range, end.range),
    });
  }

  /**
   * Parses declaration specifiers: scalars, `struct`/`union`/`enum`, `typedef` names, `const`,
   * and optional storage class (`static`, `extern` or `typedef`).
   */
  *#specifiers(
    allowStorage: boolean,
  ): Gen<{ typeName: TypeName; storage?: 'static' | 'extern' | 'typedef'; storageRange?: Range }> {
    let storage: 'static' | 'extern' | 'typedef' | undefined;
    let storageRange: Range | undefined;
    let isConst = false;
    let baseSpec: 'void' | '_Bool' | 'char' | 'int' | 'float' | 'double' | 'custom' | undefined;
    let customSpec: BaseSpecifier | undefined;
    let sign: 'signed' | 'unsigned' | undefined;
    let size: 'short' | 'long' | 'long long' | undefined;
    let first: Range | undefined;
    let last: Range | undefined;

    for (;;) {
      const token = this.#peek();
      if (token.kind === 'identifier') {
        // A typedef name is only a type specifier before any other type specifier is seen.
        if (baseSpec !== undefined || sign !== undefined || size !== undefined) break;
        if (!this.#isTypedef(token.name)) break;
        yield* this.#take();
        baseSpec = 'custom';
        customSpec = { kind: 'typedef_ref', name: token.name, range: token.range };
        first ??= token.range;
        last = token.range;
        continue;
      }
      if (token.kind !== 'keyword' || !DECLARATION_KEYWORDS.has(token.keyword)) break;
      const kw = token.keyword;
      if (kw === '_Static_assert') break;
      if (UNSUPPORTED_SPECIFIERS.has(kw)) throw yield* this.#keywordConstruct();

      if (kw === 'struct' || kw === 'union' || kw === 'enum') {
        if (baseSpec !== undefined || sign !== undefined || size !== undefined) {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        yield* this.#take();
        customSpec =
          kw === 'enum'
            ? yield* this.#parseEnumSpecifier(token)
            : yield* this.#parseRecordSpecifier(kw, token);
        baseSpec = 'custom';
        first ??= customSpec.range;
        last = customSpec.range;
        continue;
      }

      yield* this.#take();
      first ??= token.range;
      last = token.range;

      if (kw === 'static' || kw === 'extern' || kw === 'typedef') {
        if (!allowStorage || storage !== undefined) {
          throw syntaxError('syntax.invalid_storage_class', token.range);
        }
        storage = kw;
        storageRange = token.range;
      } else if (kw === 'const') {
        isConst = true;
      } else if (kw === 'signed' || kw === 'unsigned') {
        if (sign !== undefined || baseSpec === 'custom') {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        sign = kw;
      } else if (kw === 'short') {
        if (size !== undefined || baseSpec === 'custom') {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        size = 'short';
      } else if (kw === 'long') {
        if (baseSpec === 'double') throw unsupported('long_double', span(first, token.range));
        if (size === 'short' || size === 'long long' || baseSpec === 'custom') {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        size = size === 'long' ? 'long long' : 'long';
      } else if (kw === 'double') {
        if (size === 'long') throw unsupported('long_double', span(first, token.range));
        if (baseSpec !== undefined) {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        baseSpec = 'double';
      } else {
        // void, _Bool, char, int, float
        if (baseSpec !== undefined) {
          throw syntaxError('syntax.invalid_type_specifiers', token.range);
        }
        baseSpec = kw as 'void' | '_Bool' | 'char' | 'int' | 'float';
      }
    }

    if (baseSpec === undefined && sign === undefined && size === undefined) {
      throw syntaxError('syntax.expected_type', this.#peek().range);
    }

    const wholeRange = span(first as Range, last as Range);
    let specifier: BaseSpecifier;
    if (customSpec !== undefined) {
      specifier = isConst ? { ...customSpec, const: true } : customSpec;
    } else {
      const base = resolveScalarBase(
        baseSpec as Exclude<typeof baseSpec, 'custom'>,
        sign,
        size,
        last as Range,
      );
      specifier = {
        kind: 'scalar',
        base,
        ...(isConst && { const: true }),
        range: wholeRange,
      };
    }
    return {
      typeName: {
        kind: 'type_name',
        specifier,
        parts: [],
        range: wholeRange,
      },
      ...(storage !== undefined && { storage, storageRange }),
    };
  }

  *#parseRecordSpecifier(
    recordKind: 'struct' | 'union',
    startToken: Token,
  ): Gen<BaseSpecifier & { kind: 'record' }> {
    let tag: string | undefined;
    let tagRange: Range | undefined;
    let lastRange = startToken.range;
    const maybeTag = this.#peek();
    if (maybeTag.kind === 'identifier') {
      yield* this.#take();
      tag = maybeTag.name;
      tagRange = maybeTag.range;
      lastRange = maybeTag.range;
    }
    if (!this.#is('{')) {
      if (tag === undefined) {
        throw syntaxError('syntax.expected_identifier', this.#peek().range);
      }
      return {
        kind: 'record',
        recordKind,
        tag,
        ...(tagRange !== undefined && { tagRange }),
        range: span(startToken.range, lastRange),
      };
    }
    if (this.#debug) throw syntaxError('syntax.expected_type', this.#peek().range);
    const open = yield* this.#take();
    this.#enter(open.range);
    const items: StructBodyItem[] = [];
    let hasMemberDecl = false;
    while (!this.#is('}')) {
      const tok = this.#peek();
      if (tok.kind === 'eof') {
        throw syntaxError('syntax.expected_token', tok.range, { token: '}' });
      }
      if (this.#isKeyword('_Static_assert')) {
        items.push(yield* this.#staticAssert());
        continue;
      }
      const { typeName } = yield* this.#specifiers(false);
      if (this.#is(';')) {
        const semi = yield* this.#take();
        const spec = typeName.specifier;
        if (spec.kind === 'record' && spec.tag === undefined && spec.items !== undefined) {
          throw unsupported('anonymous_member', span(typeName.range, semi.range));
        }
        throw syntaxError('syntax.empty_declaration', span(typeName.range, semi.range));
      }
      if (this.#is(':')) {
        yield* this.#take();
        const width = yield* this.#conditional();
        throw unsupported('bit_field', span(typeName.range, width.range));
      }
      const declarators: StructDeclarator[] = [];
      for (;;) {
        if (this.#is(':')) {
          yield* this.#take();
          const width = yield* this.#conditional();
          throw unsupported('bit_field', span(typeName.range, width.range));
        }
        const declStart = this.#peek();
        const decl = (yield* this.#declarator(false)) as Declarator;
        if (hasFunctionPointer(decl.parts, false)) {
          throw unsupported('function_pointer', span(typeName.range, decl.range));
        }
        if (this.#is(':')) {
          yield* this.#take();
          const width = yield* this.#conditional();
          throw unsupported('bit_field', span(declStart.range, width.range));
        }
        declarators.push(
          yield* this.#node({
            name: decl.name,
            nameRange: decl.nameRange,
            parts: decl.parts,
            range: decl.range,
          }),
        );
        if (!this.#is(',')) break;
        yield* this.#take();
      }
      const semi = yield* this.#expect(';');
      hasMemberDecl = true;
      items.push({
        kind: 'member_decl',
        type: typeName,
        declarators,
        range: span(typeName.range, semi.range),
      });
    }
    const close = yield* this.#take();
    this.#leave();
    if (!hasMemberDecl) {
      throw syntaxError('syntax.empty_struct', span(startToken.range, close.range));
    }
    return {
      kind: 'record',
      recordKind,
      ...(tag !== undefined && { tag, tagRange }),
      items,
      range: span(startToken.range, close.range),
    };
  }

  *#parseEnumSpecifier(startToken: Token): Gen<BaseSpecifier & { kind: 'enum' }> {
    let tag: string | undefined;
    let tagRange: Range | undefined;
    let lastRange = startToken.range;
    const maybeTag = this.#peek();
    if (maybeTag.kind === 'identifier') {
      yield* this.#take();
      tag = maybeTag.name;
      tagRange = maybeTag.range;
      lastRange = maybeTag.range;
    }
    if (!this.#is('{')) {
      if (tag === undefined) {
        throw syntaxError('syntax.expected_identifier', this.#peek().range);
      }
      return {
        kind: 'enum',
        tag,
        ...(tagRange !== undefined && { tagRange }),
        range: span(startToken.range, lastRange),
      };
    }
    if (this.#debug) throw syntaxError('syntax.expected_type', this.#peek().range);
    const open = yield* this.#take();
    this.#enter(open.range);
    if (this.#is('}')) {
      const close = yield* this.#take();
      this.#leave();
      throw syntaxError('syntax.empty_enum', span(startToken.range, close.range));
    }
    const enumerators: Enumerator[] = [];
    while (!this.#is('}')) {
      const ident = this.#peek();
      if (ident.kind !== 'identifier') {
        throw syntaxError('syntax.expected_identifier', ident.range);
      }
      yield* this.#take();
      let value: Expression | undefined;
      let endRange = ident.range;
      if (this.#is('=')) {
        yield* this.#take();
        value = yield* this.#conditional();
        endRange = value.range;
      }
      this.#shadowName(ident.name);
      enumerators.push(
        yield* this.#node({
          name: ident.name,
          nameRange: ident.range,
          ...(value !== undefined && { value }),
          range: span(ident.range, endRange),
        }),
      );
      if (!this.#is(',')) break;
      yield* this.#take();
    }
    const close = yield* this.#expect('}');
    this.#leave();
    return {
      kind: 'enum',
      ...(tag !== undefined && { tag, tagRange }),
      enumerators,
      range: span(startToken.range, close.range),
    };
  }

  /** Parses an abstract type name for casts, `sizeof(type)`, `_Alignof(type)`, and `offsetof`. */
  *#typeName(): Gen<TypeName> {
    const { typeName } = yield* this.#specifiers(false);
    const declarator = yield* this.#declarator(true);
    if (declarator.name !== undefined) {
      throw syntaxError('syntax.expected_token', declarator.nameRange, { token: ')' });
    }
    const whole =
      declarator.parts.length > 0 ? span(typeName.range, declarator.range) : typeName.range;
    if (hasFunctionPointer(declarator.parts, true)) {
      throw unsupported('function_pointer', whole);
    }
    return {
      kind: 'type_name',
      specifier: typeName.specifier,
      parts: declarator.parts,
      range: whole,
    };
  }

  /** A keyword construct not supported at all or in a later phase, keyed by its keyword. */
  *#keywordConstruct(): Gen<DiagnosticError> {
    const token = (yield* this.#take()) as Token & { kind: 'keyword' };
    const keyword = token.keyword;
    let last: Token = token;
    if (
      (keyword === '_Alignas' || keyword === '_Atomic' || keyword === '_Generic') &&
      this.#is('(')
    ) {
      last = yield* this.#skipGroup();
    }
    return unsupported(keyword, span(token.range, last.range));
  }

  /** A declaration, or at file scope a function definition. */
  *#declaration(fileScope: boolean, inFor = false): Gen<Declaration | FunctionDefinition> {
    const start = this.#peek();
    const { typeName, storage, storageRange } = yield* this.#specifiers(true);
    if (inFor && storage !== undefined) {
      throw syntaxError('syntax.invalid_storage_class', storageRange as Range);
    }
    if (this.#is(';')) {
      const semi = yield* this.#take();
      if (storage === 'static' || storage === 'extern') {
        throw syntaxError('syntax.invalid_storage_class', storageRange as Range);
      }
      const spec = typeName.specifier;
      const declaresTagOrEnum =
        storage === undefined &&
        ((spec.kind === 'record' && spec.tag !== undefined) ||
          (spec.kind === 'enum' && (spec.tag !== undefined || spec.enumerators !== undefined)));
      if (!declaresTagOrEnum) {
        throw syntaxError('syntax.empty_declaration', span(start.range, semi.range));
      }
      return yield* this.#node({
        kind: 'declaration',
        type: typeName,
        declarators: [],
        range: span(start.range, semi.range),
      });
    }
    const declarators: Declarator[] = [];
    for (;;) {
      const declarator = (yield* this.#declarator(false)) as Declarator;
      if (hasFunctionPointer(declarator.parts, false)) {
        throw unsupported('function_pointer', span(start.range, declarator.range));
      }
      const firstPart = declarator.parts[0];
      if (firstPart?.kind === 'function' && declarators.length === 0 && this.#is('{')) {
        if (storage === 'typedef') {
          throw syntaxError('syntax.invalid_storage_class', storageRange as Range);
        }
        if (!fileScope || firstPart.params.variadic) {
          const whole = span(start.range, (yield* this.#skipGroup()).range);
          throw unsupported(fileScope ? 'variadic_function' : 'extension', whole);
        }
        this.#shadowName(declarator.name);
        this.#typedefScopes.push(new Map());
        for (const param of firstPart.params.params) {
          if (param.name !== undefined) this.#shadowName(param.name);
        }
        const body = yield* this.#block(false);
        this.#typedefScopes.pop();
        return yield* this.#node({
          kind: 'function',
          ...(storage !== undefined && { storage }),
          type: typeName,
          declarator,
          body,
          range: span(start.range, body.range),
        });
      }
      if (storage === 'typedef') this.#addTypedef(declarator.name);
      else if (!fileScope) this.#shadowName(declarator.name);
      if (this.#is('=')) {
        yield* this.#take();
        declarator.init = yield* this.#initializer();
        declarator.range = span(declarator.range, declarator.init.range);
      }
      declarators.push(yield* this.#node(declarator));
      if (!this.#is(',')) break;
      yield* this.#take();
    }
    const end = yield* this.#expect(';');
    const range = span(start.range, end.range);
    return yield* this.#node({
      kind: 'declaration',
      ...(storage !== undefined && { storage }),
      type: typeName,
      declarators,
      range,
    });
  }

  /**
   * A declarator or abstract declarator: `* [const]` chains, grouped `(...)`, `[size]` arrays,
   * and `(params)` function parameter lists. `parts` are returned innermost-first.
   */
  *#declarator(abstract: boolean): Gen<NamedDeclarator> {
    const start = this.#peek();
    let levels = 1;
    this.#enter(start.range);

    const pointers: (DeclaratorPart & { kind: 'pointer' })[] = [];
    let last: Range | undefined;
    while (this.#is('*')) {
      const star = yield* this.#take();
      this.#enter(star.range);
      levels++;
      let isConst = false;
      let ptrLast = star.range;
      for (;;) {
        const q = this.#peek();
        if (q.kind !== 'keyword') break;
        if (q.keyword === 'const') {
          yield* this.#take();
          isConst = true;
          ptrLast = q.range;
        } else if (
          q.keyword === 'volatile' ||
          q.keyword === 'restrict' ||
          q.keyword === '_Atomic'
        ) {
          throw yield* this.#keywordConstruct();
        } else {
          break;
        }
      }
      pointers.push({ kind: 'pointer', const: isConst, range: span(star.range, ptrLast) });
      last = ptrLast;
    }

    let name: string | undefined;
    let nameRange = this.#peek().range;
    let innerParts: DeclaratorPart[] = [];
    const directStart = this.#peek();

    if (directStart.kind === 'identifier') {
      yield* this.#take();
      name = directStart.name;
      nameRange = directStart.range;
      last = directStart.range;
    } else if (
      this.#is('(') &&
      (!abstract || (!this.#is(')', 1) && !this.#is('...', 1) && !this.#startsDeclaration(1)))
    ) {
      yield* this.#take();
      const inner = yield* this.#declarator(abstract);
      ({ name, nameRange, parts: innerParts } = inner);
      last = (yield* this.#expect(')')).range;
    } else if (!abstract) {
      throw syntaxError('syntax.expected_identifier', directStart.range);
    }

    const postfix: DeclaratorPart[] = [];
    while (this.#is('[') || this.#is('(')) {
      if (this.#is('[')) {
        const open = yield* this.#take();
        this.#enter(open.range);
        levels++;
        if (this.#is('*') && this.#is(']', 1)) {
          yield* this.#take();
          const close = yield* this.#take();
          throw unsupported('vla', span(open.range, close.range));
        }
        const maybeQual = this.#peek();
        if (
          maybeQual.kind === 'keyword' &&
          (maybeQual.keyword === 'volatile' ||
            maybeQual.keyword === 'restrict' ||
            maybeQual.keyword === '_Atomic')
        ) {
          throw yield* this.#keywordConstruct();
        }
        const size = this.#is(']') ? undefined : yield* this.#assignment();
        const close = yield* this.#expect(']');
        postfix.push({
          kind: 'array',
          ...(size !== undefined && { size }),
          range: span(open.range, close.range),
        });
        last = close.range;
      } else {
        this.#enter(this.#peek().range);
        levels++;
        const params = yield* this.#parameters();
        postfix.push({ kind: 'function', params, range: params.range });
        last = params.range;
      }
    }

    this.#leave(levels);
    const parts: DeclaratorPart[] = [...innerParts, ...postfix, ...pointers.reverse()];
    return {
      ...(name !== undefined && { name }),
      nameRange,
      parts,
      range: last === undefined ? start.range : span(start.range, last),
    } as NamedDeclarator;
  }

  /** A parameter list. An identifier list is an old-style (K&R) declarator. */
  *#parameters(): Gen<Parameters> {
    const open = yield* this.#take();
    const params: Parameter[] = [];
    let variadic = false;
    if (this.#isKeyword('void') && this.#is(')', 1)) yield* this.#take();
    else {
      const firstParam = this.#peek();
      if (firstParam.kind === 'identifier' && !this.#isTypedef(firstParam.name)) {
        let close: Token = firstParam;
        while (!this.#is(')') && this.#peek().kind !== 'eof') close = yield* this.#take();
        if (this.#is(')')) close = yield* this.#take();
        throw unsupported('old_style_definition', span(open.range, close.range));
      } else if (!this.#is(')')) {
        for (;;) {
          if (params.length > 0 && this.#is('...')) {
            yield* this.#take();
            variadic = true;
            break;
          }
          params.push(yield* this.#parameter());
          if (!this.#is(',')) break;
          yield* this.#take();
        }
      }
    }
    const close = yield* this.#expect(')');
    return yield* this.#node({ params, variadic, range: span(open.range, close.range) });
  }

  *#parameter(): Gen<Parameter> {
    const start = this.#peek();
    const { typeName } = yield* this.#specifiers(false);
    const declarator = yield* this.#declarator(true);
    const typeRange =
      declarator.parts.length > 0 ? span(typeName.range, declarator.range) : typeName.range;
    const range = declarator.name === undefined ? typeRange : span(start.range, declarator.range);
    if (hasFunctionPointer(declarator.parts, true)) {
      throw unsupported('function_pointer', range);
    }
    return yield* this.#node({
      type: {
        kind: 'type_name',
        specifier: typeName.specifier,
        parts: declarator.parts,
        range: typeRange,
      },
      ...(declarator.name !== undefined && { name: declarator.name }),
      range,
    });
  }

  /** An initializer: an expression, or a braced list (with optional designators). */
  *#initializer(): Gen<Initializer> {
    if (!this.#is('{')) return yield* this.#assignment();
    const open = this.#peek();
    this.#enter(open.range);
    yield* this.#take();
    const items: InitializerItem[] = [];
    while (!this.#is('}')) {
      let designators: MemberDesignatorPart[] | undefined;
      if (this.#is('.') || this.#is('[')) {
        designators = yield* this.#designatorChain(false);
        yield* this.#expect('=');
      }
      const value = yield* this.#initializer();
      const range =
        designators !== undefined
          ? span((designators[0] as MemberDesignatorPart).range, value.range)
          : value.range;
      items.push({ ...(designators !== undefined && { designators }), value, range });
      if (!this.#is(',')) break;
      yield* this.#take();
    }
    if (items.length === 0) throw syntaxError('syntax.expected_expression', this.#peek().range);
    const close = yield* this.#expect('}');
    this.#leave();
    return yield* this.#node({ kind: 'list', items, range: span(open.range, close.range) });
  }

  *#designatorChain(requireLeadingField: boolean): Gen<MemberDesignatorPart[]> {
    const parts: MemberDesignatorPart[] = [];
    if (requireLeadingField) {
      const ident = this.#peek();
      if (ident.kind !== 'identifier') {
        throw syntaxError('syntax.expected_identifier', ident.range);
      }
      yield* this.#take();
      parts.push({ kind: 'field', name: ident.name, range: ident.range });
    }
    while (this.#is('.') || this.#is('[')) {
      if (this.#is('.')) {
        const dot = yield* this.#take();
        const ident = this.#peek();
        if (ident.kind !== 'identifier') {
          throw syntaxError('syntax.expected_identifier', ident.range);
        }
        yield* this.#take();
        parts.push({ kind: 'field', name: ident.name, range: span(dot.range, ident.range) });
      } else {
        const lbrack = yield* this.#take();
        this.#enter(lbrack.range);
        const index = yield* this.#conditional();
        const rbrack = yield* this.#expect(']');
        this.#leave();
        parts.push({ kind: 'index', index, range: span(lbrack.range, rbrack.range) });
      }
    }
    return parts;
  }

  // Statements.

  *#block(pushScope = true): Gen<Block> {
    const open = yield* this.#expect('{');
    this.#enter(open.range);
    if (pushScope) this.#typedefScopes.push(new Map());
    const items: Block['items'] = [];
    while (!this.#is('}')) {
      const token = this.#peek();
      if (token.kind === 'eof') {
        throw syntaxError('syntax.expected_token', token.range, { token: '}' });
      }
      if (token.kind === 'include') items.push(yield* this.#include());
      else if (this.#isKeyword('_Static_assert')) items.push(yield* this.#staticAssert());
      else if (this.#startsDeclaration()) {
        items.push((yield* this.#declaration(false)) as Declaration);
      } else items.push(yield* this.#statement());
    }
    const close = yield* this.#take();
    if (pushScope) this.#typedefScopes.pop();
    this.#leave();
    return yield* this.#node({ kind: 'block', items, range: span(open.range, close.range) });
  }

  *#statement(): Gen<Statement> {
    const start = this.#peek();
    if (this.#is('{')) return yield* this.#block();
    this.#enter(start.range);
    const statement = yield* this.#statementBody(start);
    this.#leave();
    return yield* this.#node(statement);
  }

  *#statementBody(start: Token): Gen<Statement> {
    if (start.kind === 'punctuator' && start.punctuator === ';') {
      yield* this.#take();
      return { kind: 'empty', range: start.range };
    }
    if (start.kind === 'identifier' && this.#is(':', 1)) {
      yield* this.#take();
      throw unsupported('goto', span(start.range, (yield* this.#take()).range));
    }
    if (start.kind === 'identifier' && this.#isTypedef(start.name)) {
      throw syntaxError('syntax.expected_statement', start.range);
    }
    if (start.kind !== 'keyword') return yield* this.#expressionStatement(start);
    if (DECLARATION_KEYWORDS.has(start.keyword)) {
      throw syntaxError('syntax.expected_statement', start.range);
    }
    switch (start.keyword) {
      case 'if': {
        yield* this.#take();
        const test = yield* this.#condition();
        const consequent = yield* this.#statement();
        if (!this.#isKeyword('else')) {
          return { kind: 'if', test, consequent, range: span(start.range, consequent.range) };
        }
        yield* this.#take();
        const otherwise = yield* this.#statement();
        return {
          kind: 'if',
          test,
          consequent,
          alternative: otherwise,
          range: span(start.range, otherwise.range),
        };
      }
      case 'while': {
        yield* this.#take();
        const test = yield* this.#condition();
        const body = yield* this.#statement();
        return { kind: 'while', test, body, range: span(start.range, body.range) };
      }
      case 'do': {
        yield* this.#take();
        const body = yield* this.#statement();
        if (!this.#isKeyword('while')) {
          throw syntaxError('syntax.expected_token', this.#peek().range, { token: 'while' });
        }
        yield* this.#take();
        const test = yield* this.#condition();
        const end = yield* this.#expect(';');
        return { kind: 'do', body, test, range: span(start.range, end.range) };
      }
      case 'for':
        return yield* this.#for(start);
      case 'switch': {
        yield* this.#take();
        const test = yield* this.#condition();
        const body = yield* this.#statement();
        return { kind: 'switch', test, body, range: span(start.range, body.range) };
      }
      case 'case': {
        yield* this.#take();
        const value = yield* this.#conditional();
        if (this.#is('...')) {
          while (!this.#is(':') && this.#peek().kind !== 'eof') yield* this.#take();
          throw unsupported('extension', span(start.range, this.#peek().range));
        }
        const label = span(start.range, (yield* this.#expect(':')).range);
        const body = yield* this.#statement();
        return { kind: 'case', value, body, label, range: span(start.range, body.range) };
      }
      case 'default': {
        yield* this.#take();
        const label = span(start.range, (yield* this.#expect(':')).range);
        const body = yield* this.#statement();
        return { kind: 'default', body, label, range: span(start.range, body.range) };
      }
      case 'break':
      case 'continue': {
        yield* this.#take();
        const end = yield* this.#expect(';');
        return { kind: start.keyword, range: span(start.range, end.range) };
      }
      case 'return': {
        yield* this.#take();
        if (this.#is(';')) {
          return { kind: 'return', range: span(start.range, (yield* this.#take()).range) };
        }
        const value = yield* this.#expression();
        const end = yield* this.#expect(';');
        return { kind: 'return', value, range: span(start.range, end.range) };
      }
      case 'goto': {
        yield* this.#take();
        let last: Token = start;
        if (this.#peek().kind === 'identifier') last = yield* this.#take();
        if (this.#is(';')) last = yield* this.#take();
        throw unsupported('goto', span(start.range, last.range));
      }
      default:
        return yield* this.#expressionStatement(start);
    }
  }

  *#expressionStatement(start: Token): Gen<Statement> {
    const expression = yield* this.#expression();
    const end = yield* this.#expect(';');
    return { kind: 'expression', expression, range: span(start.range, end.range) };
  }

  /** A parenthesized controlling expression. */
  *#condition(): Gen<Expression> {
    yield* this.#expect('(');
    const test = yield* this.#expression();
    yield* this.#expect(')');
    return test;
  }

  *#for(start: Token): Gen<Statement> {
    yield* this.#take();
    yield* this.#expect('(');
    this.#typedefScopes.push(new Map());
    let init: Declaration | Expression | undefined;
    if (this.#isKeyword('_Static_assert')) {
      throw syntaxError('syntax.expected_expression', this.#peek().range);
    }
    if (this.#startsDeclaration()) init = (yield* this.#declaration(false, true)) as Declaration;
    else {
      if (!this.#is(';')) init = yield* this.#expression();
      yield* this.#expect(';');
    }
    const test = this.#is(';') ? undefined : yield* this.#expression();
    yield* this.#expect(';');
    const step = this.#is(')') ? undefined : yield* this.#expression();
    yield* this.#expect(')');
    const body = yield* this.#statement();
    this.#typedefScopes.pop();
    return {
      kind: 'for',
      ...(init !== undefined && { init }),
      ...(test !== undefined && { test }),
      ...(step !== undefined && { step }),
      body,
      range: span(start.range, body.range),
    };
  }

  // Expressions.

  /** The comma operator's operands are nested one level each, like the AST they build. */
  *#expression(): Gen<Expression> {
    let left = yield* this.#assignment();
    let levels = 0;
    while (this.#is(',')) {
      this.#enter((yield* this.#take()).range);
      levels++;
      const right = yield* this.#assignment();
      left = yield* this.#node({
        kind: 'binary',
        operator: ',',
        left,
        right,
        range: span(left.range, right.range),
      });
    }
    this.#leave(levels);
    return left;
  }

  *#assignment(): Gen<Expression> {
    const target = yield* this.#conditional();
    const token = this.#peek();
    if (token.kind !== 'punctuator') return target;
    const operator = token.punctuator;
    if (!ASSIGN.has(operator)) return target;
    yield* this.#take();
    this.#enter(token.range);
    const value = yield* this.#assignment();
    this.#leave();
    return yield* this.#node({
      kind: 'assign',
      operator: operator as AssignOperator,
      target,
      value,
      range: span(target.range, value.range),
    });
  }

  *#conditional(): Gen<Expression> {
    const test = yield* this.#binary(1);
    if (!this.#is('?')) return test;
    this.#enter((yield* this.#take()).range);
    const consequent = yield* this.#expression();
    yield* this.#expect(':');
    const otherwise = yield* this.#conditional();
    this.#leave();
    return yield* this.#node({
      kind: 'conditional',
      test,
      consequent,
      alternative: otherwise,
      range: span(test.range, otherwise.range),
    });
  }

  /** Binary operators by precedence climbing; each operator applied is one level deeper. */
  *#binary(minimum: number): Gen<Expression> {
    let left = yield* this.#cast();
    let levels = 0;
    for (;;) {
      const token = this.#peek();
      if (this.#debug && token.kind === 'punctuator' && token.punctuator === '@') {
        if (11 < minimum) break;
        yield* this.#take();
        this.#enter(token.range);
        levels++;
        const count = yield* this.#binary(12);
        left = yield* this.#node({
          kind: 'slice',
          operand: left,
          count,
          range: span(left.range, count.range),
        });
        continue;
      }
      const precedence = token.kind === 'punctuator' ? PRECEDENCE.get(token.punctuator) : undefined;
      if (precedence === undefined || precedence < minimum) break;
      const operator = (token as Token & { kind: 'punctuator' }).punctuator as BinaryOperator;
      yield* this.#take();
      this.#enter(token.range);
      levels++;
      const right = yield* this.#binary(precedence + 1);
      left = yield* this.#node({
        kind: 'binary',
        operator,
        left,
        right,
        range: span(left.range, right.range),
      });
    }
    this.#leave(levels);
    return left;
  }

  *#cast(): Gen<Expression> {
    if (!this.#is('(') || !this.#startsDeclaration(1)) return yield* this.#unary();
    const open = yield* this.#take();
    this.#enter(open.range);
    const type = yield* this.#typeName();
    yield* this.#expect(')');
    if (this.#is('{')) {
      throw unsupported('compound_literal', span(open.range, (yield* this.#skipGroup()).range));
    }
    const operand = yield* this.#cast();
    this.#leave();
    return yield* this.#node({
      kind: 'cast',
      type,
      operand,
      range: span(open.range, operand.range),
    });
  }

  *#unary(): Gen<Expression> {
    const token = this.#peek();
    if (token.kind === 'keyword') {
      if (token.keyword === 'sizeof') {
        yield* this.#take();
        this.#enter(token.range);
        let operand: TypeName | Expression;
        if (this.#is('(') && this.#startsDeclaration(1)) {
          yield* this.#take();
          const type = yield* this.#typeName();
          const close = yield* this.#expect(')');
          if (this.#is('{')) {
            throw unsupported(
              'compound_literal',
              span(token.range, (yield* this.#skipGroup()).range),
            );
          }
          operand = { ...type, range: span(type.range, close.range) };
        } else {
          operand = yield* this.#unary();
        }
        this.#leave();
        return yield* this.#node({
          kind: 'sizeof',
          operand,
          range: span(token.range, operand.range),
        });
      }
      if (token.keyword === '_Alignof') {
        yield* this.#take();
        this.#enter(token.range);
        yield* this.#expect('(');
        const type = yield* this.#typeName();
        const close = yield* this.#expect(')');
        this.#leave();
        return yield* this.#node({
          kind: 'alignof',
          type,
          range: span(token.range, close.range),
        });
      }
      if (token.keyword === '_Generic') throw yield* this.#keywordConstruct();
      return yield* this.#postfix();
    }
    if (token.kind !== 'punctuator') return yield* this.#postfix();
    const operator = token.punctuator;
    if (operator === '++' || operator === '--') {
      yield* this.#take();
      this.#enter(token.range);
      const operand = yield* this.#unary();
      this.#leave();
      return yield* this.#node({
        kind: 'increment',
        operator,
        prefix: true,
        operand,
        range: span(token.range, operand.range),
      });
    }
    if (!['+', '-', '!', '~', '&', '*'].includes(operator)) return yield* this.#postfix();
    yield* this.#take();
    this.#enter(token.range);
    const operand = yield* this.#cast();
    this.#leave();
    const range = span(token.range, operand.range);
    if (operator === '&') return yield* this.#node({ kind: 'address', operand, range });
    if (operator === '*') return yield* this.#node({ kind: 'deref', operand, range });
    return yield* this.#node({
      kind: 'unary',
      operator: operator as '+' | '-' | '!' | '~',
      operand,
      range,
    });
  }

  /** Calls, subscripts, `.` / `->` member access, and postfix `++` and `--`. */
  *#postfix(): Gen<Expression> {
    let expression = yield* this.#primary();
    let levels = 0;
    for (;;) {
      const token = this.#peek();
      if (token.kind !== 'punctuator') break;
      if (token.punctuator === '[') {
        this.#enter(token.range);
        levels++;
        yield* this.#take();
        const index = yield* this.#expression();
        const close = yield* this.#expect(']');
        expression = yield* this.#node({
          kind: 'subscript',
          left: expression,
          right: index,
          range: span(expression.range, close.range),
        });
        continue;
      }
      if (token.punctuator === '.' || token.punctuator === '->') {
        this.#enter(token.range);
        levels++;
        yield* this.#take();
        const ident = this.#peek();
        if (ident.kind !== 'identifier') {
          throw syntaxError('syntax.expected_identifier', ident.range);
        }
        yield* this.#take();
        expression = yield* this.#node({
          kind: 'member',
          object: expression,
          member: ident.name,
          arrow: token.punctuator === '->',
          memberRange: ident.range,
          range: span(expression.range, ident.range),
        });
        continue;
      }
      if (token.punctuator !== '(' && token.punctuator !== '++' && token.punctuator !== '--') break;
      this.#enter(token.range);
      levels++;
      if (token.punctuator === '(') {
        yield* this.#take();
        const args: Expression[] = [];
        if (!this.#is(')')) {
          for (;;) {
            args.push(yield* this.#assignment());
            if (!this.#is(',')) break;
            yield* this.#take();
          }
        }
        const close = yield* this.#expect(')');
        expression = yield* this.#node({
          kind: 'call',
          callee: expression,
          args,
          range: span(expression.range, close.range),
        });
      } else {
        yield* this.#take();
        expression = yield* this.#node({
          kind: 'increment',
          operator: token.punctuator as '++' | '--',
          prefix: false,
          operand: expression,
          range: span(expression.range, token.range),
        });
      }
    }
    this.#leave(levels);
    return expression;
  }

  *#offsetof(): Gen<Expression> {
    const start = yield* this.#take();
    this.#enter(start.range);
    yield* this.#expect('(');
    const type = yield* this.#typeName();
    yield* this.#expect(',');
    const designator = yield* this.#designatorChain(true);
    const close = yield* this.#expect(')');
    this.#leave();
    return yield* this.#node({
      kind: 'offsetof',
      type,
      designator,
      range: span(start.range, close.range),
    });
  }

  *#primary(): Gen<Expression> {
    if (this.#debug) {
      const prefixLen = this.#scopedPrefixTokens(0);
      if (prefixLen > 0) {
        const firstTok = yield* this.#take();
        let lastScopeTok = firstTok;
        let scope =
          firstTok.kind === 'debug_scope' || firstTok.kind === 'identifier'
            ? firstTok.name
            : firstTok.kind === 'keyword'
              ? firstTok.keyword
              : firstTok.kind === 'punctuator'
                ? firstTok.punctuator
                : '';
        for (let i = 1; i < prefixLen; i++) {
          const part = yield* this.#take();
          lastScopeTok = part;
          if (part.kind === 'identifier') scope += part.name;
          else if (part.kind === 'keyword') scope += part.keyword;
          else if (part.kind === 'punctuator') scope += part.punctuator;
        }
        const quoted = firstTok.kind === 'debug_scope';
        yield* this.#take(); // '::'
        const nameTok = this.#peek();
        if (nameTok.kind !== 'identifier') {
          throw syntaxError('syntax.expected_identifier', nameTok.range);
        }
        yield* this.#take();
        return yield* this.#node({
          kind: 'scoped',
          scope,
          name: nameTok.name,
          ...(quoted && { quoted: true }),
          scopeRange: span(firstTok.range, lastScopeTok.range),
          nameRange: nameTok.range,
          range: span(firstTok.range, nameTok.range),
        });
      }
    }
    const token = this.#peek();
    switch (token.kind) {
      case 'history':
        if (!this.#debug) break;
        yield* this.#take();
        return yield* this.#node({
          kind: 'history',
          prev: token.prev,
          ...(token.index !== undefined && { index: token.index }),
          range: token.range,
        });
      case 'identifier':
        if (token.name === 'offsetof' && this.#hasOffsetof && this.#is('(', 1)) {
          return yield* this.#offsetof();
        }
        yield* this.#take();
        return yield* this.#node({ kind: 'name', name: token.name, range: token.range });
      case 'integer':
        yield* this.#take();
        return yield* this.#node({
          kind: 'constant',
          value: token.value,
          type: scalarType(token.type),
          range: token.range,
        });
      case 'character':
        yield* this.#take();
        return yield* this.#node({
          kind: 'constant',
          value: BigInt(token.value),
          type: INT_TYPE,
          range: token.range,
        });
      case 'float':
        yield* this.#take();
        return yield* this.#node({
          kind: 'constant',
          value: token.value,
          type: scalarType(token.type),
          range: token.range,
        });
      case 'string':
        yield* this.#take();
        return yield* this.#node({ kind: 'string', bytes: token.bytes, range: token.range });
      case 'punctuator':
        if (token.punctuator === '(') {
          // Compound literal, or a cast where only a primary/unary expression may go (`++(int)x`).
          if (this.#startsDeclaration(1)) {
            yield* this.#skipGroup();
            if (this.#is('{')) {
              throw unsupported(
                'compound_literal',
                span(token.range, (yield* this.#skipGroup()).range),
              );
            }
            throw syntaxError('syntax.expected_expression', token.range);
          }
          if (this.#is('{', 1)) {
            throw unsupported('extension', span(token.range, (yield* this.#skipGroup()).range));
          }
          yield* this.#take();
          this.#enter(token.range);
          const inner = yield* this.#expression();
          const close = yield* this.#expect(')');
          this.#leave();
          // The parentheses belong to the expression's range, so an operator's covers them.
          return { ...inner, range: span(token.range, close.range) };
        }
        break;
      default:
        break;
    }
    throw syntaxError('syntax.expected_expression', token.range);
  }
}

function resolveScalarBase(
  baseSpec: 'void' | '_Bool' | 'char' | 'int' | 'float' | 'double' | undefined,
  sign: 'signed' | 'unsigned' | undefined,
  size: 'short' | 'long' | 'long long' | undefined,
  range: Range,
): BaseType {
  if (
    baseSpec === 'void' ||
    baseSpec === '_Bool' ||
    baseSpec === 'float' ||
    baseSpec === 'double'
  ) {
    if (sign !== undefined || size !== undefined) {
      throw syntaxError('syntax.invalid_type_specifiers', range);
    }
    return baseSpec;
  }
  if (baseSpec === 'char') {
    if (size !== undefined) throw syntaxError('syntax.invalid_type_specifiers', range);
    return sign === 'signed' ? 'signed char' : sign === 'unsigned' ? 'unsigned char' : 'char';
  }
  if (size === 'short') return sign === 'unsigned' ? 'unsigned short' : 'short';
  if (size === 'long') return sign === 'unsigned' ? 'unsigned long' : 'long';
  if (size === 'long long') return sign === 'unsigned' ? 'unsigned long long' : 'long long';
  return sign === 'unsigned' ? 'unsigned int' : 'int';
}
