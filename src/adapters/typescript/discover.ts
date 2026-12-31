/** `flagrm list` discovery for React and Node sources. */

import path from "node:path";
import ts from "typescript";
import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import { isTestPath } from "../../core/scan.js";
import type { FlagCandidate } from "../../core/types.js";
import { flagObjectReads, objectWrappers } from "./flag-objects.js";
import { discoverRegistries, REGISTRY_NAME } from "./registries.js";
import { SOURCE_FILE } from "./unused.js";

/** Literals passed to eval methods, flag registries (flags objects, enums) and reads of flag objects. */
export function discoverTypeScriptFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const { methods, attributes } = ctx.project;
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string, text: string) => {
    let sf = parsed.get(file);
    if (!sf) parsed.set(file, (sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)));
    return sf;
  };
  const sources: Array<[string, string]> = [];
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, { evalMethods: methods, attributes }));
    if (SOURCE_FILE.test(file)) sources.push([file, text]);
  }
  const calling = sources.filter(
    ([file, text]) => !isTestPath(path.relative(ctx.root, file)) && methods.some((m) => text.includes(m)),
  );
  const wrappers = objectWrappers(
    calling.map(([file, text]) => parse(file, text)),
    methods,
  );
  const callers = [...methods, ...wrappers];
  for (const [file, text] of sources) {
    const registries = REGISTRY_NAME.test(text);
    const objects = callers.some((name) => text.includes(name));
    if (!registries && !objects) continue;
    const sf = parse(file, text);
    if (registries) out.push(...discoverRegistries(sf, file, ctx.name));
    if (!objects) continue;
    for (const { property, line } of flagObjectReads(sf, methods, wrappers)) {
      out.push({ flag: property, project: ctx.name, source: "eval", file, line, camelCased: true });
    }
  }
  return out;
}
