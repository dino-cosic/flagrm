/**
 * Where a flag's value goes in TypeScript code: renamed imports of a flag
 * registry (`import { FeatureFlags as AppFeatureFlags }`), so `AppFeatureFlags.X`
 * is checked like `FeatureFlags.X`, and the fields, getters, methods and
 * locals holding an evaluation of the flag
 * (`typescript/holders.ts`), and a child
 * component's input a template binds one of them to (`inputs.ts`). Each file
 * is parsed at most once, never type-checked.
 */

import path from "node:path";
import ts from "typescript";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { isTestPath } from "../../core/scan.js";
import type { FlagFlowName } from "../../core/types.js";
import { flagOfArgument, importAliases } from "../typescript/aliases.js";
import { collectSites, deriveHolders, evaluationMatcher, type TsFile } from "../typescript/holders.js";
import { childInputs } from "./inputs.js";

/** A renamed named import: `import { A as B }`, `import type { A as B }`, `import X, { A as B }`. */
const RENAMED_IMPORT = /\bimport\s*(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[^}]*\bas\s/;

export function angularFlow(ctx: ProjectContext, flags: FlagRef[], evalMethods: string[]): FlagFlow {
  const files = parseFiles(ctx, evalMethods);
  const names: FlagFlowName[] = files.flatMap((f) => importAliases(ctx, f, flags));
  if (evalMethods.length === 0) return { names, tests: [] };

  const code = files.filter((f) => !f.isTest);
  const evaluates = evaluationMatcher(evalMethods, flagOfArgument(flags, names));
  const sites = collectSites(code);
  let holders = deriveHolders(sites, evaluates);
  // One hop: a child's inputs bound to a holder, then what the child derives from them.
  const inputs = childInputs(code, holders, ctx.text);
  if (inputs.length > 0) holders = deriveHolders(sites, evaluates, inputs);
  for (const h of holders) {
    if (evalMethods.includes(h.name)) continue;
    const same = (n: FlagFlowName) => n.flag === h.flag && n.name === h.name && n.kind === h.kind && n.file === h.file;
    if (names.some(same)) continue;
    names.push({
      flag: h.flag,
      name: h.name,
      kind: h.kind,
      ...(h.ambiguous ? { ambiguous: true } : {}),
      project: ctx.name,
      file: h.file,
      line: h.line,
    });
  }
  return { names, tests: [] };
}

/** The `.ts` files any pass needs, each read and parsed once. */
function parseFiles(ctx: ProjectContext, evalMethods: string[]): TsFile[] {
  const files: TsFile[] = [];
  for (const file of ctx.files) {
    if (!file.endsWith(".ts")) continue;
    const text = ctx.text(file);
    if (text === undefined) continue;
    const wanted =
      RENAMED_IMPORT.test(text) ||
      (evalMethods.length > 0 && (text.includes("@Component") || evalMethods.some((m) => text.includes(m))));
    if (!wanted) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    files.push({ file, text, sf, isTest: isTestPath(path.relative(ctx.root, file)) });
  }
  return files;
}
