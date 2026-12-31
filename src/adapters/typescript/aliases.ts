/**
 * The names TypeScript code reads a flag by: its literal, a registry's
 * qualified name (`FeatureFlags.X`) and renamed imports of that registry
 * (`import { FeatureFlags as AppFeatureFlags }`).
 */

import ts from "typescript";
import type { FlagRef, ProjectContext } from "../../core/adapter.js";
import type { FlagFlowName } from "../../core/types.js";
import { skipParens, type TsFile } from "./holders.js";

/** The flag names a renamed import in `f` gives: `AppFeatureFlags.X` for `FeatureFlags.X`. */
export function importAliases(ctx: ProjectContext, f: TsFile, flags: FlagRef[]): FlagFlowName[] {
  const names: FlagFlowName[] = [];
  for (const statement of f.sf.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (!element.propertyName) continue;
      const original = element.propertyName.text;
      const renamed = element.name.text;
      const line = f.sf.getLineAndCharacterOfPosition(element.getStart(f.sf)).line + 1;
      for (const { flag, aliases } of flags) {
        for (const alias of aliases) {
          if (!alias.startsWith(`${original}.`)) continue;
          const name = `${renamed}${alias.slice(original.length)}`;
          names.push({ flag, name, kind: "alias", project: ctx.name, file: f.file, line });
        }
      }
    }
  }
  return names;
}

/**
 * The flag an eval call's first argument names: its string literal, one of
 * its qualified names (`FeatureFlags.X`), or an import alias of one declared
 * in the same file (`AppFeatureFlags.X`).
 */
export function flagOfArgument(
  flags: FlagRef[],
  aliases: FlagFlowName[],
): (file: TsFile, arg: ts.Expression) => string | undefined {
  const literals = new Set(flags.map((f) => f.flag));
  const qualified = new Map<string, string>();
  for (const { flag, aliases: names } of flags) {
    for (const name of names) if (!qualified.has(name)) qualified.set(name, flag);
  }
  const imported = new Map<string, Map<string, string>>();
  for (const a of aliases) {
    const inFile = imported.get(a.file) ?? new Map<string, string>();
    inFile.set(a.name, a.flag);
    imported.set(a.file, inFile);
  }
  return (file: TsFile, arg: ts.Expression): string | undefined => {
    const value = skipParens(arg);
    if (ts.isStringLiteralLike(value)) return literals.has(value.text) ? value.text : undefined;
    const text = value.getText(file.sf).replace(/\s+/g, "");
    return qualified.get(text) ?? imported.get(file.file)?.get(text);
  };
}
