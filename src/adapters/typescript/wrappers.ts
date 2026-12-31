/**
 * Which calls give a flag object: those of a configured method, and those of
 * the app's own functions that only return one
 * (`const useAppFlags = () => useFlags()`). A call is followed to what its
 * name is bound to: a declaration of the file, else what it imports. Through
 * a path alias or a workspace package, the one file that exports the name is
 * taken; a dependency gives nothing. Only `maybe` a flag object come the name
 * of one of these functions that nothing binds, a path alias several files
 * could answer, and a function that may return something else instead.
 */

import path from "node:path";
import ts from "typescript";
import { memo } from "../../core/memo.js";
import { returnedValue } from "./holders.js";
import type { Modules } from "./modules.js";

/** `yes`; `maybe`, when it can't be told for certain; `no`. */
export type FlagCall = "yes" | "maybe" | "no";

export interface FlagCalls {
  of(call: ts.CallExpression, file: string): FlagCall;
  /** Whether `text` could call one of the app's functions. */
  mentions(text: string): boolean;
}

/** How many of the app's functions may lie between a call and the configured method. */
const MAX_DEPTH = 5;
/** An identifier, or a part of any other text that could be one. */
const WORD = /[$\p{ID_Continue}\u200c\u200d]+/gu;
const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

type Binding = { kind: "fn"; fn: ts.Node } | { kind: "import"; from: string; name: string } | { kind: "other" };

const OTHER: Binding = { kind: "other" };

/** The names a binding pattern binds. */
export function patternNames(pattern: ts.BindingName): string[] {
  if (ts.isIdentifier(pattern)) return [pattern.text];
  return pattern.elements.flatMap((e) => (ts.isBindingElement(e) ? patternNames(e.name) : []));
}

/** The module `value` requires, when it is `require("…")`. */
function required(value: ts.Expression | undefined): string | undefined {
  if (!value || !ts.isCallExpression(value) || value.expression.getText() !== "require") return undefined;
  const [from] = value.arguments;
  return from && ts.isStringLiteralLike(from) ? from.text : undefined;
}

/** What each name declared directly in `scope` is. */
const bindingsOf = memo((scope: ts.Node): Map<string, Binding> => {
  const out = new Map<string, Binding>();
  if (ts.isFunctionLike(scope)) {
    for (const p of scope.parameters) for (const name of patternNames(p.name)) out.set(name, OTHER);
  }
  if (!ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isModuleBlock(scope)) return out;
  for (const statement of scope.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name) out.set(statement.name.text, { kind: "fn", fn: statement });
    } else if (ts.isClassDeclaration(statement)) {
      if (statement.name) out.set(statement.name.text, OTHER);
    } else if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        const from = required(initializer);
        if (ts.isIdentifier(name)) {
          const isFunction = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
          if (from !== undefined) out.set(name.text, { kind: "import", from, name: "*" });
          else out.set(name.text, isFunction ? { kind: "fn", fn: initializer } : OTHER);
          continue;
        }
        for (const bound of patternNames(name)) out.set(bound, OTHER);
        if (from === undefined || !ts.isObjectBindingPattern(name)) continue;
        for (const element of name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(element.name) && ts.isIdentifier(key)) {
            out.set(element.name.text, { kind: "import", from, name: key.text });
          }
        }
      }
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const from = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name) out.set(clause.name.text, { kind: "import", from, name: "default" });
      const named = clause?.namedBindings;
      if (named && ts.isNamespaceImport(named)) out.set(named.name.text, { kind: "import", from, name: "*" });
      else if (named) {
        for (const e of named.elements) {
          out.set(e.name.text, { kind: "import", from, name: (e.propertyName ?? e.name).text });
        }
      }
    }
  }
  return out;
});

/** The nearest declaration of `name` around `node`. */
export function lookup(node: ts.Node, name: string): Binding | undefined {
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    const found = bindingsOf(scope).get(name);
    if (found) return found;
  }
  return undefined;
}

/** What a function without parameters returns: its one value, also by way of a variable. */
function returned(fn: ts.Node): ts.Expression | undefined {
  const value = returnedValue(fn);
  if (value) return value;
  if (!(ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn))) return undefined;
  if (fn.parameters.length > 0 || !fn.body || !ts.isBlock(fn.body) || fn.body.statements.length !== 2) return undefined;
  const [variable, last] = fn.body.statements;
  if (!ts.isVariableStatement(variable) || !ts.isReturnStatement(last) || !last.expression) return undefined;
  const [declaration, ...more] = variable.declarationList.declarations;
  if (more.length > 0 || !ts.isIdentifier(declaration.name) || !ts.isIdentifier(last.expression)) return undefined;
  return declaration.name.text === last.expression.text ? declaration.initializer : undefined;
}

/**
 * The calls whose result `value` may hand on. `instead`: something else may be
 * returned in its place (the right side of `??` and `||`, a branch).
 */
function handedOn(value: ts.Expression, instead = false): Array<{ call: ts.CallExpression; instead: boolean }> {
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
    } else if (ts.isConditionalExpression(e)) {
      return [...handedOn(e.whenTrue, true), ...handedOn(e.whenFalse, true)];
    } else if (
      ts.isBinaryExpression(e) &&
      (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return [...handedOn(e.left, instead), ...handedOn(e.right, true)];
    } else return ts.isCallExpression(e) ? [{ call: e, instead }] : [];
  }
}

const hasModifier = (node: ts.HasModifiers, kind: ts.SyntaxKind) =>
  (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);

/**
 * The flag calls of a project. `sources` are its files' texts, `isTest` says
 * which of them don't declare the app's functions, `parse` parses one once.
 */
export function flagCalls(
  sources: Map<string, string>,
  methods: string[],
  modules: Modules,
  parse: (file: string) => ts.SourceFile,
  isTest: (file: string) => boolean,
): FlagCalls {
  /** The names the app's functions are exported and called by. */
  const names = new Set<string>();
  let anyDefault = false;

  const byName = (name: string): FlagCall => (names.has(name) ? "maybe" : "no");

  const of = (call: ts.CallExpression, file: string, depth = 0): FlagCall => {
    if (call.arguments.length > 0) return "no";
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
      if (methods.includes(callee.text)) return "yes";
      const binding = lookup(call, callee.text);
      // Bound to nothing here, as with auto-imports.
      return binding ? follow(binding, file, depth, callee.text) : byName(callee.text);
    }
    if (!ts.isPropertyAccessExpression(callee)) return "no";
    const name = callee.name.text;
    if (methods.includes(name)) return "yes";
    const object = ts.isIdentifier(callee.expression) ? lookup(call, callee.expression.text) : undefined;
    return object?.kind === "import" && object.name === "*" ? imported(file, { ...object, name }, name, depth) : "no";
  };

  const follow = (binding: Binding, file: string, depth: number, local: string): FlagCall => {
    if (binding.kind === "fn") return wrapper(binding.fn, file, depth);
    return binding.kind === "import" ? imported(file, binding, local, depth) : "no";
  };

  const wrapper = (fn: ts.Node, file: string, depth: number): FlagCall => {
    const value = depth < MAX_DEPTH ? returned(fn) : undefined;
    let found: FlagCall = "no";
    for (const { call, instead } of value ? handedOn(value) : []) {
      const given = of(call, file, depth + 1);
      if (given === "yes" && !instead) return "yes";
      if (given !== "no") found = "maybe";
    }
    return found;
  };

  /** The source file at `base`, as an import specifier may name it. */
  const fileAt = (base: string): string | undefined => {
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    const candidates = [
      base,
      ...EXTENSIONS.map((ext) => stem + ext),
      ...EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
    ];
    return candidates.find((candidate) => sources.has(candidate));
  };

  /** The file a specifier names when its spelling alone says so. */
  const resolve = (file: string, from: string): string | undefined => {
    if (from.startsWith(".")) return fileAt(path.resolve(path.dirname(file), from));
    for (const dir of modules.baseDirs) {
      const found = fileAt(path.join(dir, from));
      if (found) return found;
    }
    return undefined;
  };

  /** The files, tests aside, that each word is written in: read once, however many names are looked up. */
  let written: Map<string, string[]> | undefined;
  const writtenIn = (name: string): string[] => {
    if (!written) {
      written = new Map();
      for (const [file, text] of sources) {
        if (isTest(file)) continue;
        for (const word of new Set(text.match(WORD))) {
          const files = written.get(word);
          if (files) files.push(file);
          else written.set(word, [file]);
        }
      }
    }
    return written.get(name) ?? [];
  };
  /** The files that declare an export called `name`, by name. */
  const exporters = new Map<string, string[]>();
  const declaring = (name: string): string[] => {
    let found = exporters.get(name);
    if (!found) {
      found = writtenIn(name).filter((file) => declaresExport(parse(file), name));
      exporters.set(name, found);
    }
    return found;
  };

  const imported = (
    file: string,
    binding: { from: string; name: string },
    local: string,
    depth: number,
    seen = new Set<string>(),
  ): FlagCall => {
    let target = resolve(file, binding.from);
    if (!target && modules.isOwn(binding.from)) {
      // Every file has its own default export: the name says nothing about which.
      if (binding.name === "default") return anyDefault ? "maybe" : byName(local);
      if (!names.has(binding.name)) return "no";
      const found = declaring(binding.name);
      if (found.length > 1) return anyExports(found, binding.name, depth);
      target = found[0];
    }
    if (!target) return "no";
    // Only a search that starts here is complete: one on the way may have met a cycle.
    const key = seen.size === 0 ? `${target}\0${binding.name}\0${depth}` : undefined;
    const known = key === undefined ? undefined : exports.get(key);
    if (known !== undefined) return known;
    const found = exported(target, binding.name, depth, seen);
    if (key !== undefined) exports.set(key, found);
    return found;
  };
  /** Whether one of several files that export `name` may give a flag object. */
  const several = new Map<string, FlagCall>();
  const anyExports = (files: string[], name: string, depth: number): FlagCall => {
    const key = `${name}\0${depth}`;
    let found = several.get(key);
    if (!found) {
      // Set first: one of them may import the name the same way.
      several.set(key, "no");
      found = files.some((file) => exported(file, name, depth, new Set()) !== "no") ? "maybe" : "no";
      several.set(key, found);
    }
    return found;
  };
  /** What was found for an export, so a file is read once however often it is called. */
  const exports = new Map<string, FlagCall>();

  /** Whether calling what `file` exports as `name` gives a flag object. */
  const exported = (file: string, name: string, depth: number, seen: Set<string>): FlagCall => {
    const key = `${file}\0${name}`;
    if (seen.has(key)) return "no";
    seen.add(key);
    const sf = parse(file);
    const local = (own: string): FlagCall => {
      const binding = bindingsOf(sf).get(own);
      if (!binding) return "no";
      return binding.kind === "import" ? imported(file, binding, own, depth, seen) : follow(binding, file, depth, own);
    };
    const stars: string[] = [];
    for (const statement of sf.statements) {
      if (ts.isFunctionDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        const as = hasModifier(statement, ts.SyntaxKind.DefaultKeyword) ? "default" : statement.name?.text;
        if (as === name) return wrapper(statement, file, depth);
      } else if (ts.isVariableStatement(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        const declares = statement.declarationList.declarations.some((d) => patternNames(d.name).includes(name));
        if (declares) return local(name);
      } else if (ts.isExportAssignment(statement) && name === "default") {
        const value = statement.expression;
        return ts.isIdentifier(value) ? local(value.text) : wrapper(value, file, depth);
      } else if (ts.isExportDeclaration(statement)) {
        const from = statement.moduleSpecifier;
        const specifier = from && ts.isStringLiteral(from) ? from.text : undefined;
        const clause = statement.exportClause;
        if (!clause) {
          if (specifier !== undefined) stars.push(specifier);
          continue;
        }
        if (!ts.isNamedExports(clause)) continue;
        const element = clause.elements.find((e) => e.name.text === name);
        if (!element) continue;
        const original = (element.propertyName ?? element.name).text;
        if (specifier === undefined) return local(original);
        return imported(file, { from: specifier, name: original }, original, depth, seen);
      }
    }
    for (const from of stars) {
      const found = imported(file, { from, name }, name, depth, seen);
      if (found !== "no") return found;
    }
    // CommonJS: `module.exports = { useAppFlags }`.
    return /\bmodule\.exports\b|\bexports\./.test(sources.get(file) ?? "") ? local(name) : "no";
  };

  const mentions = (text: string): boolean => {
    if (anyDefault && /\bimport\b|\brequire\(/.test(text)) return true;
    return mentionsAny(text, names);
  };

  /** Adds the names of the functions of `file` that give a flag object, and of renamed re-exports of them. */
  const declare = (file: string) => {
    const visit = (node: ts.Node): void => {
      let name: ts.Node | undefined;
      let fn: ts.Node | undefined;
      if (ts.isFunctionDeclaration(node)) {
        [name, fn] = [node.name, node];
        if (hasModifier(node, ts.SyntaxKind.DefaultKeyword) && wrapper(node, file, 0) !== "no") anyDefault = true;
      } else if (ts.isVariableDeclaration(node)) [name, fn] = [node.name, node.initializer];
      else if (ts.isExportAssignment(node)) {
        const value = node.expression;
        const given = ts.isIdentifier(value) ? names.has(value.text) : wrapper(value, file, 0) !== "no";
        anyDefault ||= given;
      } else if (ts.isExportSpecifier(node) && node.propertyName && names.has(node.propertyName.text)) {
        if (node.name.text === "default") anyDefault = true;
        else names.add(node.name.text);
      }
      if (name && fn && ts.isIdentifier(name) && !methods.includes(name.text) && wrapper(fn, file, 0) !== "no") {
        names.add(name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(file));
  };

  // The files that call a method, then those that mention what was found there, and so on. A
  // function may rest on one found later, so a file read is gone through again when it mentions a
  // name found since, and only then: no other can come out differently.
  const read = new Set<string>();
  let wanted = (text: string) => methods.some((method) => text.includes(method));
  let added = new Set<string>();
  let defaulted = false;
  for (let round = 0; round <= MAX_DEPTH; round++) {
    const next = [...sources].filter(([file, text]) => !read.has(file) && !isTest(file) && wanted(text));
    const again = [...read].filter((file) => defaulted || mentionsAny(sources.get(file) ?? "", added));
    if (next.length === 0 && again.length === 0) break;
    const known = names.size;
    const hadDefault = anyDefault;
    // What was looked up before these names were known may differ now.
    exports.clear();
    several.clear();
    for (const file of again) declare(file);
    for (const [file] of next) {
      read.add(file);
      declare(file);
    }
    added = new Set([...names].slice(known));
    defaulted = anyDefault && !hadDefault;
    wanted = mentions;
  }
  exports.clear();
  several.clear();

  return { of: (call, file) => of(call, file), mentions };
}

/** Whether one of `names` is written in `text`. */
function mentionsAny(text: string, names: Set<string>): boolean {
  if (names.size === 0) return false;
  for (const [word] of text.matchAll(IDENTIFIER)) if (names.has(word)) return true;
  return false;
}

/** Whether `sf` itself declares what it exports as `name`, rather than passing on another file's. */
function declaresExport(sf: ts.SourceFile, name: string): boolean {
  const own = bindingsOf(sf).get(name);
  return sf.statements.some((statement) => {
    if (ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement)) {
      if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return false;
      if (ts.isFunctionDeclaration(statement)) return statement.name?.text === name;
      return statement.declarationList.declarations.some((d) => patternNames(d.name).includes(name));
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (!clause || !ts.isNamedExports(clause)) return false;
      // `export { x } from "./a"` passes `x` on; a new name, or a local one, is declared here.
      return clause.elements.some(
        (e) =>
          e.name.text === name &&
          (e.propertyName !== undefined || (!statement.moduleSpecifier && own?.kind !== "import")),
      );
    }
    return (
      ts.isExpressionStatement(statement) && own !== undefined && /^(?:module\.)?exports\b/.test(statement.getText())
    );
  });
}
