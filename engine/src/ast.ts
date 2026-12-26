// The syntax tree of the C that 0.5 accepts (design/language.md#supported-by-phase).
import type { Range } from './diagnostic';
import type { BaseType, ScalarValue, Type } from './types';

export type BinaryOperator =
  | ','
  | '||'
  | '&&'
  | '|'
  | '^'
  | '&'
  | '=='
  | '!='
  | '<'
  | '>'
  | '<='
  | '>='
  | '<<'
  | '>>'
  | '+'
  | '-'
  | '*'
  | '/'
  | '%';

export type AssignOperator =
  | '='
  | '+='
  | '-='
  | '*='
  | '/='
  | '%='
  | '&='
  | '|='
  | '^='
  | '<<='
  | '>>=';

export type Expression =
  | { kind: 'constant'; value: ScalarValue; type: Type; range: Range }
  /** The bytes of a string literal, without the terminating NUL. */
  | { kind: 'string'; bytes: Uint8Array; range: Range }
  | { kind: 'name'; name: string; range: Range }
  | { kind: 'address'; operand: Expression; range: Range }
  | { kind: 'deref'; operand: Expression; range: Range }
  | { kind: 'subscript'; left: Expression; right: Expression; range: Range }
  | {
      kind: 'member';
      object: Expression;
      member: string;
      arrow: boolean;
      memberRange: Range;
      range: Range;
    }
  | { kind: 'unary'; operator: '+' | '-' | '!' | '~'; operand: Expression; range: Range }
  | { kind: 'increment'; operator: '++' | '--'; prefix: boolean; operand: Expression; range: Range }
  | { kind: 'binary'; operator: BinaryOperator; left: Expression; right: Expression; range: Range }
  | {
      kind: 'assign';
      operator: AssignOperator;
      target: Expression;
      value: Expression;
      range: Range;
    }
  | {
      kind: 'conditional';
      test: Expression;
      consequent: Expression;
      alternative: Expression;
      range: Range;
    }
  | { kind: 'cast'; type: TypeName; operand: Expression; range: Range }
  | { kind: 'sizeof'; operand: TypeName | Expression; range: Range }
  | { kind: 'alignof'; type: TypeName; range: Range }
  | { kind: 'offsetof'; type: TypeName; designator: MemberDesignatorPart[]; range: Range }
  | { kind: 'assert_fail'; expression: Uint8Array; range: Range }
  | { kind: 'call'; callee: Expression; args: Expression[]; range: Range }
  /** Debugger-only nodes (emitted only when `Parser` runs in `debug` mode). */
  | { kind: 'history'; prev: boolean; index?: number; range: Range }
  | {
      kind: 'scoped';
      scope: string;
      name: string;
      quoted?: boolean;
      scopeRange: Range;
      nameRange: Range;
      range: Range;
    }
  | { kind: 'slice'; operand: Expression; count: Expression; range: Range };

export type MemberDesignatorPart =
  | { kind: 'field'; name: string; range: Range }
  | { kind: 'index'; index: Expression; range: Range };

export interface InitializerItem {
  designators?: MemberDesignatorPart[];
  value: Initializer;
  range: Range;
}

export type Initializer = Expression | { kind: 'list'; items: InitializerItem[]; range: Range };

/** Declarator modifiers ordered innermost-first (closest to the variable/inner type first). */
export type DeclaratorPart =
  | { kind: 'pointer'; const: boolean; range: Range }
  | { kind: 'array'; size?: Expression; range: Range }
  | { kind: 'function'; params: Parameters; range: Range };

export interface StructDeclarator {
  name: string;
  nameRange: Range;
  parts: DeclaratorPart[];
  range: Range;
}

export interface StructMemberDecl {
  kind: 'member_decl';
  type: TypeName;
  declarators: StructDeclarator[];
  range: Range;
}

export type StructBodyItem = StructMemberDecl | StaticAssert;

export interface Enumerator {
  name: string;
  nameRange: Range;
  value?: Expression;
  range: Range;
}

export type BaseSpecifier =
  | { kind: 'scalar'; base: BaseType; const?: boolean; range: Range }
  | { kind: 'typedef_ref'; name: string; const?: boolean; range: Range }
  | {
      kind: 'record';
      recordKind: 'struct' | 'union';
      tag?: string;
      tagRange?: Range;
      items?: StructBodyItem[];
      const?: boolean;
      range: Range;
    }
  | {
      kind: 'enum';
      tag?: string;
      tagRange?: Range;
      enumerators?: Enumerator[];
      const?: boolean;
      range: Range;
    };

export interface TypeName {
  kind: 'type_name';
  specifier: BaseSpecifier;
  parts: DeclaratorPart[];
  range: Range;
}

/** A function declarator's parameter list; `()` and `(void)` both have no parameters. */
export interface Parameters {
  params: Parameter[];
  /** Ends with `...`. */
  variadic: boolean;
  range: Range;
}

export interface Parameter {
  type: TypeName;
  name?: string;
  range: Range;
}

export interface Declarator {
  name: string;
  nameRange: Range;
  parts: DeclaratorPart[];
  init?: Initializer;
  range: Range;
}

export interface Declaration {
  kind: 'declaration';
  storage?: 'static' | 'extern' | 'typedef';
  type: TypeName;
  declarators: Declarator[];
  range: Range;
}

/** An `#include` of a supported standard header: its declarations and types start here. */
export interface Include {
  kind: 'include';
  header: string;
  range: Range;
}

export interface StaticAssert {
  kind: 'static_assert';
  test: Expression;
  message: Uint8Array;
  range: Range;
}

export interface FunctionDefinition {
  kind: 'function';
  storage?: 'static' | 'extern';
  type: TypeName;
  declarator: Declarator;
  body: Block;
  range: Range;
}

export interface Block {
  kind: 'block';
  items: (Statement | Declaration | Include | StaticAssert)[];
  range: Range;
}

export type Statement =
  | Block
  | { kind: 'expression'; expression: Expression; range: Range }
  | { kind: 'empty'; range: Range }
  | { kind: 'if'; test: Expression; consequent: Statement; alternative?: Statement; range: Range }
  | { kind: 'while'; test: Expression; body: Statement; range: Range }
  | { kind: 'do'; body: Statement; test: Expression; range: Range }
  | {
      kind: 'for';
      init?: Declaration | Expression;
      test?: Expression;
      step?: Expression;
      body: Statement;
      range: Range;
    }
  | { kind: 'switch'; test: Expression; body: Statement; range: Range }
  /** `label` is the range of `case value:` alone, without the statement after it. */
  | { kind: 'case'; value: Expression; body: Statement; label: Range; range: Range }
  | { kind: 'default'; body: Statement; label: Range; range: Range }
  | { kind: 'break'; range: Range }
  | { kind: 'continue'; range: Range }
  | { kind: 'return'; value?: Expression; range: Range };

export interface TranslationUnit {
  file: string;
  items: (FunctionDefinition | Declaration | Include | StaticAssert)[];
  range: Range;
}
