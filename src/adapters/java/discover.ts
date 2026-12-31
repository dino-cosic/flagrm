/** Java flag discovery: what every stack has, enum members, and Spring. */

import type { ProjectContext } from "../../core/adapter.js";
import { SourceText } from "../../core/source-text.js";
import { matchBracket } from "../../core/text-utils.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverGeneric } from "../generic/discover.js";
import { javaSource } from "./source.js";
import { discoverSpring } from "./spring.js";

const FLAG_ENUM = /\benum\s+([\w$]*(?:[Ff]lag|[Ff]eature|[Tt]oggle|FLAG|FEATURE|TOGGLE)[\w$]*)/g;

export function discoverJavaFlags(ctx: ProjectContext): FlagCandidate[] {
  const out = discoverGeneric(ctx);
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    if (file.endsWith(".java")) out.push(...enumFlags(text, file, ctx.name));
    out.push(...discoverSpring(text, file, ctx.name, ctx.project.attributes));
  }
  return out;
}

/** The constants of an enum named like a flag, feature or toggle; its fields and methods are not. */
function enumFlags(text: string, file: string, project: string): FlagCandidate[] {
  const { code, plain } = javaSource(text);
  const lines = new SourceText(file, text);
  const out: FlagCandidate[] = [];
  for (const m of plain.matchAll(FLAG_ENUM)) {
    const open = plain.indexOf("{", m.index + m[0].length);
    const close = open === -1 ? -1 : matchBracket(plain, code, open, "{", "}");
    if (close === -1) continue;
    let depth = 0;
    let start = open + 1;
    for (let i = open + 1; i <= close; i++) {
      const c = plain[i];
      const last = i === close || (c === ";" && depth === 0);
      if (last || (c === "," && depth === 0)) {
        // Past the annotations, the first name is the constant's.
        const part = plain.slice(start, i);
        const bare = part.replace(/@\s*[\w$.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?/g, (a) => a.replace(/[^\n]/g, " "));
        const name = /[\w$]+/.exec(bare);
        if (name) {
          out.push({
            flag: name[0],
            project,
            source: "constant",
            file,
            line: lines.position(start + name.index).line,
            symbol: `${m[1]}.${name[0]}`,
            symbolKind: "enum-member",
          });
        }
        start = i + 1;
      } else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      if (last) break;
    }
  }
  return out;
}
