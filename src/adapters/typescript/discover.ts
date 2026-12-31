/** `flagrm list` discovery for React and Node sources. */

import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import type { FlagCandidate } from "../../core/types.js";
import { flagObjectReads } from "./flag-objects.js";
import { discoverRegistries, REGISTRY_NAME } from "./registries.js";
import { SOURCE_FILE } from "./unused.js";

/** Literals passed to eval methods, flag registries (flags objects, enums) and reads of flag objects. */
export function discoverTypeScriptFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const { methods, attributes } = ctx.project;
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, { evalMethods: methods, attributes }));
    if (!SOURCE_FILE.test(file)) continue;
    const registries = REGISTRY_NAME.test(text);
    const objects = methods.some((method) => text.includes(method));
    if (!registries && !objects) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (registries) out.push(...discoverRegistries(sf, file, ctx.name));
    if (!objects) continue;
    for (const { property, line } of flagObjectReads(sf, methods)) {
      out.push({ flag: property, project: ctx.name, source: "eval", file, line, camelCased: true });
    }
  }
  return out;
}
