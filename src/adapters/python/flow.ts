/**
 * How Python writes what the lexical value flow follows: statements by their
 * lines, assignments by their scope, and functions whose body only returns the
 * evaluation.
 */

import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import {
  blockEnd,
  decoratorsAbove,
  enclosingLine,
  lineContaining,
  type PythonLine,
  pythonLines,
} from "../../core/python-lines.js";
import { LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { type FlowFile, type FlowLanguage, type FlowTarget, lexicalFlow } from "../shared/lexical-flow.js";

const cache = new WeakMap<FlowFile, PythonLine[]>();

function linesOf(file: FlowFile): PythonLine[] {
  let lines = cache.get(file);
  if (!lines) {
    lines = pythonLines(file.text, file.mask);
    cache.set(file, lines);
  }
  return lines;
}

/** What a `name =` at statement `at` assigns: a local in a function, a field in a class body, else a property. */
function kindAt(lines: PythonLine[], at: number): FlowTarget["kind"] {
  for (let i = enclosingLine(lines, at); i >= 0; i = enclosingLine(lines, i)) {
    if (/^(?:async\s+)?def\b/.test(lines[i].text)) return "local";
    if (/^class\b/.test(lines[i].text)) return "field";
  }
  return "property";
}

/** `name =` or `name: Type =`, the whole statement left of the value. */
const ASSIGNMENT = /^(self\.)?([A-Za-z_]\w*)\s*(?::\s*[\w.[\]|,"' ]+)?=$/;
const ASSIGNMENT_EXPRESSION = /^(?:if|elif|while)\s+([A-Za-z_]\w*)\s*:=$/;

const DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\([\s\S]*\)\s*(?:->[\s\S]*)?:$/;
const ONE_LINE_DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\([\s\S]*\)\s*(?:->[^:]*)?:\s*return$/;
const DOCSTRING = /^[rRuU]?(?:"""[\s\S]*"""|'''[\s\S]*'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')$/;
const PROPERTY = /^@\s*(?:functools\.)?(?:cached_)?property\b/;

/** Whether the value at `index` is followed by a comma in its statement: `x = a, b` assigns a tuple. */
function startsTuple(file: FlowFile, index: number, to: number): boolean {
  let depth = 0;
  for (let i = index; i < to; i++) {
    if (file.mask[i] !== LEX_CODE) continue;
    const c = file.text[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && (c === ";" || c === ":")) return false;
    else if (depth === 0 && c === ",") return true;
  }
  return false;
}

/** The text of [from, to) with comments blanked. */
function code(file: FlowFile, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) out += file.mask[i] === LEX_COMMENT && file.text[i] !== "\n" ? " " : file.text[i];
  return out;
}

export const pythonLanguage: FlowLanguage = {
  matches: (file) => file.endsWith(".py"),
  // A logical line: it takes in the line that opened an enclosing bracket.
  statementStart: (file, index) => {
    const lines = linesOf(file);
    return lines[lineContaining(lines, index)]?.from ?? 0;
  },
  // `flag_key=Flags.NEW_CHECKOUT` passes the flag as much as `Flags.NEW_CHECKOUT` does.
  argument: (argument) => argument.replace(/^[A-Za-z_]\w*\s*=(?!=)\s*/, ""),
  target: (before, file, index) => {
    const statement = before.replace(/\\\n/g, " ").trim();
    const expression = ASSIGNMENT_EXPRESSION.exec(statement);
    if (expression) return { name: expression[1], kind: "local" };
    const assignment = ASSIGNMENT.exec(statement);
    if (!assignment) return undefined;
    const [, self, name] = assignment;
    const lines = linesOf(file);
    const at = lineContaining(lines, index);
    if (startsTuple(file, index, lines[at].to)) return undefined;
    return { name, kind: self ? "field" : kindAt(lines, at) };
  },
  wrapper: (file, start, end) => {
    const lines = linesOf(file);
    const at = lineContaining(lines, start);
    if (at < 0 || !/^\s*;?\s*$/.test(code(file, end, lines[at].to))) return undefined;
    const before = code(file, lines[at].from, start).trim();
    let header = at;
    let name = ONE_LINE_DEF.exec(before)?.[1];
    if (!name) {
      header = enclosingLine(lines, at);
      if (before !== "return" || header < 0) return undefined;
      // Only a docstring may come before the `return`.
      const body = lines.slice(header + 1, at);
      if (body.length > 1 || body.some((l) => !DOCSTRING.test(l.text))) return undefined;
      name = DEF.exec(lines[header].text)?.[1];
    }
    if (!name || blockEnd(lines, header) > at + 1) return undefined;
    const property = decoratorsAbove(lines, header).some((d) => PROPERTY.test(d.text));
    const { line } = file.source.position(lines[header].from);
    return { name, line, ...(property ? { kind: "property" as const } : {}) };
  },
};

export function pythonFlow(ctx: ProjectContext, flags: FlagRef[]): FlagFlow {
  // An `Enum` member is often read as `Flags.NEW_CHECKOUT.value`.
  const read = flags.map(({ flag, aliases }) => ({
    flag,
    aliases: [...aliases, ...aliases.map((alias) => `${alias}.value`)],
  }));
  return lexicalFlow(ctx, read, pythonLanguage);
}
