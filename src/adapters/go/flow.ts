/**
 * Where Go code puts a flag's value: variables, the first name of a
 * `value, err :=` assignment, struct fields, and functions or methods whose
 * body only returns it.
 */

import { LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import type { FlowFile, FlowLanguage, FlowTarget } from "../shared/lexical-flow.js";

/** A line that ends like this goes on in the next one (Go ends a statement after a name, literal or `)`). */
const CONTINUES = /(?:(?<!\+)\+|(?<!-)-|[=*/%&|^<>!,.([])$/;

/** After `}`, `if` or `switch`; `var`; then one name, or several of which the first holds the value. */
const ASSIGNS =
  /^\s*(?:(?:else\s+)?(?:if|switch)\s+)?(?:var\s+([A-Za-z_]\w*)(?:\s+bool)?|([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*))(?:\s*,\s*[A-Za-z_]\w*)*\s*:?=\s*$/;

/** A key of a composite literal, the first or a later one. */
const KEY = /(?:^|,)\s*([A-Za-z_]\w*)\s*:\s*$/;

const isCode = (file: FlowFile, i: number) => file.mask[i] === LEX_CODE;

/** The last two characters before `index`, not counting spaces and comments at the end. */
function codeBefore(file: FlowFile, index: number): string {
  let i = index - 1;
  while (i >= 0 && (file.mask[i] === LEX_COMMENT || /\s/.test(file.text[i]))) i--;
  return file.text.slice(Math.max(0, i - 1), i + 1);
}

function statementStart(file: FlowFile, index: number): number {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (!isCode(file, i) && file.text[i] !== "\n") continue;
    const c = file.text[i];
    if (c === ")" || c === "]") depth++;
    else if (c === "(" || c === "[") depth--;
    else if (depth > 0) continue;
    else if (c === ";" || c === "{" || c === "}") return i + 1;
    else if (c === "\n" && !CONTINUES.test(codeBefore(file, i))) return i + 1;
  }
  return 0;
}

/** Whether the `{` that opens the literal around `index` follows a map type, whose keys aren't fields. */
function inMap(file: FlowFile, index: number): boolean {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (!isCode(file, i)) continue;
    if (file.text[i] === "}") depth++;
    else if (file.text[i] === "{" && depth-- === 0)
      return /\bmap\s*\[[^{}]*\][\w.*[\]]*\s*$/.test(file.text.slice(0, i));
  }
  return false;
}

function target(before: string, file: FlowFile, index: number): FlowTarget | undefined {
  const assigned = ASSIGNS.exec(before);
  if (assigned) {
    const path = (assigned[1] ?? assigned[2]).split(".");
    const name = path[path.length - 1].trim();
    if (name === "_") return undefined;
    return { name, kind: path.length > 1 ? "field" : "local" };
  }
  if (/^\s*(?:case|default)\b/.test(before)) return undefined;
  const key = KEY.exec(before)?.[1];
  return key && !inMap(file, index) ? { name: key, kind: "field" } : undefined;
}

/** A top-level `func` or method, whose braces hold nothing before the `return`; gofmt starts it at column 0. */
const DECLARATION =
  /^func[ \t]*(?:\([^()]*\)[ \t]*)?([A-Za-z_]\w*)[ \t]*(?:\[[^\]]*\])?\([^{}]*\)[^{}]*\{\s*return\s+$/;

function wrapper(file: FlowFile, start: number, end: number): { name: string; line: number } | undefined {
  if (!/^[\s;]*\}/.test(file.text.slice(end))) return undefined;
  const before = file.text.slice(0, start);
  const from = [...before.matchAll(/^func\b/gm)].pop()?.index;
  if (from === undefined || !isCode(file, from)) return undefined;
  const found = DECLARATION.exec(before.slice(from));
  return found ? { name: found[1], line: file.source.position(from).line } : undefined;
}

export const goLanguage: FlowLanguage = {
  matches: (file) => file.endsWith(".go"),
  statementStart,
  target,
  wrapper,
};
