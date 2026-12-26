// Which variables and memory accesses a full expression may touch without sequencing, as C11
// 6.5p2 has it: a modification unsequenced with another modification or with a read of the same
// object (design/language.md#undefined-behavior).
import type { Expression } from './ast';

/** The variables an expression reads and writes, each by its unique variable id. */
interface Accesses {
  reads: Set<number>;
  writes: Set<number>;
  /** Writes not sequenced before the expression's value is computed. */
  loose: Set<number>;
}

/** An operator whose operands are unsequenced: arithmetic, comparison, a call's arguments. */
export function isUnsequenced(expression: Expression): boolean {
  return (
    expression.kind === 'call' ||
    (expression.kind === 'binary' && !['&&', '||', ','].includes(expression.operator))
  );
}

/**
 * Whether a full expression has both an indirect memory access (`*` / `[]`) and at least one
 * modification, so runtime byte-range sequencing checks are needed during its execution.
 */
export function needsRuntimeSequencing(
  expression: Expression,
  isAggregate?: (name: Expression) => boolean,
): boolean {
  let hasIndirect = false;
  let hasWrite = false;
  const walk = (node: Expression): void => {
    switch (node.kind) {
      case 'constant':
      case 'string':
        return;
      case 'name':
        if (isAggregate?.(node)) hasIndirect = true;
        return;
      case 'sizeof':
      case 'alignof':
      case 'offsetof':
      case 'assert_fail':
      case 'history':
      case 'scoped':
        return;
      case 'slice':
        walk(node.operand);
        walk(node.count);
        return;
      case 'member':
        hasIndirect = true;
        walk(node.object);
        return;
      case 'deref':
        hasIndirect = true;
        walk(node.operand);
        return;
      case 'subscript':
        hasIndirect = true;
        walk(node.left);
        walk(node.right);
        return;
      case 'address':
      case 'unary':
      case 'cast':
        walk(node.operand);
        return;
      case 'increment':
        hasWrite = true;
        walk(node.operand);
        return;
      case 'assign':
        hasWrite = true;
        walk(node.target);
        walk(node.value);
        return;
      case 'conditional':
        walk(node.test);
        walk(node.consequent);
        walk(node.alternative);
        return;
      case 'binary':
        walk(node.left);
        walk(node.right);
        return;
      case 'call':
        walk(node.callee);
        for (const arg of node.args) walk(arg);
        return;
    }
  };
  walk(expression);
  return hasIndirect && hasWrite;
}

/**
 * The operators of a full expression where two of its accesses to a variable may be unsequenced,
 * each with those variables' ids. `idOf` gives a unique numeric id for a variable's name.
 */
export function conflicts(
  expression: Expression,
  idOf: (name: Expression) => number | undefined,
): Map<Expression, Set<number>> {
  const found = new Map<Expression, Set<number>>();
  const add = (node: Expression, variable: number) => {
    const set = found.get(node) ?? new Set();
    set.add(variable);
    found.set(node, set);
  };

  const empty = (): Accesses => ({ reads: new Set(), writes: new Set(), loose: new Set() });

  /** Accesses made while computing the address of an lvalue (without reading the lvalue itself). */
  const visitAddress = (node: Expression): Accesses => {
    switch (node.kind) {
      case 'name':
      case 'string':
        return empty();
      case 'deref':
        return visit(node.operand);
      case 'member':
        return node.arrow ? visit(node.object) : visitAddress(node.object);
      case 'subscript':
        return combineBinary(node, node.left, node.right);
      default:
        return visit(node);
    }
  };

  const combineBinary = (
    node: Expression,
    leftExpr: Expression,
    rightExpr: Expression,
  ): Accesses => {
    const left = visit(leftExpr);
    const right = visit(rightExpr);
    const reads = union([left.reads, right.reads]);
    const writes = union([left.writes, right.writes]);
    recordUnsequenced(node, [left, right], writes);
    const loose = union([left.loose, right.loose]);
    return { reads, writes, loose };
  };

  const recordUnsequenced = (
    node: Expression,
    operands: readonly Accesses[],
    writes: ReadonlySet<number>,
  ) => {
    const touches = new Map<number, number>();
    for (const operand of operands) {
      for (const variable of operand.reads) {
        touches.set(variable, (touches.get(variable) ?? 0) + 1);
      }
      for (const variable of operand.writes) {
        if (!operand.reads.has(variable)) {
          touches.set(variable, (touches.get(variable) ?? 0) + 1);
        }
      }
    }
    for (const variable of writes) {
      if ((touches.get(variable) ?? 0) > 1) add(node, variable);
    }
  };

  const visit = (node: Expression): Accesses => {
    switch (node.kind) {
      case 'constant':
      case 'string':
      case 'sizeof':
      case 'alignof':
      case 'offsetof':
      case 'assert_fail':
      case 'history':
      case 'scoped':
        // `sizeof`, `_Alignof`, and `offsetof` do not evaluate an expression at run time.
        return empty();
      case 'slice':
        return combineBinary(node, node.operand, node.count);
      case 'address':
        return visitAddress(node.operand);
      case 'name': {
        const id = idOf(node);
        return id === undefined
          ? empty()
          : { reads: new Set([id]), writes: new Set(), loose: new Set() };
      }
      case 'deref':
        return visit(node.operand);
      case 'member':
        return node.arrow ? visit(node.object) : visitAddress(node.object);
      case 'subscript':
        return combineBinary(node, node.left, node.right);
      case 'increment': {
        if (node.operand.kind === 'name') {
          const variable = idOf(node.operand);
          if (variable === undefined) return empty();
          return {
            reads: new Set([variable]),
            writes: new Set([variable]),
            loose: new Set([variable]),
          };
        }
        return visitAddress(node.operand);
      }
      case 'unary':
      case 'cast':
        return visit(node.operand);
      case 'assign': {
        const value = visit(node.value);
        if (node.target.kind === 'name') {
          const target = idOf(node.target);
          if (target === undefined) return value;
          // `=` updates its variable after its operand's value is computed, not after that
          // operand's side effects; a compound assignment also reads it, unsequenced with them all.
          const conflict =
            node.operator === '=' ? value.loose.has(target) : value.writes.has(target);
          if (conflict) add(node, target);
          if (node.operator !== '=') value.reads.add(target);
          value.writes.add(target);
          value.loose.add(target);
          return value;
        }
        const addr = visitAddress(node.target);
        const reads = union([addr.reads, value.reads]);
        const writes = union([addr.writes, value.writes]);
        recordUnsequenced(node, [addr, value], writes);
        return { reads, writes, loose: union([addr.loose, value.loose]) };
      }
      case 'conditional': {
        const [test, consequent, alternative] = [
          visit(node.test),
          visit(node.consequent),
          visit(node.alternative),
        ];
        // The test is sequenced before either branch, and only one branch is evaluated.
        return {
          reads: union([test.reads, consequent.reads, alternative.reads]),
          writes: union([test.writes, consequent.writes, alternative.writes]),
          loose: union([consequent.loose, alternative.loose]),
        };
      }
      case 'binary':
      case 'call': {
        const operands =
          node.kind === 'call'
            ? [visit(node.callee), ...node.args.map(visit)]
            : [visit(node.left), visit(node.right)];
        const reads = union(operands.map((o) => o.reads));
        const writes = union(operands.map((o) => o.writes));
        if (!isUnsequenced(node)) {
          // `,` sequences its left operand before its right one; `&&` and `||` only when they
          // evaluate the right one (C11 6.5.13p4), so the left one's writes may stay loose.
          const [left, right] = operands as [Accesses, Accesses];
          const comma = node.kind === 'binary' && node.operator === ',';
          const loose = comma ? right.loose : union([left.loose, right.loose]);
          return { reads, writes, loose };
        }
        recordUnsequenced(node, operands, writes);
        // A call's arguments are all evaluated before the call returns its value.
        const loose =
          node.kind === 'call' ? new Set<number>() : union(operands.map((o) => o.loose));
        return { reads, writes, loose };
      }
    }
  };

  visit(expression);
  return found;
}

function union(sets: readonly Set<number>[]): Set<number> {
  const result = new Set<number>();
  for (const set of sets) for (const value of set) result.add(value);
  return result;
}
