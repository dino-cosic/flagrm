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
    const props = new Set(found.flatMap((use) => [...use.keys()]));
    for (const prop of props) {
      const flags = new Set(found.flatMap((use) => use.get(prop) ?? []));
      for (const flag of flags) {
        const ambiguous = declared.length > 1 || found.some((use) => use.get(prop) !== flag);
        for (const { file, fn } of declared) {
          const read = propRead(fn, prop);
          if (!read) continue;
          const line = file.sf.getLineAndCharacterOfPosition(read.getStart(file.sf)).line + 1;
          out.push({ flag, name: prop, kind: "parameter", file: file.file, line, ...(ambiguous ? { ambiguous } : {}) });
        }
      }
    }
  }
  return out;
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
    out.set(name.text, [...(out.get(name.text) ?? []), { file, fn }]);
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
  for (const file of files) {
    const own = holders.filter(
      (h) => h.file === file.file && !h.ambiguous && (h.kind === "local" || h.kind === "property"),
    );
    /** The flag an attribute's value holds: a name in scope, or an evaluation. */
    const flagOf = (value: ts.Expression): string | undefined => {
      const read = skipNot(value);
      if (!ts.isIdentifier(read)) return evaluates(file, read);
      const inScope = (h: Holder) => {
        for (let node: ts.Node | undefined = read; node; node = node.parent) if (node === h.fn) return true;
        return h.fn === undefined && h.cls === undefined;
      };
      return own.find((h) => h.name === read.text && inScope(h))?.flag;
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
          uses.set(name, [...(uses.get(name) ?? []), use]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file.sf);
  }
  return uses;
}

/** Where a component reads `prop`: in its destructured first parameter, or as `props.prop`. */
function propRead(fn: Component["fn"], prop: string): ts.Node | undefined {
  const parameter = fn.parameters[0]?.name;
  if (!parameter) return undefined;
  const element = (pattern: ts.ObjectBindingPattern) =>
    pattern.elements.find((e) => {
      const key = e.propertyName ?? e.name;
      return (ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === prop;
    });
  if (ts.isObjectBindingPattern(parameter)) return element(parameter);
  if (!ts.isIdentifier(parameter)) return undefined;
  const props = parameter.text;
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === prop && node.expression.getText() === props) {
      found ??= node;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer?.getText() === props
    ) {
      found ??= element(node.name);
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return found;
}
