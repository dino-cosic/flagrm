/**
 * Flags read as properties of the object a configured method returns when it is
 * called without arguments: `const { newCheckout } = useFlags()`,
 * `flags.newCheckout`, `useFlags().newCheckout`. Parsed, never type-checked.
 */

import ts from "typescript";
import { memo } from "../../core/memo.js";
import { returnedValue } from "./holders.js";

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
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement | ts.ObjectLiteralElementLike;
}

/** Members of a promise or of any object, which are no flags. */
const NOT_FLAGS = new Set(["then", "catch", "finally", "toString", "toJSON", "valueOf"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * `node` with what only hands its value on: parentheses, `await`, `!`, `as`, a
 * `??` or `||` fallback, a branch of a condition and a spread into an object.
 */
function wrapped(node: ts.Expression): ts.Expression {
  let outer = node;
  for (;;) {
    const parent = outer.parent;
    if (ts.isSpreadAssignment(parent)) {
      outer = parent.parent;
      continue;
    }
    const wraps =
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== outer) ||
      (ts.isBinaryExpression(parent) &&
        parent.left === outer &&
        (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarToken));
    if (!wraps) return outer;
    outer = parent as ts.Expression;
  }
}

/** The name `call` calls, when it has no arguments; `plain` when it is not a member (`x.name()`). */
function calledName(call: ts.CallExpression): { name: string; plain: boolean } | undefined {
  if (call.arguments.length > 0) return undefined;
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return { name: callee.text, plain: true };
  return ts.isPropertyAccessExpression(callee) ? { name: callee.name.text, plain: false } : undefined;
}

/** The call whose result `value` hands on, if it is one. */
function handedOn(value: ts.Expression): ts.CallExpression | undefined {
  let e = value;
  for (;;) {
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAwaitExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e)
    ) {
      e = e.expression;
    } else if (ts.isBinaryExpression(e)) e = e.left;
    else return ts.isCallExpression(e) ? e : undefined;
  }
}

/**
 * The app's own functions that only return a flag object
 * (`const useAppFlags = () => useFlags()`), and those that only return one of
 * these. Their calls give a flag object too.
 */
export function objectWrappers(sources: ts.SourceFile[], methods: string[]): Set<string> {
  const returned: Array<{ name: string; call: { name: string; plain: boolean } }> = [];
  const visit = (node: ts.Node): void => {
    let name: ts.Node | undefined;
    let fn: ts.Node | undefined;
    if (ts.isFunctionDeclaration(node)) [name, fn] = [node.name, node];
    else if (ts.isVariableDeclaration(node)) [name, fn] = [node.name, node.initializer];
    const value = fn && returnedValue(fn);
    const made = value && handedOn(value);
    const call = made && calledName(made);
    if (name && ts.isIdentifier(name) && call) returned.push({ name: name.text, call });
    ts.forEachChild(node, visit);
  };
  for (const sf of sources) visit(sf);
  const direct = new Set(returned.filter((r) => methods.includes(r.call.name)).map((r) => r.name));
  return new Set([...direct, ...returned.filter((r) => r.call.plain && direct.has(r.call.name)).map((r) => r.name)]);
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

/** The names each scope declares: its variables, and the parameters of the function it is the body of. */
const declaredIn = memo((scope: ts.Node) => new Set([...boundNames(scope), ...boundNames(scope.parent)]));

/** The scope that declares `name` for the code at `node`, else the file. */
function declaringScope(node: ts.Node, name: string): ts.Node {
  let scope = scopeOf(node);
  while (!ts.isSourceFile(scope) && !declaredIn(scope).has(name)) scope = scopeOf(scope);
  return scope;
}

/** The flag object reads of one parsed file, with their syntax. */
export function flagReadNodes(sf: ts.SourceFile, methods: string[], wrappers = new Set<string>()): FlagReadNode[] {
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

  /** `({ newCheckout, darkMode: dark } = …)`, on the left of an assignment. */
  const assigned = (pattern: ts.ObjectLiteralExpression) => {
    for (const element of pattern.properties) {
      const shorthand = ts.isShorthandPropertyAssignment(element);
      if (!shorthand && !ts.isPropertyAssignment(element)) continue;
      const key = element.name;
      if (!ts.isIdentifier(key) || NOT_FLAGS.has(key.text)) continue;
      const value = shorthand ? key : element.initializer;
      const binding = ts.isIdentifier(value) ? value.text : undefined;
      const read = { property: key.text, ...(binding ? { binding } : {}), line: lineOf(element) };
      out.push({ read, node: element });
    }
  };

  /** The variables that hold a flag object, by the scope that sees them. */
  const held = new Map<ts.Node, Map<string, ts.Identifier>>();
  const hold = (scope: ts.Node, name: ts.Identifier) => {
    const names = held.get(scope) ?? new Map<string, ts.Identifier>();
    held.set(scope, names.set(name.text, name));
  };
  /** The fields that hold one, by their class. */
  const fields = new Map<ts.Node, Set<string>>();
  const holdField = (node: ts.Node, name: string) => {
    let cls: ts.Node | undefined = node.parent;
    while (cls && !ts.isClassLike(cls)) cls = cls.parent;
    if (cls) fields.set(cls, (fields.get(cls) ?? new Set()).add(name));
  };
  /** Where the object `value` goes: a pattern, a variable or a field. */
  const taken = (value: ts.Expression) => {
    const parent = value.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
      if (ts.isObjectBindingPattern(parent.name)) destructured(parent.name);
      else if (ts.isIdentifier(parent.name)) hold(scopeOf(parent), parent.name);
    } else if (ts.isParameter(parent) && parent.initializer === value) {
      if (ts.isObjectBindingPattern(parent.name)) destructured(parent.name);
      else if (ts.isIdentifier(parent.name)) hold(parent.parent, parent.name);
    } else if (ts.isPropertyDeclaration(parent) && parent.initializer === value) {
      if (ts.isIdentifier(parent.name)) holdField(parent, parent.name.text);
    } else if (
      ts.isBinaryExpression(parent) &&
      parent.right === value &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const { left } = parent;
      if (ts.isObjectLiteralExpression(left)) assigned(left);
      else if (ts.isIdentifier(left)) hold(declaringScope(parent, left.text), left);
      else if (ts.isPropertyAccessExpression(left) && left.expression.kind === ts.SyntaxKind.ThisKeyword) {
        holdField(parent, left.name.text);
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const call = calledName(node);
      if (call && (methods.includes(call.name) || (call.plain && wrappers.has(call.name)))) {
        const object = wrapped(node);
        const member = memberRead(object);
        if (member) {
          out.push({ read: { property: member.property, line: lineOf(member.node) }, node: member.node });
        } else taken(object);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // One walk for all of those variables, with the ones in sight at each node.
  const inSight = new Map<string, ts.Identifier>();
  const read = (object: ts.Expression, name: string) => {
    const member = memberRead(object);
    const parent = object.parent;
    if (member) {
      const access = `${name}.${member.property}`;
      out.push({ read: { property: member.property, access, line: lineOf(member.node) }, node: member.node });
    } else if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === object &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      destructured(parent.name);
    }
  };
  /** The fields of the classes around the walk. */
  let inClass = new Set<string>();
  const walk = (node: ts.Node): void => {
    const hidden: Array<[string, ts.Identifier | undefined]> = [];
    const see = (name: string, declaration: ts.Identifier | undefined) => {
      hidden.push([name, inSight.get(name)]);
      if (declaration) inSight.set(name, declaration);
      else inSight.delete(name);
    };
    if (inSight.size > 0) for (const name of boundNames(node)) if (inSight.has(name)) see(name, undefined);
    for (const [name, declaration] of held.get(node) ?? []) see(name, declaration);
    const declaration = ts.isIdentifier(node) ? inSight.get(node.text) : undefined;
    if (declaration && node !== declaration) read(wrapped(node as ts.Identifier), (node as ts.Identifier).text);
    else if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      if (inClass.has(node.name.text)) read(wrapped(node), `this.${node.name.text}`);
    }
    const outer = inClass;
    if (ts.isClassLike(node)) inClass = fields.get(node) ?? new Set();
    ts.forEachChild(node, walk);
    inClass = outer;
    for (const [name, before] of hidden.reverse()) {
      if (before) inSight.set(name, before);
      else inSight.delete(name);
    }
  };
  if (held.size > 0 || fields.size > 0) walk(sf);
  return out.sort((a, b) => a.node.pos - b.node.pos);
}

/** Reads of the object a configured method returns when it is called without arguments. */
export function flagObjectReads(sf: ts.SourceFile, methods: string[], wrappers?: Set<string>): FlagObjectRead[] {
  return flagReadNodes(sf, methods, wrappers).map((r) => r.read);
}
