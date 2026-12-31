/**
 * One hop of a flag's value into a React component: `<Checkout express={x}/>`,
 * where `x` holds the flag, makes the `express` that `Checkout` reads from its
 * props hold it too. Components are matched by name. The child's own uses are
 * not followed.
 */

import ts from "typescript";
import type { Evaluates, Holder, TsFile } from "./holders.js";
import { skipNot } from "./holders.js";

interface Component {
  file: TsFile;
  /** The function that takes the props. */
  fn: ts.SignatureDeclaration & { body?: ts.Node };
}

/** One `<Name …>`: the flag each of its attributes passes, if any. */
type Use = Map<string, string | undefined>;

/** Calls that give the component their function argument is. */
const COMPONENT_WRAPPERS = new Set(["memo", "forwardRef", "React.memo", "React.forwardRef"]);

/**
 * The props that hold a flag. One is `ambiguous` (suggested, never recorded)
 * when several components have the name, or another use passes it something
 * else or nothing: the component keeps that prop after the removal.
 */
export function componentProps(files: TsFile[], holders: Holder[], evaluates: Evaluates): Holder[] {
  const components = declaredComponents(files);
  const uses = componentUses(files, holders, evaluates, components);
  const out: Holder[] = [];
  for (const [name, found] of uses) {
    const declared = components.get(name) ?? [];
    /** Per prop, how many uses pass it each flag. */
    const passed = new Map<string, Map<string, number>>();
    for (const use of found) {
      for (const [prop, flag] of use) {
        if (flag === undefined) continue;
        const flags = passed.get(prop) ?? new Map<string, number>();
        passed.set(prop, flags.set(flag, (flags.get(flag) ?? 0) + 1));
      }
    }
    if (passed.size === 0) continue;
    for (const { file, fn } of declared) {
      const reads = propReads(fn);
      for (const [prop, flags] of passed) {
        const read = reads.get(prop);
        if (!read) continue;
        const line = file.sf.getLineAndCharacterOfPosition(read.getStart(file.sf)).line + 1;
        for (const [flag, count] of flags) {
          const ambiguous = declared.length > 1 || count < found.length;
          out.push({ flag, name: prop, kind: "parameter", file: file.file, line, ...(ambiguous ? { ambiguous } : {}) });
        }
      }
    }
  }
  return out;
}

/** Appends `value` to the list at `key`. */
function push<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

/** The function components of `files`, by their capitalized name. */
function declaredComponents(files: TsFile[]): Map<string, Component[]> {
  const out = new Map<string, Component[]>();
  const add = (name: ts.Identifier | undefined, file: TsFile, value: ts.Node) => {
    if (!name || !/^[A-Z]/.test(name.text)) return;
    let fn = value;
    while (ts.isCallExpression(fn) && COMPONENT_WRAPPERS.has(fn.expression.getText(file.sf)) && fn.arguments[0]) {
      fn = fn.arguments[0];
    }
    if (!(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return;
    push(out, name.text, { file, fn });
  };
  for (const file of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node)) add(node.name, file, node);
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        add(node.name, file, node.initializer);
      }
      ts.forEachChild(node, visit);
    };
    visit(file.sf);
  }
  return out;
}

/** Every use of a declared component, by its name. */
function componentUses(
  files: TsFile[],
  holders: Holder[],
  evaluates: Evaluates,
  components: Map<string, Component[]>,
): Map<string, Use[]> {
  const uses = new Map<string, Use[]>();
  /** The names that hold a flag, by their file and name. */
  const named = new Map<string, Holder[]>();
  for (const h of holders) {
    if (!h.ambiguous && (h.kind === "local" || h.kind === "property")) push(named, `${h.file}\0${h.name}`, h);
  }
  for (const file of files) {
    /** The flag an attribute's value holds: a name in scope, or an evaluation. */
    const flagOf = (value: ts.Expression): string | undefined => {
      const read = skipNot(value);
      if (!ts.isIdentifier(read)) return evaluates(file, read);
      const inScope = (h: Holder) => {
        for (let node: ts.Node | undefined = read; node; node = node.parent) if (node === h.fn) return true;
        return h.fn === undefined && h.cls === undefined;
      };
      return named.get(`${file.file}\0${read.text}`)?.find(inScope)?.flag;
    };
    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const name = node.tagName.getText(file.sf);
        if (components.has(name)) {
          const use: Use = new Map();
          for (const attribute of node.attributes.properties) {
            if (!ts.isJsxAttribute(attribute)) continue;
            const value = attribute.initializer;
            const expr = value && ts.isJsxExpression(value) ? value.expression : undefined;
            use.set(attribute.name.getText(file.sf), expr ? flagOf(expr) : undefined);
          }
          push(uses, name, use);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file.sf);
  }
  return uses;
}

/** Where a component reads each prop: in its destructured first parameter, or as `props.x`. */
function propReads(fn: Component["fn"]): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const parameter = fn.parameters[0]?.name;
  if (!parameter) return out;
  const add = (prop: string, node: ts.Node) => {
    if (!out.has(prop)) out.set(prop, node);
  };
  const elements = (pattern: ts.ObjectBindingPattern) => {
    for (const element of pattern.elements) {
      const key = element.propertyName ?? element.name;
      if (ts.isIdentifier(key) || ts.isStringLiteral(key)) add(key.text, element);
    }
  };
  if (ts.isObjectBindingPattern(parameter)) elements(parameter);
  if (!ts.isIdentifier(parameter)) return out;
  const props = parameter.text;
  const isProps = (node: ts.Expression) => ts.isIdentifier(node) && node.text === props;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && isProps(node.expression)) add(node.name.text, node);
    else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      if (node.initializer && isProps(node.initializer)) elements(node.name);
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}
