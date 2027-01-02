/** `flagrm list` discovery for React and Node sources. */

import type { ProjectContext } from "../../core/adapter.js";
import { discoverInText } from "../../core/discover.js";
import type { FlagCandidate } from "../../core/types.js";
import { analysis } from "./analysis.js";
import { discoverRegistries, REGISTRY_NAME } from "./registries.js";

/** Literals passed to eval methods, flag registries (flags objects, enums) and reads of flag objects. */
export function discoverTypeScriptFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const { methods, attributes } = ctx.project;
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, { evalMethods: methods, attributes }));
  }
  const { sources, reads, parse } = analysis(ctx);
  for (const [file, text] of sources) {
    if (REGISTRY_NAME.test(text)) out.push(...discoverRegistries(parse(file), file, ctx.name));
    for (const { read } of reads(file)) {
      const { property, line, uncertain, exact } = read;
      const unsure = uncertain ? { uncertain } : {};
      const camelCased = exact ? {} : { camelCased: true };
      out.push({ flag: property, project: ctx.name, source: "eval", file, line, ...camelCased, ...unsure });
    }
  }
  return out;
}
