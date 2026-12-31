/**
 * TypeScript "unused" diagnostics for `verify`'s dead-code check: the
 * compiler's own `noUnusedLocals`/`noUnusedParameters` analysis, run in
 * memory on the changed files only, then on their baseline versions so
 * pre-existing findings can be subtracted.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  newDiagnostics,
  type UnusedDiagnostic,
  type UnusedDiagnosticsInput,
  type UnusedDiagnosticsResult,
} from "../../core/adapter.js";

/** "declared but never read/used" (locals, imports, private members, type parameters, destructuring). */
const UNUSED_CODES = new Set([6133, 6138, 6192, 6196, 6198, 6199, 6205]);

const OPTIONS: ts.CompilerOptions = {
  noUnusedLocals: true,
  noUnusedParameters: true,
  experimentalDecorators: true,
  allowJs: true,
  checkJs: true,
  jsx: ts.JsxEmit.Preserve,
  noLib: true,
  noResolve: true,
  types: [],
  target: ts.ScriptTarget.ES2022,
};

/** The names a parameter binds: itself, or the elements of its destructuring pattern. */
function bindings(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindings(element.name) : []));
}

/**
 * ESLint's `after-used`: the offsets of `starts` that are about a parameter
 * nothing is left of, with a used one after it, as in `(req, res) => res.send()`.
 * One unused name beside a used one in the same pattern is not among them.
 */
function beforeUsedParameter(sf: ts.SourceFile, starts: number[]): Set<number> {
  const out = new Set<number>();
  const sorted = [...starts].sort((a, b) => a - b);
  /** The starts inside `node`, found by halving: a large file has thousands of both. */
  const within = (node: ts.Node) => {
    const from = node.getStart(sf);
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < from) low = middle + 1;
      else high = middle;
    }
    let to = low;
    while (to < sorted.length && sorted[to] < node.end) to++;
    return sorted.slice(low, to);
  };
  const unused = (p: ts.ParameterDeclaration) => {
    const flagged = within(p.name);
    // One diagnostic for the whole pattern starts where the pattern does.
    if (flagged.includes(p.name.getStart(sf))) return true;
    return bindings(p.name).every((id) => id.text.startsWith("_") || within(id).length > 0);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      let usedLater = false;
      for (const p of [...node.parameters].reverse()) {
        if (!unused(p)) usedLater = true;
        // A constructor's `private x` is a member, not only a position.
        else if (usedLater && !ts.getModifiers(p)) for (const start of within(p.name)) out.add(start);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function diagnose(files: Array<{ file: string; text: string }>, afterUsed: boolean): UnusedDiagnostic[] {
  // Unused-ness is decided per file by the binder, so neither lib files nor the
  // rest of the program are needed; unresolved imports do not matter here.
  // Keyed by the name TypeScript asks for: it turns `\` into `/` (Windows paths).
  const originals = new Map(files.map(({ file }) => [file.replace(/\\/g, "/"), file] as const));
  const sources = new Map(
    files.map(({ file, text }) => {
      const name = file.replace(/\\/g, "/");
      return [name, ts.createSourceFile(name, text, OPTIONS.target!, true)] as const;
    }),
  );
  const host: ts.CompilerHost = {
    getSourceFile: (file) => sources.get(file),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (file) => file,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (file) => sources.has(file),
    readFile: () => undefined,
  };
  const program = ts.createProgram([...sources.keys()], OPTIONS, host);
  const out: UnusedDiagnostic[] = [];
  for (const [name, sf] of sources) {
    const file = originals.get(name) ?? name;
    const unused = program.getSemanticDiagnostics(sf).filter((d) => UNUSED_CODES.has(d.code));
    const skipped = afterUsed
      ? beforeUsedParameter(
          sf,
          unused.flatMap((d) => d.start ?? []),
        )
      : new Set<number>();
    for (const d of unused) {
      if (d.start === undefined || skipped.has(d.start)) continue;
      out.push({
        file,
        line: sf.getLineAndCharacterOfPosition(d.start).line + 1,
        code: `TS${d.code}`,
        message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Diagnostics in each file's current text that its baseline text (if any) did not have. */
export function diagnoseUnusedTs(
  files: Array<{ file: string; text: string; baseline?: string }>,
  afterUsed = false,
): UnusedDiagnostic[] {
  const current = diagnose(files, afterUsed);
  const before = diagnose(
    files.flatMap(({ file, baseline }) => (baseline === undefined ? [] : [{ file, text: baseline }])),
    afterUsed,
  );
  return newDiagnostics(current, before);
}

/** `.ts`, `.js` and their `x`, `m` and `c` forms. */
export const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
export const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/**
 * `javascript` is the `typescript` adapter: JavaScript and JSX files are
 * checked too, and unused parameters follow `after-used`. Angular checks `.ts`
 * files and reports every unused parameter.
 */
export function typescriptUnusedDiagnostics(
  input: UnusedDiagnosticsInput,
  { javascript = false } = {},
): UnusedDiagnosticsResult {
  const checked = javascript
    ? (file: string) => SOURCE_FILE.test(file) && !DECLARATION_FILE.test(file)
    : (file: string) => file.endsWith(".ts") && !file.endsWith(".d.ts");
  const files = input.changedFiles.filter(checked).map((file) => ({
    file: path.resolve(file),
    text: fs.readFileSync(file, "utf8"),
    baseline: input.baselineText(file),
  }));
  return { diagnostics: diagnoseUnusedTs(files, javascript), compared: true };
}
