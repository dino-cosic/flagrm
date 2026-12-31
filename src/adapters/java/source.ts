/** Small lexical helpers over Java source. */

import { computeLexicalMask, LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { matchBracket } from "../../core/text-utils.js";

export interface JavaSource {
  text: string;
  /** 1 where the character is code. */
  code: Uint8Array;
  /** The code alone: comments and literals are spaces, so nothing in them is read as Java. */
  plain: string;
}

export function javaSource(text: string): JavaSource {
  const mask = computeLexicalMask(text, "slash");
  const code = mask.map((c) => (c === LEX_CODE ? 1 : 0));
  let plain = "";
  for (let i = 0; i < text.length; i++) plain += code[i] || text[i] === "\n" ? text[i] : " ";
  return { text, code, plain };
}

export interface Annotation {
  /** Offset of the `@`. */
  index: number;
  /** Offset after the `)`. */
  end: number;
  /** The arguments by name (`value` for an unnamed one), as written and without comments. */
  args: Map<string, string>;
}

/** Every use of the annotations `names`, qualified or not, that has arguments. */
export function annotations({ text, code }: JavaSource, names: string[]): Annotation[] {
  if (names.length === 0) return [];
  const mask = computeLexicalMask(text, "slash");
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const out: Annotation[] = [];
  for (const m of text.matchAll(new RegExp(`@\\s*(?:[\\w$]+\\s*\\.\\s*)*(?:${escaped})\\s*\\(`, "g"))) {
    if (!code[m.index]) continue;
    const open = m.index + m[0].length - 1;
    const close = matchBracket(text, code, open, "(", ")");
    if (close === -1) continue;
    const args = new Map<string, string>();
    let depth = 0;
    let part = "";
    for (let i = open + 1; i <= close; i++) {
      const c = code[i] ? text[i] : "";
      if (i === close || (c === "," && depth === 0)) {
        const [, key, value] = /^\s*(?:([\w$]+)\s*=(?!=))?\s*([\s\S]*?)\s*$/.exec(part) as RegExpExecArray;
        if (value) args.set(key ?? "value", value);
        part = "";
        continue;
      }
      if (c && "([{".includes(c)) depth++;
      else if (c && ")]}".includes(c)) depth--;
      if (mask[i] !== LEX_COMMENT) part += text[i];
    }
    out.push({ index: m.index, end: close + 1, args });
  }
  return out;
}

/** The content of a string literal; undefined for anything else, such as a constant. */
export const literal = (value: string): string | undefined => /^"((?:\\.|[^"\\])*)"$/.exec(value)?.[1];

/** The strings of `"a"` or `{"a", "b"}`; empty when any of them isn't a literal. */
export function literals(value: string | undefined): string[] {
  if (value === undefined) return [];
  const list = /^\{([\s\S]*)\}$/.exec(value)?.[1];
  if (list === undefined) {
    const one = literal(value);
    return one === undefined ? [] : [one];
  }
  const items = [...list.matchAll(/\s*("(?:\\.|[^"\\])*"|[^,\s][^,]*)\s*(?:,|$)/g)].map((m) => literal(m[1].trim()));
  return items.every((item) => item !== undefined) ? (items as string[]) : [];
}
