/**
 * Follow a flag's value through a language flagrm reads lexically: what an
 * evaluation is assigned to, the functions that only return it, and what
 * their calls are assigned to. A {@link FlowLanguage} says how its language
 * writes statements, assignments and such functions. Comments and strings
 * never match, and test files aren't followed.
 */

import path from "node:path";
import type { FlagFlow, FlagRef, ProjectContext } from "../../core/adapter.js";
import { memo } from "../../core/memo.js";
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
import { bracketPairs } from "../../core/text-utils.js";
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
  /** An argument's value without what names it, such as a keyword argument's `key=`. */
  argument?(argument: string): string;
}

interface Source extends FlowFile {
  /** 1 where the character is code. */
  code: Uint8Array;
  /** {@link bracketPairs} of the code. */
  pairs: Int32Array;
  /** Where each receiver chain starts, by the offsets passed on the way. */
  receivers: Map<number, number>;
}

/** A call that evaluates a flag: of a configured method, or of a wrapper found earlier. */
interface Evaluator {
  /** The calls in a file, each match ending at its `(`. */
  calls(file: Source): Iterable<RegExpExecArray>;
  /**
   * The flag the call evaluates, from its arguments and receiver; fixed for a
   * wrapper. `receiver` reads it as written, without spaces, when it is at most
   * `max` characters long.
   */
  flagOf(args: string[], receiver: (max: number) => string | undefined): string | undefined;
}

type FlagMatcher = (text: string) => string | undefined;

export function lexicalFlow(ctx: ProjectContext, flags: FlagRef[], language: FlowLanguage): FlagFlow {
  const files = readSources(ctx, language);
  const methods = ctx.project.methods;
  const names: FlagFlowName[] = [];
  const added = new Set<string>();
  const add = (name: Omit<FlagFlowName, "project">) => {
    // A wrapper named like an evaluation method would match every evaluation.
    if (methods.includes(name.name)) return;
    const key = JSON.stringify([name.flag, name.name, name.kind, name.file]);
    if (added.has(key)) return;
    added.add(key);
    names.push({ ...name, project: ctx.name });
  };
  let declared: Map<string, number> | undefined;

  const flagOf = flagMatcher(flags);
  // A receiver only counts as written: a longer or qualified name may be something else, and a
  // wrong name would be recorded in the baseline.
  const longestAlias = Math.max(0, ...flags.flatMap((f) => f.aliases.map((a) => a.length)));
  const aliasOf = (receiver: string | undefined) =>
    receiver === undefined ? undefined : flags.find((f) => f.aliases.includes(receiver))?.flag;
  const evaluation = new RegExp(`(?<![\\w$])(?:${methods.map(methodNamePattern).join("|")})\\s*\\(`, "g");
  let evaluators: Evaluator[] = methods.length
    ? [
        {
          calls: (f) => f.text.matchAll(evaluation),
          // `Features.NEW_CHECKOUT.isActive()` has no argument: the receiver is the flag.
          flagOf: (args, receiver) => (args.length ? args.map(flagOf).find(Boolean) : aliasOf(receiver(longestAlias))),
        },
      ]
    : [];
  // Pass 1: the eval calls. Pass 2: calls of the wrappers pass 1 found.
  const callsByName = memo(byName);
  for (let pass = 0; pass < 2 && evaluators.length; pass++) {
    for (const f of files) for (const evaluator of evaluators) follow(f, evaluator, language, add);
    evaluators = [];
    for (const name of names) {
      if (name.kind !== "method" && name.kind !== "property") continue;
      // Declared twice, a call may reach the other one.
      declared ??= declarations(files);
      if ((declared.get(name.name) ?? 0) > 1) name.ambiguous = true;
      else if (pass === 0 && name.kind === "method") {
        evaluators.push({
          calls: (f) => callsByName(f).get(name.name) ?? [],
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
    const pairs = bracketPairs(text, code);
    out.push({ file, text, mask, code, pairs, receivers: new Map(), source: new SourceText(file, text), isTest });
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

/** A name before `(`: a call of it, or its declaration. */
const CALLED = /(?<![\w$])([\p{ID_Continue}$]+)\s*\(/gu;

/** A generic declaration's name (Python's `def on[T](`), which no `(` follows. */
const GENERIC_DEF = /(?<![\w$.])def\s+([\p{ID_Continue}]+)\s*\[/gu;

/** A file's {@link CALLED} matches by name, so that following many wrappers doesn't read it once for each. */
function byName(f: Source): Map<string, RegExpExecArray[]> {
  const out = new Map<string, RegExpExecArray[]>();
  for (const m of f.text.matchAll(CALLED)) {
    const calls = out.get(m[1]);
    if (calls) calls.push(m);
    else out.set(m[1], [m]);
  }
  return out;
}

function follow(
  f: Source,
  evaluator: Evaluator,
  language: FlowLanguage,
  add: (name: Omit<FlagFlowName, "project">) => void,
): void {
  for (const m of evaluator.calls(f)) {
    if (!f.code[m.index]) continue;
    const open = m.index + m[0].length - 1;
    const close = f.pairs[open];
    if (close === -1) continue;
    const callStart = receiverStart(f, m.index);
    const receiver = (max: number) => receiverText(f, callStart, m.index, max);
    const args = argumentsOf(f, open, close);
    const flag = evaluator.flagOf(language.argument ? args.map(language.argument) : args, receiver);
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

/** The receiver before the call at `to`, without spaces, comments and the last `.`; undefined when longer than `max`. */
function receiverText(f: Source, from: number, to: number, max: number): string | undefined {
  let out = "";
  // Two more characters for the `?.` that is cut off.
  for (let i = from; i < to && out.length <= max + 2; i++) {
    if (f.mask[i] !== LEX_COMMENT && !/\s/.test(f.text[i])) out += f.text[i];
  }
  const receiver = out.replace(/\??\.$/, "");
  return receiver.length > max ? undefined : receiver;
}

/**
 * The arguments between the parentheses, split at their top-level commas,
 * without comments. One that holds a bracket can't name a flag, so it isn't
 * copied: nested calls would copy each other over and over.
 */
function argumentsOf(f: Source, open: number, close: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = open + 1;
  let compound = false;
  for (let i = start; i <= close; i++) {
    const c = f.code[i] ? f.text[i] : "";
    if (i === close || (c === "," && depth === 0)) {
      const argument = compound ? "()" : withoutComments(f, start, i).trim();
      if (argument) out.push(argument);
      start = i + 1;
      compound = false;
    } else if (c && "([{".includes(c)) {
      compound = true;
      if (f.pairs[i] > i && f.pairs[i] < close) i = f.pairs[i];
      else depth++;
    } else if (c && ")]}".includes(c)) depth--;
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
  const passed: number[] = [];
  const found = (at: number) => {
    for (const offset of passed) f.receivers.set(offset, at);
    return at;
  };
  for (;;) {
    const known = f.receivers.get(start);
    if (known !== undefined) return found(known);
    passed.push(start);
    let i = skipBack(f, start);
    if (f.text[i - 1] !== ".") return found(start);
    i--;
    if (f.text[i - 1] === "?") i--;
    i = skipBack(f, i);
    while (f.text[i - 1] === ")" || f.text[i - 1] === "]") {
      // A bracket in a comment or string has no pair; one without a match ends the walk.
      i = Math.max(f.pairs[i - 1], 0);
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

const SPACE = /\s*/y;
const RETURN_TYPE = /->|throws\b|[\w*[(]/y;

/** For each offset, the next one holding `;`, `=`, `{`, `}` or `:`; the text's length when none does. */
const stops = memo((f: Source) => {
  const out = new Int32Array(f.text.length + 1);
  out[f.text.length] = f.text.length;
  for (let i = f.text.length - 1; i >= 0; i--) out[i] = ";={}:".includes(f.text[i]) ? i : out[i + 1];
  return out;
});

/** Whether a body follows the parameter list that closes before `at`, or a return type and then one. */
function hasBody(f: Source, at: number): boolean {
  SPACE.lastIndex = at;
  SPACE.exec(f.text);
  const next = SPACE.lastIndex;
  if (f.text[next] === "{" || f.text[next] === ":") return true;
  RETURN_TYPE.lastIndex = next;
  if (!RETURN_TYPE.test(f.text)) return false;
  const stop = f.text[stops(f)[RETURN_TYPE.lastIndex]];
  return stop === "{" || stop === ":";
}

/**
 * How often each name is declared with a body: `name(…)` after `func`, `def`,
 * a return type or a receiver, followed by the body or a return type and it.
 * Counted for all names at once: a search per name reads every file again.
 */
function declarations(files: Source[]): Map<string, number> {
  const count = new Map<string, number>();
  for (const f of files) {
    for (const m of f.text.matchAll(CALLED)) {
      if (!f.code[m.index] || f.text[m.index - 1] === ".") continue;
      const end = skipBack(f, m.index);
      const before = f.text.slice(Math.max(0, end - 32), end);
      const word = /[\w$]+$/.exec(before)?.[0];
      if (word ? NOT_A_DECLARATION.has(word) : !/[)\]>*]$/.test(before)) continue;
      const close = f.pairs[m.index + m[0].length - 1];
      if (close !== -1 && hasBody(f, close + 1)) count.set(m[1], (count.get(m[1]) ?? 0) + 1);
    }
    for (const m of f.text.matchAll(GENERIC_DEF)) {
      if (f.code[m.index]) count.set(m[1], (count.get(m[1]) ?? 0) + 1);
    }
  }
  return count;
}
