/** `flagrm list` discovery for React and Node sources. */

import path from "node:path";
import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import { isTestPath } from "../../core/scan.js";
import type { FlagCandidate } from "../../core/types.js";
import { flagObjectReads } from "./flag-objects.js";
import { projectModules } from "./modules.js";
import { discoverRegistries, REGISTRY_NAME } from "./registries.js";
import { SOURCE_FILE } from "./unused.js";
import { flagCalls } from "./wrappers.js";

/** Literals passed to eval methods, flag registries (flags objects, enums) and reads of flag objects. */
export function discoverTypeScriptFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const { methods, attributes } = ctx.project;
  const sources = new Map<string, string>();
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, { evalMethods: methods, attributes }));
    if (SOURCE_FILE.test(file)) sources.set(file, text);
  }
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string) => {
    let sf = parsed.get(file);
    if (!sf) parsed.set(file, (sf = ts.createSourceFile(file, sources.get(file) ?? "", ts.ScriptTarget.Latest, true)));
    return sf;
  };
  const calls = flagCalls(sources, methods, projectModules(ctx), parse, (file) =>
    isTestPath(path.relative(ctx.root, file)),
  );
  for (const [file, text] of sources) {
    const registries = REGISTRY_NAME.test(text);
    const objects = methods.some((m) => text.includes(m)) || text.includes("withLDConsumer") || calls.mentions(text);
    if (!registries && !objects) continue;
    const sf = parse(file);
    if (registries) out.push(...discoverRegistries(sf, file, ctx.name));
    if (!objects) continue;
    for (const { property, line, uncertain } of flagObjectReads(sf, methods, (call) => calls.of(call, file))) {
      const unsure = uncertain ? { uncertain } : {};
      out.push({ flag: property, project: ctx.name, source: "eval", file, line, camelCased: true, ...unsure });
    }
  }
  return out;
}
