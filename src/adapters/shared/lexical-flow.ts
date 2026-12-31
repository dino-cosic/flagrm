/**
 * Follow a flag's value through a language flagrm reads lexically: what an
 * evaluation is assigned to, the functions that only return it, and what
 * their calls are assigned to. A {@link FlowLanguage} says how its language
 * writes statements, assignments and such functions. Comments and strings
 * never match, and test files aren't followed.
 */

import path from "node:path";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import {
  commentSyntax,
  computeLexicalMask,
  escapeRegExp,
  isTestPath,
  LEX_CODE,
  LEX_COMMENT,
  methodNamePattern,
} from "../../core/scan.js";
import { SourceText } from "../../core/source-text.js";
import { matchBracket } from "../../core/text-utils.js";
import type { FlagFlowName } from "../../core/types.js";

export interface FlowFile {
  file: string;
  text: string;
  /** LEX_* classes. */
  mask: Uint8Array;
  source: SourceText;
  isTest: boolean;
}

export interface FlowTarget {
  name: string;
  kind: "local" | "field" | "property";
}

export interface FlowLanguage {
  matches(file: string): boolean;
  /** Offset where the statement containing `index` starts. */
  statementStart(file: FlowFile, index: number): number;
  /** What the text left of an evaluation assigns to; negation and await are already stripped. */
  target(before: string, file: FlowFile, index: number): FlowTarget | undefined;
  /**
   * The function whose whole body returns the expression at [start, end),
   * which takes in any negation, `await` and parentheses around the
   * evaluation. `kind` for one that is read without a call.
   */
  wrapper(file: FlowFile, start: number, end: number): { name: string; line: number; kind?: "property" } | undefined;
}

interface Source extends FlowFile {
  /** 1 where the character is code, for {@link matchBracket}. */
  code: Uint8Array;
}

/** A call that evaluates a flag: of a configured method, or of a wrapper found earlier. */
interface Evaluator {
  pattern: RegExp;
  /** The flag the call evaluates, from its arguments and receiver; fixed for a wrapper. */
  flagOf(args: string[], receiver: string): string | undefined;
}

type FlagMatcher = (text: string) => string | undefined;

export function lexicalFlow(ctx: ProjectContext, flags: FlagRef[], language: FlowLanguage): FlagFlow {
  const files = readSources(ctx, language);
  const methods = ctx.project.methods;
  const names: FlagFlowName[] = [];
  const add = (name: Omit<FlagFlowName, "project">) => {
    // A wrapper named like an evaluation method would match every evaluation.
    if (methods.includes(name.name)) return;
    const same = (n: FlagFlowName) =>
      n.flag === name.flag && n.name === name.name && n.kind === name.kind && n.file === name.file;
    if (!names.some(same)) names.push({ ...name, project: ctx.name });
  };

  const flagOf = flagMatcher(flags);
  // A receiver only counts as written: a longer or qualified name may be something else, and a
  // wrong name would be recorded in the baseline.
  const aliasOf = (receiver: string) => {
    const name = receiver.replace(/\s+/g, "");
    return flags.find((f) => f.aliases.includes(name))?.flag;
  };
  let evaluators: Evaluator[] = methods.length
    ? [
        {
          pattern: new RegExp(`(?<![\\w$])(?:${methods.map(methodNamePattern).join("|")})\\s*\\(`, "g"),
          // `Features.NEW_CHECKOUT.isActive()` has no argument: the receiver is the flag.
          flagOf: (args, receiver) => (args.length ? args.map(flagOf).find(Boolean) : aliasOf(receiver)),
        },
      ]
    : [];
  // Pass 1: the eval calls. Pass 2: calls of the wrappers pass 1 found.
  for (let pass = 0; pass < 2 && evaluators.length; pass++) {
    for (const f of files) for (const evaluator of evaluators) follow(f, evaluator, language, add);
    evaluators = [];
    for (const name of names) {
      if (name.kind !== "method" && name.kind !== "property") continue;
      // Declared twice, a call may reach the other one.
      if (declarations(files, name.name) > 1) name.ambiguous = true;
      else if (pass === 0 && name.kind === "method") {
        evaluators.push({
          pattern: new RegExp(`(?<![\\w$])${escapeRegExp(name.name)}\\s*\\(`, "g"),
          flagOf: () => name.flag,
        });
      }
    }
  }
  return { names, tests: [] };
}

function readSources(ctx: ProjectContext, language: FlowLanguage): Source[] {
  const out: Source[] = [];
  for (const file of ctx.files) {
    if (!language.matches(file)) continue;
    const text = ctx.text(file);
    const isTest = isTestPath(path.relative(ctx.root, file));
    if (text === undefined || isTest) continue;
    const mask = computeLexicalMask(text, commentSyntax(file) ?? "slash");
    const code = mask.map((c) => (c === LEX_CODE ? 1 : 0));
    out.push({ file, text, mask, code, source: new SourceText(file, text), isTest });
  }
  return out;
}

/** A text that is a flag's literal, or one of its aliases, possibly qualified by a package or module. */
function flagMatcher(flags: FlagRef[]): FlagMatcher {
  const patterns = flags.map((f) => {
    const parts = [`(["'\`])${escapeRegExp(f.flag)}\\1`];
    for (const alias of f.aliases) {
      parts.push(`(?:[\\w$]+\\s*\\.\\s*)*${alias.split(".").map(escapeRegExp).join("\\s*\\.\\s*")}`);
    }
    return { flag: f.flag, pattern: new RegExp(`^(?:${parts.join("|")})$`) };
  });
  return (text) => patterns.find((p) => p.pattern.test(text))?.flag;
}

function follow(
  f: Source,
  evaluator: Evaluator,
  language: FlowLanguage,
  add: (name: Omit<FlagFlowName, "project">) => void,
): void {
  for (const m of f.text.matchAll(evaluator.pattern)) {
    if (!f.code[m.index]) continue;
    const open = m.index + m[0].length - 1;
    const close = matchBracket(f.text, f.code, open, "(", ")");
    if (close === -1) continue;
    const callStart = receiverStart(f, m.index);
    const receiver = withoutComments(f, callStart, m.index).replace(/\s*\??\.\s*$/, "");
    const flag = evaluator.flagOf(argumentsOf(f, open, close), receiver);
    if (!flag) continue;
    const value = wholeValue(f, callStart, close + 1);
    if (!value) continue;
    const wrapper = language.wrapper(f, value.start, value.end);
    if (wrapper) {
      add({ flag, name: wrapper.name, kind: wrapper.kind ?? "method", file: f.file, line: wrapper.line });
      continue;
    }
    const before = withoutComments(f, language.statementStart(f, value.start), value.start);
    const target = language.target(before, f, value.start);
    if (target) add({ flag, ...target, file: f.file, line: f.source.position(m.index).line });
  }
}

/** The text of [from, to) with comments blanked. */
function withoutComments(f: Source, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to; i++) out += f.mask[i] === LEX_COMMENT && f.text[i] !== "\n" ? " " : f.text[i];
  return out;
}

/** The arguments between the parentheses, split at their top-level commas, without comments. */
function argumentsOf(f: Source, open: number, close: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = start; i <= close; i++) {
    const c = f.code[i] ? f.text[i] : "";
    if (i === close || (c === "," && depth === 0)) {
      const argument = withoutComments(f, start, i).trim();
      if (argument) out.push(argument);
      start = i + 1;
    } else if (c && "([{".includes(c)) depth++;
    else if (c && ")]}".includes(c)) depth--;
  }
  return out;
}

/** The offset after the last character before `index` that is neither whitespace nor a comment. */
function skipBack(f: Source, index: number): number {
  let i = index;
  while (i > 0 && (/\s/.test(f.text[i - 1]) || f.mask[i - 1] === LEX_COMMENT)) i--;
  return i;
}

/** The first offset at or after `index` that is neither whitespace nor a comment, and whether a line ended before it. */
function skipForward(f: Source, index: number): { at: number; newline: boolean } {
  let at = index;
  let newline = false;
  while (at < f.text.length && (/\s/.test(f.text[at]) || f.mask[at] === LEX_COMMENT)) {
    newline ||= f.text[at] === "\n";
    at++;
  }
  return { at, newline };
}

/** Where the receiver chain of a call at `index` starts (`this.client().isOn(` → `this`). */
function receiverStart(f: Source, index: number): number {
  let start = index;
  for (;;) {
    let i = skipBack(f, start);
    if (f.text[i - 1] !== ".") return start;
    i--;
    if (f.text[i - 1] === "?") i--;
    i = skipBack(f, i);
    while (f.text[i - 1] === ")" || f.text[i - 1] === "]") {
      const close = f.text[i - 1];
      const open = close === ")" ? "(" : "[";
      let depth = 0;
      while (i > 0) {
        i--;
        if (!f.code[i]) continue;
        if (f.text[i] === close) depth++;
        else if (f.text[i] === open && --depth === 0) break;
      }
    }
    while (i > 0 && /[\w$]/.test(f.text[i - 1])) i--;
    start = i;
  }
}

/** Words after which a `(` groups a value rather than calling a function. */
const BEFORE_GROUP = /^(?:not|await|return)$/;

/**
 * The evaluation at [start, end) with the negation, `await` and parentheses
 * around it, or undefined when it is only part of a value (`a && …`).
 */
function wholeValue(f: Source, start: number, end: number): { start: number; end: number } | undefined {
  const wordBefore = (index: number) => /[\w$]*$/.exec(f.text.slice(Math.max(0, index - 16), index))?.[0] ?? "";
  let from = start;
  let groups = 0;
  for (;;) {
    const i = skipBack(f, from);
    const c = f.text[i - 1];
    const word = wordBefore(i);
    if (c === "!") from = i - 1;
    else if (word === "not" || word === "await") from = i - word.length;
    else if (c === "(") {
      const j = skipBack(f, i - 1);
      const callee = wordBefore(j);
      if (f.text[j - 1] === ")" || f.text[j - 1] === "]" || (callee && !BEFORE_GROUP.test(callee))) break;
      from = i - 1;
      groups++;
    } else break;
  }
  let to = end;
  for (; groups > 0; groups--) {
    const { at } = skipForward(f, to);
    if (f.text[at] !== ")") return undefined;
    to = at + 1;
  }
  const { at, newline } = skipForward(f, to);
  const rest = f.text.slice(at, at + 2);
  // On the next line a statement may start with anything but an operator that continues this one.
  const ends = newline ? !/^(?:&&|\|\||==|!=|\.|\?)/.test(rest) : rest === "" || /^[;,{}:]/.test(rest);
  return ends ? { start: from, end: to } : undefined;
}

/** Words before `name(` that make it a use of `name`, not its declaration. */
const NOT_A_DECLARATION = new Set(
  "return await not and or in is if elif while for else case switch range go defer yield throw new assert with class".split(
    " ",
  ),
);

/**
 * How often `name` is declared with a body: `name(…)` after `func`, `def`, a
 * return type or a receiver, followed by the body or a return type and it.
 */
function declarations(files: Source[], name: string): number {
  let count = 0;
  for (const f of files) {
    for (const m of f.text.matchAll(new RegExp(`(?<![\\w$.])${escapeRegExp(name)}\\s*\\(`, "g"))) {
      if (!f.code[m.index]) continue;
      const before = f.text.slice(Math.max(0, skipBack(f, m.index) - 32), skipBack(f, m.index));
      const word = /[\w$]+$/.exec(before)?.[0];
      if (word ? NOT_A_DECLARATION.has(word) : !/[)\]>*]$/.test(before)) continue;
      const open = m.index + m[0].length - 1;
      const close = matchBracket(f.text, f.code, open, "(", ")");
      if (close !== -1 && /^\s*(?:[{:]|(?:->|throws\b|[\w*[(])[^;={}]*[{:])/.test(f.text.slice(close + 1))) count++;
    }
  }
  return count;
}
