/** How Java writes the statements a flag's value goes through, and the `@Value` fields that hold one. */

import path from "node:path";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { isTestPath, LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { SourceText } from "../../core/source-text.js";
import { type FlowFile, type FlowLanguage, lexicalFlow } from "../shared/lexical-flow.js";
import { javaSource } from "./source.js";
import { valuePlaceholders } from "./spring.js";

const ASSIGNMENT =
  /^\s*(?:@\s*[\w$.]+(?:\s*\([^()]*\))?\s*)*(?:(?:private|protected|public|static|final|transient|volatile)\s+)*(?:(?:(?:java\.lang\.)?Boolean|boolean|var)\s+([\w$]+)|this\s*\.\s*([\w$]+))\s*=\s*$/;

/** A header that opens a class body: a type declaration, or an anonymous class. */
const TYPE_HEADER = /(?<![\w$.])(?:class|interface|enum|record)\s+[\w$]+|\bnew\s+[\w$.<>]+\s*\([\s\S]*\)\s*$/;

/** Words before `(…) {` that don't name a method. */
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "catch", "synchronized"]);

const isCode = (file: FlowFile, i: number, chars: string) => file.mask[i] === LEX_CODE && chars.includes(file.text[i]);

/** The text of [from, to) with comments and literals blanked. */
function code(file: FlowFile, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) out += file.mask[i] === LEX_CODE || file.text[i] === "\n" ? file.text[i] : " ";
  return out;
}

/** Whether `;` and the closing brace follow `from`, past whitespace and comments. */
function closesBody(file: FlowFile, from: number): boolean {
  let expected = ";}";
  for (let i = from; i < file.text.length && expected; i++) {
    if (file.mask[i] === LEX_COMMENT || /\s/.test(file.text[i])) continue;
    if (file.text[i] !== expected[0]) return false;
    expected = expected.slice(1);
  }
  return !expected;
}

/** The offset after the last `;`, `{` or `}` before `index`. */
function statementStart(file: FlowFile, index: number): number {
  let i = index;
  while (i > 0 && !isCode(file, i - 1, ";{}")) i--;
  return i;
}

/** Whether the braces around `index` are a class's: what is declared there is a field. */
function inClassBody(file: FlowFile, index: number): boolean {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (isCode(file, i, "}")) depth++;
    else if (isCode(file, i, "{") && depth-- === 0) return TYPE_HEADER.test(code(file, statementStart(file, i), i));
  }
  return false;
}

export const javaLanguage: FlowLanguage = {
  matches: (file) => file.endsWith(".java"),
  statementStart,
  target(before, file, index) {
    const [, declared, field] = ASSIGNMENT.exec(before) ?? [];
    if (field) return { name: field, kind: "field" };
    if (!declared) return undefined;
    return { name: declared, kind: inClassBody(file, index) ? "field" : "local" };
  },
  // `name(…) [throws …] { return <value>; }`
  wrapper(file, start, end) {
    const from = statementStart(file, start);
    const brace = from - 1;
    if (file.text[brace] !== "{" || code(file, from, start).trim() !== "return") return undefined;
    if (!closesBody(file, end)) return undefined;
    const head = statementStart(file, brace);
    const signature = code(file, head, brace);
    const parameters = /\)\s*(?:throws\s+[\w$.\s,]+)?$/.exec(signature);
    if (!parameters) return undefined;
    let depth = 0;
    let open = parameters.index;
    for (; open >= 0; open--) {
      if (signature[open] === ")") depth++;
      else if (signature[open] === "(" && --depth === 0) break;
    }
    const name = /([\w$]+)\s*$/.exec(signature.slice(0, Math.max(open, 0)));
    if (!name || NOT_A_METHOD.has(name[1]) || /\bnew\s+$/.test(signature.slice(0, name.index))) return undefined;
    return { name: name[1], line: file.source.position(head + name.index).line };
  },
};

export function javaFlow(ctx: ProjectContext, flags: FlagRef[]): FlagFlow {
  const flow = lexicalFlow(ctx, flags, javaLanguage);
  for (const file of ctx.files) {
    if (!javaLanguage.matches(file) || isTestPath(path.relative(ctx.root, file))) continue;
    const text = ctx.text(file);
    if (!text?.includes("@")) continue;
    const lines = new SourceText(file, text);
    for (const value of valuePlaceholders(javaSource(text))) {
      if (!value.name || !flags.some((f) => f.flag === value.key)) continue;
      const line = lines.position(value.index).line;
      flow.names.push({ flag: value.key, project: ctx.name, name: value.name, kind: "field", file, line });
    }
  }
  return flow;
}
