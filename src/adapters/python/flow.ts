/**
 * How Python writes what the lexical value flow follows: statements by their
 * lines, assignments by their scope, and functions whose body only returns the
 * evaluation.
 */

import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { memo } from "../../core/memo.js";
import {
  decoratorsAbove,
  enclosingLine,
  lineContaining,
  type PythonLine,
  pythonLines,
} from "../../core/python-lines.js";
import { LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { type FlowFile, type FlowLanguage, type FlowTarget, lexicalFlow } from "../shared/lexical-flow.js";

const linesOf = memo((file: FlowFile) => pythonLines(file.text, file.mask));

/**
 * The most that is read before an evaluation in its statement. What assigns or
 * returns it is shorter, and a long statement holds many evaluations.
 */
const HEAD = 500;

/** What a `name =` at statement `at` assigns: a local in a function, a field in a class body, else a property. */
function kindAt(lines: PythonLine[], at: number): FlowTarget["kind"] {
  for (let i = enclosingLine(lines, at); i >= 0; i = enclosingLine(lines, i)) {
    if (/^(?:async\s+)?def\b/.test(lines[i].text)) return "local";
    if (/^class\b/.test(lines[i].text)) return "field";
  }
  return "property";
}

/** `name =` or `name: Type =`, the whole statement left of the value. */
const ASSIGNMENT = /^(self\.)?([A-Za-z_]\w*)\s*(?::[\w.[\]|,"' \t\n]+)?=$/;
const ASSIGNMENT_EXPRESSION = /^(?:if|elif|while)\s+([A-Za-z_]\w*)\s*:=$/;

/** A header's name, before its type or other parameters; Python's syntax leaves only those and a return type up to the `:`. */
const DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*[([]/;
/** Between a one-line def's parameters and its `return`. */
const ONE_LINE_RETURN = /\)\s*(?:->[^:]*)?:\s*return$/;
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

/** Whether nothing but space, comments and one `;` stands between `from` and the statement's end. */
function endsStatement(file: FlowFile, from: number, to: number): boolean {
  let semicolon = false;
  for (let i = from; i < to; i++) {
    if (file.mask[i] === LEX_COMMENT || /\s/.test(file.text[i])) continue;
    if (semicolon || file.text[i] !== ";") return false;
    semicolon = true;
  }
  return true;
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
    const from = lines[lineContaining(lines, index)]?.from ?? 0;
    // Too far to be what assigns it: nothing is read, so no target is found.
    return index - from > HEAD ? index : from;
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
    if (at < 0 || start - lines[at].from > HEAD || !endsStatement(file, end, lines[at].to)) return undefined;
    const before = code(file, lines[at].from, start).trim();
    let header = at;
    let name = ONE_LINE_RETURN.test(before) ? DEF.exec(before)?.[1] : undefined;
    if (!name) {
      header = enclosingLine(lines, at);
      if (before !== "return" || header < 0) return undefined;
      // Only a docstring may come before the `return`.
      if (at - header > 2 || (at - header === 2 && !DOCSTRING.test(lines[header + 1].text))) return undefined;
      name = lines[header].text.endsWith(":") ? DEF.exec(lines[header].text)?.[1] : undefined;
    }
    // Nothing of the function may follow the `return`.
    if (!name || lines[at + 1]?.indent > lines[header].indent) return undefined;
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
