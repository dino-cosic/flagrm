/**
 * Where Go code puts a flag's value: variables, the first name of a
 * `value, err :=` assignment, struct fields, and functions or methods whose
 * body only returns it.
 */

import { memo } from "../../core/memo.js";
import { LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import type { FlowFile, FlowLanguage, FlowTarget } from "../shared/lexical-flow.js";

/** A line that ends like this goes on in the next one (Go ends a statement after a name, literal or `)`). */
const CONTINUES = /(?:(?<!\+)\+|(?<!-)-|[=*/%&|^<>!,.([])$/;

/** After a comma, the next name of a list that is being assigned to (`a, b :=`). */
const NEXT_NAME = /\s*[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*(?:\s+bool)?\s*[,:=]/y;
/** A composite literal's key, which `NEXT_NAME` would also match. */
const NEXT_KEY = /\s*[A-Za-z_]\w*\s*:(?!=)/y;

/** After `}`, `if` or `switch`; `var`; then one name, or several of which the first holds the value. */
const ASSIGNS =
  /^\s*(?:(?:else\s+)?(?:if|switch)\s+)?(?:var\s+([A-Za-z_]\w*)(?:\s+bool)?|([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)(?:\s+bool)?)(?:\s*,\s*[A-Za-z_]\w*)*\s*:?=\s*$/;

/** A key of a composite literal, the first or a later one. */
const KEY = /(?:^|,)\s*([A-Za-z_]\w*)\s*:\s*$/;

const isCode = (file: FlowFile, i: number) => file.mask[i] === LEX_CODE;

/**
 * Per offset, in one pass so that a large literal isn't read once for each
 * evaluation in it: where its statement starts (at the latest comma that
 * doesn't separate assigned names) and the `{` it is directly in, or -1.
 * `previous` is each `{`'s nearest brace before it.
 */
const layout = memo((file: FlowFile) => {
  const { text } = file;
  // So that a comment between the names of a list doesn't hide the next one.
  const uncommented = text
    .split("")
    .map((c, i) => (file.mask[i] === LEX_COMMENT ? " " : c))
    .join("");
  const starts = new Int32Array(text.length + 1);
  const braces = new Int32Array(text.length + 1).fill(-1);
  const previous = new Map<number, number>();
  // The brackets around the offset, each with the statement start and brace outside it.
  const open: Array<{ c: string; start: number; brace: number }> = [];
  let start = 0;
  let brace = -1;
  let lastBrace = -1;
  let code = -1;
  for (let i = 0; i <= text.length; i++) {
    starts[i] = start;
    braces[i] = brace;
    if (i === text.length) break;
    const c = text[i];
    if (c === "\n") {
      if (!CONTINUES.test(text.slice(Math.max(0, code - 1), code + 1))) start = i + 1;
      continue;
    }
    const previousCode = code;
    if (file.mask[i] !== LEX_COMMENT && !/\s/.test(c)) code = i;
    if (!isCode(file, i)) continue;
    if (c === "(" || c === "[") {
      open.push({ c, start, brace });
      // Each entry of a `var (` block is a statement of its own, the first one too.
      if (c === "(" && /(?<![\w.])var$/.test(text.slice(Math.max(0, previousCode - 3), previousCode + 1)))
        start = i + 1;
    } else if (c === ")" || c === "]") {
      const outer = open.pop();
      if (outer) ({ start, brace } = outer);
    } else if (c === "{") {
      previous.set(i, lastBrace);
      open.push({ c, start, brace });
      lastBrace = i;
      brace = i;
      start = i + 1;
    } else if (c === "}") {
      // Brackets left open inside the braces end with them.
      let outer = open.pop();
      while (outer && outer.c !== "{") outer = open.pop();
      brace = outer?.brace ?? -1;
      lastBrace = i;
      start = i + 1;
    } else if (c === ";") start = i + 1;
    else if (c === ",") {
      NEXT_KEY.lastIndex = NEXT_NAME.lastIndex = i + 1;
      if (NEXT_KEY.test(uncommented) || !NEXT_NAME.test(uncommented)) start = i + 1;
    }
  }
  return { starts, braces, previous, maps: new Map<number, boolean>() };
});

function statementStart(file: FlowFile, index: number): number {
  return layout(file).starts[index];
}

/** Whether `before`, which ends where a literal's `{` is, ends with a map type. */
function endsWithMapType(before: string): boolean {
  const trimmed = before.trimEnd();
  let tail = trimmed.length;
  while (tail > 0 && /[\w.*[\]]/.test(trimmed[tail - 1])) tail--;
  const map = /\bmap\s*\[/.exec(trimmed);
  const close = trimmed.lastIndexOf("]");
  return map !== null && close >= map.index + map[0].length && close >= tail - 1;
}

/** Whether the `{` that opens the literal around `index` follows a map type, whose keys aren't fields. */
function inMap(file: FlowFile, index: number): boolean {
  const { braces, previous, maps } = layout(file);
  const brace = braces[index];
  if (brace === -1) return false;
  let map = maps.get(brace);
  if (map === undefined) {
    map = endsWithMapType(file.text.slice((previous.get(brace) ?? -1) + 1, brace));
    maps.set(brace, map);
  }
  return map;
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

/** A top-level `func` or method up to its `{`; gofmt starts it at column 0. */
const DECLARATION = /^func[ \t]*(?:\([^()]*\)[ \t]*)?([A-Za-z_]\w*)[ \t]*(?:\[[^\]]*\])?\(/;

/** Each top-level `func`, with its first brace and, when it declares a function that brace opens, the name. */
const functions = memo((file: FlowFile) => {
  const braces = /[{}]/g;
  let brace: number | undefined = -1;
  return [...file.text.matchAll(/^func\b/gm)].map(({ index }) => {
    if (brace !== undefined && brace < index) {
      braces.lastIndex = index;
      brace = braces.exec(file.text)?.index;
    }
    const header = file.text.slice(index, brace ?? index);
    const found = brace !== undefined && file.text[brace] === "{" ? DECLARATION.exec(header) : null;
    const name = found && header.indexOf(")", found[0].length) !== -1 ? found[1] : undefined;
    return { from: index, brace, name };
  });
});

function wrapper(file: FlowFile, start: number, end: number): { name: string; line: number } | undefined {
  // Only `{ return` before the evaluation and `}` after it: comments aside, the braces hold nothing else.
  const blank = (at: number) => file.mask[at] === LEX_COMMENT || /\s/.test(file.text[at]);
  let after = end;
  while (after < file.text.length && (blank(after) || file.text[after] === ";")) after++;
  if (file.text[after] !== "}") return undefined;
  let i = start;
  while (i > 0 && blank(i - 1)) i--;
  if (i === start || !file.text.startsWith("return", i - 6)) return undefined;
  i -= 6;
  while (i > 0 && blank(i - 1)) i--;
  const all = functions(file);
  let low = 0;
  for (let high = all.length; low < high; ) {
    const middle = (low + high) >> 1;
    if (all[middle].from < start) low = middle + 1;
    else high = middle;
  }
  const found = all[low - 1];
  if (!found?.name || found.brace !== i - 1 || !isCode(file, found.from)) return undefined;
  return { name: found.name, line: file.source.position(found.from).line };
}

export const goLanguage: FlowLanguage = {
  matches: (file) => file.endsWith(".go"),
  statementStart,
  target,
  wrapper,
};
