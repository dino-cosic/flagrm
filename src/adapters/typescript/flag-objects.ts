/**
 * Flags read as properties of the object a configured method returns when it is
 * called without arguments: `const { newCheckout } = useFlags()`,
 * `flags.newCheckout`, `useFlags().newCheckout`, and by the flag's own key,
 * `useFlags()["new-checkout"]`. Parsed, never type-checked.
 */

import ts from "typescript";
import { camelKey } from "../../core/flag-words.js";
import { memo } from "../../core/memo.js";
import { type FlagCall, lookup, patternNames } from "./wrappers.js";

export { camelKey };

export interface FlagObjectRead {
  property: string;
  /** The property is a string that no camel-casing gives (`new-checkout`, `new_checkout`): the flag's own key. */
  exact?: boolean;
  /** Local name, for destructuring. */
  binding?: string;
  /** `flags.newCheckout`, for member reads. */
  access?: string;
  line: number;
  /** It may be of something else: the expression it is read from holds another object too. */
  uncertain?: boolean;
}

/** A read with its syntax: the member access, or the destructuring element. */
export interface FlagReadNode {
  read: FlagObjectRead;
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.BindingElement | ts.ObjectLiteralElementLike;
}

/** Members of a promise or of any object, which are no flags. */
const NOT_FLAGS = new Set(["then", "catch", "finally", "toString", "toJSON", "valueOf"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** A text with spaces or none at all is no flag key. */
const KEY = /^\S+$/;

type Key = Pick<FlagObjectRead, "property" | "exact">;

const exactKey = (property: string) => (camelKey(property) === property ? {} : { exact: true });

/** The flag a property name written as `name` or `"name"` stands for, if it can be one. */
function keyOf(name: ts.Node): Key | undefined {
  const node = ts.isComputedPropertyName(name) ? name.expression : name;
  // `[key]` names whatever the variable holds.
  if (!ts.isStringLiteralLike(node) && !(node === name && ts.isIdentifier(node))) return undefined;
  const property = node.text;
  if (!KEY.test(property) || NOT_FLAGS.has(property)) return undefined;
  return { property, ...(ts.isStringLiteralLike(node) ? exactKey(property) : {}) };
}

/** What is known about an expression that may hold a flag object. */
interface Origin {
  uncertain: boolean;
  /** Properties an object literal sets after spreading it: those are no flags. */
  own: ReadonlySet<string>;
  /** Properties another object brings along with a value no flag has: they may be no flags. */
  doubtful: ReadonlySet<string>;
}

const CERTAIN: Origin = { uncertain: false, own: new Set(), doubtful: new Set() };

/** The names `literal` sets to something other than `true` or `false`, which a flag's default wouldn't be. */
function otherValues(properties: readonly ts.ObjectLiteralElementLike[]): string[] {
  return properties.flatMap((property) => {
    const { name } = property;
    if (!name || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) return [];
    const value = ts.isPropertyAssignment(property) ? property.initializer.kind : undefined;
    return value === ts.SyntaxKind.TrueKeyword || value === ts.SyntaxKind.FalseKeyword ? [] : [name.text];
  });
}

/**
 * The object a flag object may be replaced by: the names it brings along, and
 * whether it is plain, so that it holds no flags of its own (`{…}`,
 * `undefined`, `null`).
 */
function fallback(other: ts.Expression): { doubtful: string[]; plain: boolean } {
  let e = other;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
  if (ts.isObjectLiteralExpression(e)) {
    return { doubtful: otherValues(e.properties), plain: !e.properties.some(ts.isSpreadAssignment) };
  }
  const nothing = e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined");
  return { doubtful: [], plain: nothing };
}

/**
 * `node` with what only hands its value on: parentheses, `await`, `!`, `as`,
 * `??` and `||`, a branch of a condition and a spread into an object. The
 * origin says what that leaves certain.
 */
function wrapped(node: ts.Expression, origin: Origin = CERTAIN): { object: ts.Expression; origin: Origin } {
  let outer = node;
  let uncertain = origin.uncertain;
  const own = new Set(origin.own);
  const doubtful = new Set(origin.doubtful);
  for (;;) {
    const parent = outer.parent;
    if (ts.isSpreadAssignment(parent)) {
      const { properties } = parent.parent;
      const at = properties.indexOf(parent);
      // Set after the spread, a property replaces the flag; before it, the flag replaces the property.
      for (const property of properties.slice(at + 1)) {
        const { name } = property;
        if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) own.add(name.text);
      }
      for (const name of otherValues(properties.slice(0, at))) doubtful.add(name);
      uncertain ||= properties.some((p) => p !== parent && ts.isSpreadAssignment(p));
      outer = parent.parent;
      continue;
    }
    if (ts.isConditionalExpression(parent) && parent.condition !== outer) {
      const other = fallback(parent.whenTrue === outer ? parent.whenFalse : parent.whenTrue);
      for (const name of other.doubtful) doubtful.add(name);
      uncertain ||= !other.plain;
    } else if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      // On the right it only takes the place of something else.
      if (parent.right === outer) uncertain = true;
      else for (const name of fallback(parent.right).doubtful) doubtful.add(name);
    } else if (
      !(
        ts.isParenthesizedExpression(parent) ||
        ts.isAwaitExpression(parent) ||
        ts.isNonNullExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isSatisfiesExpression(parent)
      )
    ) {
      return { object: outer, origin: { uncertain, own, doubtful } };
    }
    outer = parent as ts.Expression;
  }
}

/** The member `object.x` or `object["x"]` reads, unless it is called. */
function memberRead(
  object: ts.Expression,
): { node: ts.PropertyAccessExpression | ts.ElementAccessExpression; key: Key } | undefined {
  const node = object.parent;
  let key: Key | undefined;
  if (ts.isPropertyAccessExpression(node) && node.expression === object) key = keyOf(node.name);
  else if (ts.isElementAccessExpression(node) && node.expression === object) {
    if (ts.isStringLiteralLike(node.argumentExpression)) key = keyOf(node.argumentExpression);
  } else return undefined;
  if (!key || (!key.exact && !IDENTIFIER.test(key.property))) return undefined;
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return undefined;
  return { node, key };
}

/** The names `node` binds for what is inside it: a function's parameters, a block's variables. */
function boundNames(node: ts.Node): string[] {
  if (ts.isFunctionLike(node)) return node.parameters.flatMap((p) => patternNames(p.name));
  if (!ts.isBlock(node)) return [];
  return node.statements.flatMap((s) =>
    ts.isVariableStatement(s) ? s.declarationList.declarations.flatMap((d) => patternNames(d.name)) : [],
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

/** Calls of a configured method without arguments, and nothing else. */
const methodCalls =
  (methods: string[]) =>
  (call: ts.CallExpression): FlagCall => {
    const callee = call.expression;
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ts.isIdentifier(callee)
        ? callee.text
        : undefined;
    return call.arguments.length === 0 && name !== undefined && methods.includes(name) ? "yes" : "no";
  };

/** The function component `withLDConsumer()(component)` wraps, when it is in the file. */
function consumer(call: ts.CallExpression): ts.FunctionLikeDeclaration | undefined {
  const factory = call.expression;
  if (!ts.isCallExpression(factory) || !ts.isIdentifier(factory.expression)) return undefined;
  if (factory.expression.text !== "withLDConsumer") return undefined;
  let component: ts.Node | undefined = call.arguments[0];
  if (component && ts.isIdentifier(component)) {
    const binding = lookup(component, component.text);
    component = binding?.kind === "fn" ? binding.fn : undefined;
  }
  if (!component) return undefined;
  return ts.isArrowFunction(component) || ts.isFunctionExpression(component) || ts.isFunctionDeclaration(component)
    ? component
    : undefined;
}

/** The flag object reads of one parsed file, with their syntax. `flagCall` says which calls give one. */
export function flagReadNodes(
  sf: ts.SourceFile,
  methods: string[],
  flagCall: (call: ts.CallExpression) => FlagCall = methodCalls(methods),
): FlagReadNode[] {
  const out: FlagReadNode[] = [];
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const add = (read: Omit<FlagObjectRead, "line">, node: FlagReadNode["node"], origin: Origin) => {
    if (origin.own.has(read.property)) return;
    const unsure = origin.uncertain || origin.doubtful.has(read.property) ? { uncertain: true } : {};
    out.push({ read: { ...read, line: lineOf(node), ...unsure }, node });
  };

  const destructured = (pattern: ts.ObjectBindingPattern, origin: Origin) => {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) continue;
      const key = keyOf(element.propertyName ?? element.name);
      if (!key) continue;
      const binding = ts.isIdentifier(element.name) ? element.name.text : undefined;
      add({ ...key, ...(binding ? { binding } : {}) }, element, origin);
    }
  };

  /** `({ newCheckout, darkMode: dark } = …)`, on the left of an assignment. */
  const assigned = (pattern: ts.ObjectLiteralExpression, origin: Origin) => {
    for (const element of pattern.properties) {
      const shorthand = ts.isShorthandPropertyAssignment(element);
      if (!shorthand && !ts.isPropertyAssignment(element)) continue;
      const key = keyOf(element.name);
      if (!key) continue;
      const value = shorthand ? element.name : element.initializer;
      const binding = ts.isIdentifier(value) ? value.text : undefined;
      add({ ...key, ...(binding ? { binding } : {}) }, element, origin);
    }
  };

  /** The variables that hold a flag object, by the scope that sees them. */
  const held = new Map<ts.Node, Map<string, { name: ts.Identifier; origin: Origin }>>();
  const hold = (scope: ts.Node, name: ts.Identifier, origin: Origin) => {
    const names = held.get(scope) ?? new Map();
    held.set(scope, names.set(name.text, { name, origin }));
  };
  /** The fields that hold one, by their class. */
  const fields = new Map<ts.Node, Map<string, Origin>>();
  const holdField = (node: ts.Node, name: string, origin: Origin) => {
    let cls: ts.Node | undefined = node.parent;
    while (cls && !ts.isClassLike(cls)) cls = cls.parent;
    if (cls) fields.set(cls, (fields.get(cls) ?? new Map()).set(name, origin));
  };
  /** Where the object `value` goes: a pattern, a variable or a field. */
  const taken = (value: ts.Expression, origin: Origin) => {
    const parent = value.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
      if (ts.isObjectBindingPattern(parent.name)) destructured(parent.name, origin);
      else if (ts.isIdentifier(parent.name)) hold(scopeOf(parent), parent.name, origin);
    } else if (ts.isParameter(parent) && parent.initializer === value) {
      if (ts.isObjectBindingPattern(parent.name)) destructured(parent.name, origin);
      else if (ts.isIdentifier(parent.name)) hold(parent.parent, parent.name, origin);
    } else if (ts.isPropertyDeclaration(parent) && parent.initializer === value) {
      if (ts.isIdentifier(parent.name)) holdField(parent, parent.name.text, origin);
    } else if (
      ts.isBinaryExpression(parent) &&
      parent.right === value &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const { left } = parent;
      if (ts.isObjectLiteralExpression(left)) assigned(left, origin);
      else if (ts.isIdentifier(left)) hold(declaringScope(parent, left.text), left, origin);
      else if (ts.isPropertyAccessExpression(left) && left.expression.kind === ts.SyntaxKind.ThisKeyword) {
        holdField(parent, left.name.text, origin);
      }
    }
  };
  /** A read of the object itself: a member of it, or whatever takes it. */
  const used = (object: ts.Expression, origin: Origin, access?: string) => {
    const member = memberRead(object);
    if (member) {
      // `flags.new-checkout` would be no name the code holds.
      const named =
        access && IDENTIFIER.test(member.key.property) ? { access: `${access}.${member.key.property}` } : {};
      add({ ...member.key, ...named }, member.node, origin);
    } else taken(object, origin);
  };

  /** `withLDConsumer` passes the flag object as the `flags` prop. */
  const consumed = (component: ts.FunctionLikeDeclaration) => {
    const props = component.parameters[0]?.name;
    if (!props) return;
    if (ts.isObjectBindingPattern(props)) {
      for (const element of props.elements) {
        const key = element.propertyName ?? element.name;
        if (!ts.isIdentifier(key) || key.text !== "flags") continue;
        if (ts.isIdentifier(element.name)) hold(component, element.name, CERTAIN);
        else if (ts.isObjectBindingPattern(element.name)) destructured(element.name, CERTAIN);
      }
    } else if (ts.isIdentifier(props)) {
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === "flags") {
          if (ts.isIdentifier(node.expression) && node.expression.text === props.text) {
            const { object, origin } = wrapped(node);
            used(object, origin, `${props.text}.flags`);
          }
        }
        ts.forEachChild(node, visit);
      };
      if (component.body) visit(component.body);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const component = consumer(node);
      if (component) consumed(component);
      const given = flagCall(node);
      if (given !== "no") {
        const { object, origin } = wrapped(node, given === "maybe" ? { ...CERTAIN, uncertain: true } : CERTAIN);
        used(object, origin);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // One walk for all of those variables, with the ones in sight at each node.
  const inSight = new Map<string, { name: ts.Identifier; origin: Origin }>();
  const read = (node: ts.Expression, from: Origin, name: string) => {
    const { object, origin } = wrapped(node, from);
    const parent = object.parent;
    if (memberRead(object)) used(object, origin, name);
    else if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === object &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      destructured(parent.name, origin);
    }
  };
  /** The fields of the classes around the walk. */
  let inClass = new Map<string, Origin>();
  const walk = (node: ts.Node): void => {
    const hidden: Array<[string, { name: ts.Identifier; origin: Origin } | undefined]> = [];
    const see = (name: string, holder: { name: ts.Identifier; origin: Origin } | undefined) => {
      hidden.push([name, inSight.get(name)]);
      if (holder) inSight.set(name, holder);
      else inSight.delete(name);
    };
    if (inSight.size > 0) for (const name of boundNames(node)) if (inSight.has(name)) see(name, undefined);
    for (const [name, holder] of held.get(node) ?? []) see(name, holder);
    const holder = ts.isIdentifier(node) ? inSight.get(node.text) : undefined;
    if (holder && node !== holder.name) read(node as ts.Identifier, holder.origin, (node as ts.Identifier).text);
    else if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const origin = inClass.get(node.name.text);
      if (origin) read(node, origin, `this.${node.name.text}`);
    }
    const outer = inClass;
    if (ts.isClassLike(node)) inClass = fields.get(node) ?? new Map();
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
export function flagObjectReads(
  sf: ts.SourceFile,
  methods: string[],
  flagCall?: (call: ts.CallExpression) => FlagCall,
): FlagObjectRead[] {
  return flagReadNodes(sf, methods, flagCall).map((r) => r.read);
}
