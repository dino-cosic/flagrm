/**
 * Python's logical lines, read lexically: a statement runs on over the line
 * breaks inside brackets, inside a triple-quoted string and after a `\`, and
 * its indentation says which block it belongs to.
 */

import { memo } from "./memo.js";
import { LEX_CODE, LEX_COMMENT, LEX_STRING } from "./scan.js";

export interface PythonLine {
  /** Offset of the first character that isn't indentation. */
  from: number;
  /** Offset of the line break that ends the statement. */
  to: number;
  /** The column of `from`, a tab reaching the next multiple of 8 as Python counts it. */
  indent: number;
  /** The statement with its comments blanked, trimmed. */
  text: string;
}

/** The statements of `text` (`\n` line ends), `mask` its `computeLexicalMask`; blank and comment lines left out. */
export function pythonLines(text: string, mask: Uint8Array): PythonLine[] {
  const out: PythonLine[] = [];
  let depth = 0;
  let start = 0;
  let line = "";
  // The last character of `line` that isn't space: reading the line's end each time would copy it.
  let last = "";
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (mask[i] === LEX_CODE && "([{".includes(c)) depth++;
    else if (mask[i] === LEX_CODE && ")]}".includes(c)) depth--;
    const ends = i === text.length || (c === "\n" && depth <= 0 && mask[i] !== LEX_STRING && last !== "\\");
    if (!ends) {
      const kept = mask[i] === LEX_COMMENT && c !== "\n" ? " " : c;
      line += kept;
      if (!/\s/.test(kept)) last = kept;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed) {
      const from = start + (line.length - line.trimStart().length);
      // A blanked comment above the statement, or a `\` break, may precede it: count its own line only.
      const own = text.slice(text.lastIndexOf("\n", from - 1) + 1, from);
      let indent = 0;
      for (const space of own) indent = space === "\t" ? indent + 8 - (indent % 8) : indent + 1;
      out.push({ from, to: i, indent, text: trimmed });
    }
    start = i + 1;
    line = "";
    last = "";
    depth = Math.max(depth, 0);
  }
  return out;
}

/** The index of the line that starts at or before `offset` last, or -1. */
export function lineContaining(lines: PythonLine[], offset: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].from <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi;
}

/** For each line, the index of the statement that opens its block: found once, not once for each line asked about. */
const parents = memo((lines: PythonLine[]) => {
  const out = new Int32Array(lines.length);
  const open: number[] = [];
  lines.forEach((line, i) => {
    while (open.length && lines[open[open.length - 1]].indent >= line.indent) open.pop();
    out[i] = open.at(-1) ?? -1;
    open.push(i);
  });
  return out;
});

/** The index of the statement that opens the block `lines[at]` is in, or -1 at module level. */
export function enclosingLine(lines: PythonLine[], at: number): number {
  return parents(lines)[at];
}

/** The index after the last line of the block `lines[at]` opens. */
export function blockEnd(lines: PythonLine[], at: number): number {
  let end = at + 1;
  while (end < lines.length && lines[end].indent > lines[at].indent) end++;
  return end;
}

/** The decorator lines directly above `lines[at]`. */
export function decoratorsAbove(lines: PythonLine[], at: number): PythonLine[] {
  let first = at;
  while (first > 0 && lines[first - 1].indent === lines[at].indent && lines[first - 1].text.startsWith("@")) first--;
  return lines.slice(first, at);
}
