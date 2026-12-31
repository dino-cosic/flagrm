/** Java flag discovery: what every stack has, enum members, and Spring. */

import type { ProjectContext } from "../../core/adapter.js";
import { SourceText } from "../../core/source-text.js";
import { bracketPairs } from "../../core/text-utils.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverGeneric } from "../generic/discover.js";
import { javaSource } from "./source.js";
import { discoverSpring } from "./spring.js";

const FLAG_ENUM = /\benum\s+([\w$]*(?:[Ff]lag|[Ff]eature|[Tt]oggle|FLAG|FEATURE|TOGGLE)[\w$]*)/g;
/** What tells an enum's constants apart: annotations, names, brackets and separators. */
const CONSTANT_TOKEN = /@\s*[\w$.]+|[\w$]+|[()[\]{},;]/g;

export function discoverJavaFlags(ctx: ProjectContext): FlagCandidate[] {
  const out = discoverGeneric(ctx);
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    // One at a time: a file can hold more flags than a call takes arguments.
    if (file.endsWith(".java")) for (const c of enumFlags(text, file, ctx.name)) out.push(c);
    for (const c of discoverSpring(text, file, ctx.name, ctx.project.attributes)) out.push(c);
  }
  return out;
}

/** The constants of an enum named like a flag, feature or toggle; its fields and methods are not. */
function enumFlags(text: string, file: string, project: string): FlagCandidate[] {
  const { code, plain } = javaSource(text);
  const pairs = bracketPairs(plain, code);
  const lines = new SourceText(file, text);
  const out: FlagCandidate[] = [];
  /** The next `{`, kept so that declarations without one don't each search for it. */
  let open = -1;
  for (const m of plain.matchAll(FLAG_ENUM)) {
    if (open < m.index) open = plain.indexOf("{", m.index + m[0].length);
    if (open === -1) break;
    const close = pairs[open];
    let expected = true;
    const tokens = new RegExp(CONSTANT_TOKEN);
    tokens.lastIndex = open + 1;
    for (let t = tokens.exec(plain); t && t.index < close; t = tokens.exec(plain)) {
      const [token] = t;
      // The constants end here.
      if (token === ";") break;
      if (token === ",") expected = true;
      else if ("([{".includes(token)) {
        if (pairs[t.index] === -1) break;
        tokens.lastIndex = pairs[t.index] + 1;
      } else if (expected && /^[\w$]/.test(token)) {
        out.push({
          flag: token,
          project,
          source: "constant",
          file,
          line: lines.position(t.index).line,
          symbol: `${m[1]}.${token}`,
          symbolKind: "enum-member",
        });
        expected = false;
      }
    }
  }
  return out;
}
