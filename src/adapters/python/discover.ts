/**
 * Candidate flags in Python code: what the generic discovery finds, and the
 * string members of a flags class (`class Flags(StrEnum): NEW_CHECKOUT =
 * "new-checkout"`), which the code reads as `Flags.NEW_CHECKOUT`.
 */

import type { ProjectContext } from "../../core/adapter.js";
import { blockEnd, pythonLines } from "../../core/python-lines.js";
import { computeLexicalMask } from "../../core/scan.js";
import { SourceText } from "../../core/source-text.js";
import type { FlagCandidate } from "../../core/types.js";
import { discoverGeneric } from "../generic/discover.js";

const FLAG_CLASS = /^class\s+(\w*(?:flag|feature|toggle)\w*)\b/i;

/** `NEW_CHECKOUT = "new-checkout"`, with or without a type; `__tablename__` and the like aren't flags. */
const STRING_MEMBER = /^(?!__)([A-Za-z_]\w*)\s*(?::[\w.[\] \t\n]+)?=\s*(["'])([\w.:/-]{1,100})\2$/;

function classMembers(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  for (const file of ctx.files) {
    const text = file.endsWith(".py") ? ctx.text(file) : undefined;
    if (text === undefined) continue;
    const lines = pythonLines(text, computeLexicalMask(text, "python"));
    const source = new SourceText(file, text);
    for (let at = 0; at < lines.length; at++) {
      const name = FLAG_CLASS.exec(lines[at].text)?.[1];
      if (!name) continue;
      const body = lines.slice(at + 1, blockEnd(lines, at));
      for (const line of body) {
        // The class's own statements: a method's are indented deeper.
        const member = line.indent === body[0].indent ? STRING_MEMBER.exec(line.text) : null;
        if (!member) continue;
        out.push({
          flag: member[3],
          project: ctx.name,
          source: "constant",
          file,
          line: source.position(line.from).line,
          symbol: `${name}.${member[1]}`,
          symbolKind: "const",
        });
      }
    }
  }
  return out;
}

export function discoverPythonFlags(ctx: ProjectContext): FlagCandidate[] {
  const members = classMembers(ctx);
  const key = (c: FlagCandidate) => `${c.file}:${c.line}:${c.flag}`;
  const declared = new Set(members.map(key));
  // A member passed to an evaluation is also a plain constant to the generic discovery.
  const found = discoverGeneric(ctx).filter((c) => c.source !== "constant" || !declared.has(key(c)));
  return [...found, ...members];
}
