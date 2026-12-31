/**
 * Where a flag's value goes in React and Node code: the locals, module
 * constants, functions and hooks that only return it (`holders.ts`), the flags
 * read from a flag object (`flag-objects.ts`) and, one hop further, a
 * component's prop (`props.ts`). Calls of the functions found are followed one
 * more pass. Each file is parsed once, never type-checked.
 */

import path from "node:path";
import ts from "typescript";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { camelKey } from "../../core/flag-words.js";
import { isTestPath } from "../../core/scan.js";
import type { FlagFlowName } from "../../core/types.js";
import { flagOfArgument, importAliases } from "./aliases.js";
import { flagReadNodes } from "./flag-objects.js";
import {
  collectSites,
  deriveHolders,
  type Evaluates,
  evaluationMatcher,
  type Holder,
  skipNot,
  type TsFile,
} from "./holders.js";
import { projectModules } from "./modules.js";
import { componentProps } from "./props.js";
import { DECLARATION_FILE, SOURCE_FILE } from "./unused.js";
import { flagCalls } from "./wrappers.js";

/** A renamed named import, as in `import { A as B }`. */
// `[^{}]`: an `import {` that never closes is read to the next brace only.
const RENAMED_IMPORT = /\bimport\s*(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[^{}]*\bas\s/;

export function typescriptFlow(ctx: ProjectContext, flags: FlagRef[], methods: string[]): FlagFlow {
  const files = parseFiles(ctx);
  const names: FlagFlowName[] = [];
  const added = new Set<string>();
  const add = (name: Omit<FlagFlowName, "project">) => {
    // A wrapper named like an evaluation method would match every evaluation.
    if (methods.includes(name.name)) return;
    const key = [name.flag, name.name, name.kind, name.file].join("\0");
    if (added.has(key)) return;
    added.add(key);
    names.push({ ...name, project: ctx.name });
  };
  for (const name of files.flatMap((f) => importAliases(ctx, f, flags))) add(name);
  if (methods.length === 0) return { names, tests: [] };

  const code = files.filter((f) => !f.isTest);
  const { reads, seeds } = flagObjects(ctx, code, flags, methods, add);
  const call = evaluationMatcher(methods, flagOfArgument(flags, names));
  const sites = collectSites(code, { functions: true });
  const declared = declarations(code);
  const isShared = (h: Holder) => (h.kind === "method" || h.kind === "property") && (declared.get(h.name) ?? 0) > 1;
  const derive = (evaluates: Evaluates) => {
    const holders = deriveHolders(sites, evaluates, seeds);
    return holders.map((h) => (isShared(h) ? { ...h, ambiguous: true } : h));
  };

  // Pass 1: evaluations and flag object reads. Pass 2: calls of the functions pass 1 found, too.
  const direct = unwrapping((file, expr) => reads.get(expr) ?? call(file, expr), reads);
  const wrappers = new Map<string, string>();
  for (const h of derive(direct)) if (h.kind === "method" && !h.ambiguous) wrappers.set(h.name, h.flag);
  const followed = unwrapping((file, expr) => reads.get(expr) ?? call(file, expr) ?? callOf(wrappers, expr), reads);
  const holders = derive(followed);

  for (const h of [...holders, ...componentProps(code, holders, followed)]) {
    add({
      flag: h.flag,
      name: h.name,
      kind: h.kind,
      ...(h.ambiguous ? { ambiguous: true } : {}),
      file: h.file,
      line: h.line,
    });
  }
  return { names, tests: [] };
}

/** The non-test sources, and the tests that rename an import. */
function parseFiles(ctx: ProjectContext): TsFile[] {
  const files: TsFile[] = [];
  for (const file of ctx.files) {
    if (!SOURCE_FILE.test(file) || DECLARATION_FILE.test(file)) continue;
    const text = ctx.text(file);
    if (text === undefined) continue;
    const isTest = isTestPath(path.relative(ctx.root, file));
    if (isTest && !RENAMED_IMPORT.test(text)) continue;
    files.push({ file, text, sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), isTest });
  }
  return files;
}

/** The flag spelled like a property of a flag object: the only one, or else the one named exactly so. */
function flagOfProperty(flags: FlagRef[], property: string): string | undefined {
  const spelled = flags.filter((f) => camelKey(f.flag) === property);
  return (spelled.length === 1 ? spelled[0] : spelled.find((f) => f.flag === property))?.flag;
}

/**
 * The flag object reads of `files`: the flag each member access reads, a local
 * holder for each destructured flag, and `flags.newCheckout` as an alias.
 */
function flagObjects(
  ctx: ProjectContext,
  files: TsFile[],
  flags: FlagRef[],
  methods: string[],
  add: (name: Omit<FlagFlowName, "project">) => void,
): { reads: Map<ts.Node, string>; seeds: Holder[] } {
  const reads = new Map<ts.Node, string>();
  const seeds: Holder[] = [];
  const sources = new Map<string, string>();
  for (const file of ctx.files) {
    const text = SOURCE_FILE.test(file) ? ctx.text(file) : undefined;
    if (text !== undefined) sources.set(file, text);
  }
  const parsed = new Map(files.map((f) => [f.file, f.sf]));
  const parse = (file: string) => {
    let sf = parsed.get(file);
    if (!sf) parsed.set(file, (sf = ts.createSourceFile(file, sources.get(file) ?? "", ts.ScriptTarget.Latest, true)));
    return sf;
  };
  const calls = flagCalls(sources, methods, projectModules(ctx), parse, (file) =>
    isTestPath(path.relative(ctx.root, file)),
  );
  for (const { file, text, sf } of files) {
    const reading = methods.some((m) => text.includes(m)) || text.includes("withLDConsumer") || calls.mentions(text);
    if (!reading) continue;
    for (const { read, node } of flagReadNodes(sf, methods, (call) => calls.of(call, file))) {
      // Only what is certain may be recorded.
      if (read.uncertain) continue;
      const flag = flagOfProperty(flags, read.property);
      if (!flag) continue;
      if (!ts.isBindingElement(node)) reads.set(node, flag);
      if (read.access) add({ flag, name: read.access, kind: "alias", file, line: read.line });
      if (read.binding) {
        let fn: ts.Node | undefined = node.parent;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        let cls: ts.Node | undefined = node.parent;
        while (cls && !ts.isClassLike(cls)) cls = cls.parent;
        seeds.push({
          flag,
          name: read.binding,
          kind: "local",
          file,
          line: read.line,
          ...(fn ? { fn } : {}),
          ...(cls && ts.isClassLike(cls) ? { cls } : {}),
        });
      }
    }
  }
  return { reads, seeds };
}

/** `evaluates`, also through `await` and the `.value` of OpenFeature's details. */
function unwrapping(evaluates: Evaluates, reads: Map<ts.Node, string>): Evaluates {
  return (file, expr) => {
    let e = skipNot(expr);
    for (;;) {
      if (reads.has(e)) break;
      if (ts.isAwaitExpression(e)) e = skipNot(e.expression);
      else if (ts.isPropertyAccessExpression(e) && e.name.text === "value") e = skipNot(e.expression);
      else break;
    }
    return evaluates(file, e);
  };
}

/** The flag a call without arguments of a wrapper gives. */
function callOf(wrappers: Map<string, string>, expr: ts.Expression): string | undefined {
  if (!ts.isCallExpression(expr) || expr.arguments.length > 0) return undefined;
  const callee = expr.expression;
  if (ts.isIdentifier(callee)) return wrappers.get(callee.text);
  return ts.isPropertyAccessExpression(callee) ? wrappers.get(callee.name.text) : undefined;
}

/** How often each name is declared as a function, method, getter or module constant. */
function declarations(files: TsFile[]): Map<string, number> {
  const counts = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    let name: ts.Node | undefined;
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) {
      name = node.body ? node.name : undefined;
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const isFunction = ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer);
      if (isFunction || ts.isSourceFile(node.parent.parent.parent)) name = node.name;
    }
    if (name && ts.isIdentifier(name)) counts.set(name.text, (counts.get(name.text) ?? 0) + 1);
    ts.forEachChild(node, visit);
  };
  for (const { sf } of files) visit(sf);
  return counts;
}
