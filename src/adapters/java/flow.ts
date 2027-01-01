/** How Java writes the statements a flag's value goes through, and the `@Value` fields that hold one. */

import path from "node:path";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { memo } from "../../core/memo.js";
import { isTestPath, LEX_CODE, LEX_COMMENT } from "../../core/scan.js";
import { SourceText } from "../../core/source-text.js";
import { type FlowFile, type FlowLanguage, lexicalFlow } from "../shared/lexical-flow.js";
import { javaSource } from "./source.js";
import { valuePlaceholders } from "./spring.js";

const ASSIGNMENT =
  /^\s*(?:@\s*[\w$.]+(?:\s*\([^()]*\))?\s*)*(?:(?:private|protected|public|static|final|transient|volatile)\s+)*(?:(?:(?:java\.lang\.)?Boolean|boolean|var)\s+([\w$]+)|this\s*\.\s*([\w$]+))\s*=\s*$/;

/** A type declaration in a header that opens a class body. */
const TYPE_DECLARATION = /(?<![\w$.])(?:class|interface|enum|record)\s+[\w$]+/;

/** Words before `(…) {` that don't name a method. */
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "catch", "synchronized"]);

/**
 * A declaration left of `=` is far shorter. What is longer isn't one, and copying
 * it for each evaluation would take forever in a file without delimiters.
 */
const MAX_BEFORE = 500;

/** The text of [from, to) with comments and literals blanked. */
function code(file: FlowFile, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) out += file.mask[i] === LEX_CODE || file.text[i] === "\n" ? file.text[i] : " ";
  return out;
}

/** Read in one pass, so that no evaluation searches the file again. */
const layout = memo((file: FlowFile) => {
  const size = file.text.length + 1;
  /** For each offset, the one after the last `;`, `{` or `}` before it. */
  const starts = new Int32Array(size);
  /** For each offset, the `{` of the block that holds it; -1 outside all. */
  const blocks = new Int32Array(size);
  const open: number[] = [];
  let start = 0;
  for (let i = 0; i < size; i++) {
    starts[i] = start;
    blocks[i] = open.at(-1) ?? -1;
    if (file.mask[i] !== LEX_CODE) continue;
    const c = file.text[i];
    if (c === "{") open.push(i);
    else if (c === "}") open.pop();
    if (c === ";" || c === "{" || c === "}") start = i + 1;
  }
  return { starts, blocks, firstCode: new Map<number, number>(), classBodies: new Map<number, boolean>() };
});

const isBlank = (file: FlowFile, i: number) => file.mask[i] !== LEX_CODE || /\s/.test(file.text[i]);

/** Where the statement holding `index` begins, past comments; `index` itself when that is too far back to matter. */
function statementStart(file: FlowFile, index: number): number {
  const { starts, firstCode } = layout(file);
  const start = starts[index];
  let first = firstCode.get(start);
  if (first === undefined) {
    first = start;
    while (first < file.text.length && isBlank(file, first)) first++;
    firstCode.set(start, first);
  }
  return index - first > MAX_BEFORE ? index : Math.min(first, index);
}

/** The offset after the last code before `index`. */
function codeEnd(file: FlowFile, index: number): number {
  let i = index;
  while (i > 0 && isBlank(file, i - 1)) i--;
  return i;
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

/** The offset of the `(` matching the `)` that ends `text`, or -1. */
function openingParen(text: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (text[i] === ")") depth++;
    else if (text[i] === "(" && --depth === 0) return i;
  }
  return -1;
}

/** Whether the `{` at `brace` opens a type's body, or an anonymous class's. */
function opensClass(file: FlowFile, brace: number): boolean {
  const header = code(file, layout(file).starts[brace], brace).trimEnd();
  if (TYPE_DECLARATION.test(header)) return true;
  if (!header.endsWith(")")) return false;
  const paren = openingParen(header, header.length - 1);
  return paren !== -1 && /(?<![\w$.<>])new\s+[\w$.<>]+\s*$/.test(header.slice(0, paren));
}

/** Whether the braces around `index` are a class's: what is declared there is a field. */
function inClassBody(file: FlowFile, index: number): boolean {
  const { blocks, classBodies } = layout(file);
  const brace = blocks[index];
  if (brace === -1) return false;
  let is = classBodies.get(brace);
  if (is === undefined) {
    is = opensClass(file, brace);
    classBodies.set(brace, is);
  }
  return is;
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
    const word = codeEnd(file, start);
    if (file.text.slice(word - 6, word) !== "return" || /[\w$]/.test(file.text[word - 7] ?? "")) return undefined;
    const brace = codeEnd(file, word - 6) - 1;
    if (file.text[brace] !== "{" || !closesBody(file, end)) return undefined;
    const head = layout(file).starts[brace];
    const signature = code(file, head, brace);
    const close = signature.lastIndexOf(")");
    if (close === -1 || !/^\s*(?:throws\s[\w$.\s,]*)?$/.test(signature.slice(close + 1))) return undefined;
    const open = openingParen(signature, close);
    const name = /(?<![\w$])([\w$]+)\s*$/.exec(signature.slice(0, Math.max(open, 0)));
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
