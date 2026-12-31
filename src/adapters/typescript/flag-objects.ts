/**
 * Flags read as properties of the object a configured method returns when it is
 * called without arguments: `const { newCheckout } = useFlags()`,
 * `flags.newCheckout`, `useFlags().newCheckout`. Parsed, never type-checked.
 */

import ts from "typescript";

export { camelKey } from "../../core/flag-words.js";

export interface FlagObjectRead {
  property: string;
  /** Local name, for destructuring. */
  binding?: string;
  /** `flags.newCheckout`, for member reads. */
  access?: string;
  line: number;
}

/** A read with its syntax: the member access, or the destructuring element. */
export interface FlagReadNode {
  read: FlagObjectRead;
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement;
}

/** Members of a promise or of any object, which are no flags. */
const NOT_FLAGS = new Set(["then", "catch", "finally", "toString", "toJSON", "valueOf"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** `node` with what only wraps its value around it: parentheses, `await`, `!`, `as`, a `??` or `||` fallback. */
function wrapped(node: ts.Expression): ts.Expression {
  let outer = node;
  for (;;) {
    const parent = outer.parent;
    const wraps =
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        parent.left === outer &&
        (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarToken));
    if (!wraps) return outer;
    outer = parent as ts.Expression;
  }
}

/** The member `object.x` or `object["x"]` reads, unless it is called. */
function memberRead(
  object: ts.Expression,
): { node: ts.PropertyAccessExpression | ts.ElementAccessExpression; property: string } | undefined {
  const node = object.parent;
  let property: string | undefined;
  if (ts.isPropertyAccessExpression(node) && node.expression === object) property = node.name.text;
  else if (ts.isElementAccessExpression(node) && node.expression === object) {
    const key = node.argumentExpression;
    if (ts.isStringLiteralLike(key)) property = key.text;
  } else return undefined;
  if (property === undefined || !IDENTIFIER.test(property) || NOT_FLAGS.has(property)) return undefined;
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return undefined;
  return { node, property };
}

/** The names `node` binds for what is inside it: a function's parameters, a block's variables. */
function boundNames(node: ts.Node): string[] {
  const names = (pattern: ts.BindingName): string[] =>
    ts.isIdentifier(pattern)
      ? [pattern.text]
      : pattern.elements.flatMap((e) => (ts.isBindingElement(e) ? names(e.name) : []));
  if (ts.isFunctionLike(node)) return node.parameters.flatMap((p) => names(p.name));
  if (!ts.isBlock(node)) return [];
  return node.statements.flatMap((s) =>
    ts.isVariableStatement(s) ? s.declarationList.declarations.flatMap((d) => names(d.name)) : [],
  );
}

/** The block, or the file, that a declaration's name is visible in. */
function scopeOf(node: ts.Node): ts.Node {
  let scope = node.parent;
  while (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isModuleBlock(scope)) scope = scope.parent;
  return scope;
}

/** The flag object reads of one parsed file, with their syntax. */
export function flagReadNodes(sf: ts.SourceFile, methods: string[]): FlagReadNode[] {
  const out: FlagReadNode[] = [];
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const destructured = (pattern: ts.ObjectBindingPattern) => {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) continue;
      const key = element.propertyName ?? element.name;
      if (!ts.isIdentifier(key) || NOT_FLAGS.has(key.text)) continue;
      const binding = ts.isIdentifier(element.name) ? element.name.text : undefined;
      const read = { property: key.text, ...(binding ? { binding } : {}), line: lineOf(element) };
      out.push({ read, node: element });
    }
  };

  /** The variables that hold a flag object, by the scope that sees them. */
  const held = new Map<ts.Node, Map<string, ts.VariableDeclaration>>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length === 0) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : undefined;
      if (name && methods.includes(name)) {
        const object = wrapped(node);
        const member = memberRead(object);
        const parent = object.parent;
        if (member) {
          out.push({ read: { property: member.property, line: lineOf(member.node) }, node: member.node });
        } else if (ts.isVariableDeclaration(parent) && parent.initializer === object) {
          if (ts.isObjectBindingPattern(parent.name)) destructured(parent.name);
          else if (ts.isIdentifier(parent.name)) {
            const scope = scopeOf(parent);
            const names = held.get(scope) ?? new Map<string, ts.VariableDeclaration>();
            held.set(scope, names.set(parent.name.text, parent));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // One walk for all of those variables, with the ones in sight at each node.
  const inSight = new Map<string, ts.VariableDeclaration>();
  const read = (node: ts.Identifier, declaration: ts.VariableDeclaration) => {
    if (node === declaration.name) return;
    const object = wrapped(node);
    const member = memberRead(object);
    const parent = object.parent;
    if (member) {
      const access = `${node.text}.${member.property}`;
      out.push({ read: { property: member.property, access, line: lineOf(member.node) }, node: member.node });
    } else if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === object &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      destructured(parent.name);
    }
  };
  const walk = (node: ts.Node): void => {
    const hidden: Array<[string, ts.VariableDeclaration | undefined]> = [];
    const see = (name: string, declaration: ts.VariableDeclaration | undefined) => {
      hidden.push([name, inSight.get(name)]);
      if (declaration) inSight.set(name, declaration);
      else inSight.delete(name);
    };
    if (inSight.size > 0) for (const name of boundNames(node)) if (inSight.has(name)) see(name, undefined);
    for (const [name, declaration] of held.get(node) ?? []) see(name, declaration);
    const declaration = ts.isIdentifier(node) ? inSight.get(node.text) : undefined;
    if (declaration) read(node as ts.Identifier, declaration);
    ts.forEachChild(node, walk);
    for (const [name, before] of hidden.reverse()) {
      if (before) inSight.set(name, before);
      else inSight.delete(name);
    }
  };
  if (held.size > 0) walk(sf);
  return out.sort((a, b) => a.node.pos - b.node.pos);
}

/** Reads of the object a configured method returns when it is called without arguments. */
export function flagObjectReads(sf: ts.SourceFile, methods: string[]): FlagObjectRead[] {
  return flagReadNodes(sf, methods).map((r) => r.read);
}
