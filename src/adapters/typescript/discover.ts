/** `flagrm list` discovery for React and Node sources. */

import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverRegistries, REGISTRY_NAME } from "./registries.js";
import { SOURCE_FILE } from "./unused.js";

/** Literals passed to eval methods, and flag registries (flags objects, enums). */
export function discoverTypeScriptFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const classify = { evalMethods: ctx.project.methods, attributes: ctx.project.attributes };
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, classify));
    if (!SOURCE_FILE.test(file) || !REGISTRY_NAME.test(text)) continue;
    out.push(...discoverRegistries(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), file, ctx.name));
  }
  return out;
}
