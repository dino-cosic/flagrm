/**
 * Why each baseline test no longer runs. Deleting the OFF path's tests and
 * dropping the flag from test names is part of a removal, and a narrower test
 * command leaves tests out on purpose; only the rest needs explaining.
 * Without result files, the changed test files' declarations stand in for the
 * names (`declaredTestDiff`).
 */

import fs from "node:fs";
import path from "node:path";
import { flagWords, words } from "../flag-words.js";
import { fileAt } from "../git.js";
import { memo } from "../memo.js";
import { computeCodeMask, computeCommentMask, escapeRegExp, isTestPath } from "../scan.js";
import { bracketPairs, lineLiterals, literalReader, templateReader } from "../text-utils.js";
import type { RecordedName } from "../types.js";
import { commentedOut, removedDeclaration, type TestLocation } from "./test-declarations.js";
import { JUNIT_SEPARATOR, testKey } from "./test-results.js";

export interface RemovedTests {
  /** Removed in the diff: gone from a changed test file, or a data row dropped from one. */
  deleted: string[];
  /** The same test under a name without the flag's words. `to` is the new test's name. */
  renamed: Array<{ from: string; to: string }>;
  /** Still in the code, but the test configuration changed since the baseline. */
  excludedByConfig: string[];
  unexplained: string[];
}

export interface RemovedTestsContext {
  /** Config root; `changedFiles` are relative to it. */
  root: string;
  /** The directory the project's test command runs in; `root` when absent. */
  projectRoot?: string;
  /** Baseline commit, to read changed test files as they were. */
  sha?: string | null;
  changedFiles?: string[];
  names: RecordedName[];
  /** Whether the project's test command, its named files or `testResults` changed since the baseline. */
  testConfigChanged: boolean;
}

/**
 * Sort the tests that no longer run (`removed`) using the new ones (`added`)
 * and the diff. `files`: the changed test files when the caller already read them.
 */
export function classifyRemovedTests(
  removed: string[],
  added: string[],
  afterNames: string[],
  ctx: RemovedTestsContext,
  files: ChangedTestFile[] = changedTestFiles(ctx),
): RemovedTests {
  const out: RemovedTests = { deleted: [], renamed: [], excludedByConfig: [], unexplained: [] };
  const renamedTo = matchRenames(removed, added, flagWords(ctx.names));
  const stillRuns = new Set(afterNames.map(testKey));
  const location = { root: ctx.root, projectRoot: ctx.projectRoot ?? ctx.root, changed: files };
  for (const name of removed) {
    const to = renamedTo.get(testKey(name));
    if (to) out.renamed.push({ from: name, to });
    else if (isDeleted(name, stillRuns.has(testKey(name)), files, location)) out.deleted.push(name);
    else if (ctx.testConfigChanged) out.excludedByConfig.push(name);
    else out.unexplained.push(name);
  }
  return out;
}

// --- renames -------------------------------------------------------------------

/** A test name's class (`Ns.ClassTests`, JUnit classname) and its own name (method or title). */
function split(key: string): { owner: string; own: string } {
  const sep = key.indexOf(JUNIT_SEPARATOR);
  if (sep >= 0) return { owner: key.slice(0, sep), own: key.slice(sep + JUNIT_SEPARATOR.length) };
  const dot = key.lastIndexOf(".");
  return { owner: key.slice(0, Math.max(dot, 0)), own: key.slice(dot + 1) };
}

function isSubsequence(short: string[], long: string[]): boolean {
  let i = 0;
  for (const w of long) if (i < short.length && w === short[i]) i++;
  return i === short.length;
}

/**
 * Removed test keys mapped to the new test they were renamed to: same class,
 * the new name's words in order within the old one's, and the dropped words
 * include one of the flag's. Each new test explains one old one; the closest
 * (fewest dropped words) wins.
 */
function matchRenames(removed: string[], added: string[], flag: Set<string>): Map<string, string> {
  const addedByKey = new Map<string, string>();
  for (const name of added) if (!addedByKey.has(testKey(name))) addedByKey.set(testKey(name), name);
  const candidates: Array<{ from: string; to: string; dropped: number }> = [];
  for (const from of new Set(removed.map(testKey))) {
    const old = split(from);
    const oldWords = words(old.own);
    for (const to of addedByKey.keys()) {
      const neu = split(to);
      if (neu.owner !== old.owner) continue;
      const newWords = words(neu.own);
      if (newWords.length === 0 || newWords.length >= oldWords.length || !isSubsequence(newWords, oldWords)) continue;
      const dropped = [...oldWords];
      for (const w of newWords) dropped.splice(dropped.indexOf(w), 1);
      if (dropped.some((w) => flag.has(w))) candidates.push({ from, to, dropped: dropped.length });
    }
  }
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const c of candidates.sort((a, b) => a.dropped - b.dropped)) {
    if (out.has(c.from) || used.has(c.to)) continue;
    out.set(c.from, addedByKey.get(c.to) ?? c.to);
    used.add(c.to);
  }
  return out;
}

// --- deletions -----------------------------------------------------------------

export interface ChangedTestFile {
  rel: string;
  before: string;
  /** Undefined when the file was deleted. */
  now?: string;
}

function changedTestFiles(ctx: RemovedTestsContext, includeNew = false): ChangedTestFile[] {
  if (!ctx.sha) return [];
  const out: ChangedTestFile[] = [];
  for (const rel of ctx.changedFiles ?? []) {
    if (!isTestPath(rel)) continue;
    const before = fileAt(ctx.root, ctx.sha, rel);
    if (before === undefined && !includeNew) continue;
    let now: string | undefined;
    try {
      now = fs.readFileSync(path.join(ctx.root, rel), "utf8");
    } catch {
      now = undefined;
    }
    out.push({ rel, before: before ?? "", now });
  }
  return out;
}

/**
 * Whether a changed test file had this test at the baseline and the edit
 * removed it. Go, Java and Python tests are read from their declaration.
 * Otherwise the method or title is gone, or (a data row whose test still
 * runs) the file still has it but with fewer rows, or it is no longer
 * declared under the name the results join from several titles.
 */
function isDeleted(name: string, keyStillRuns: boolean, files: ChangedTestFile[], location: TestLocation): boolean {
  const { owner, own } = split(testKey(name));
  const ownerName = owner.split(/[.+/\\ ]/).pop() ?? "";
  const junit = name.includes(JUNIT_SEPARATOR);
  const has = (text: string) =>
    junit
      ? text.includes(own)
      : new RegExp(`\\b${escapeRegExp(own)}\\b`).test(text) && (!ownerName || text.includes(ownerName));
  return files.some((f) => {
    // JavaScript titles are read from the whole name, the others from the name without its owner.
    if (commentedOut(/\.[cm]?[jt]sx?$/.test(f.rel) ? name : own, f)) return false;
    if (/\.(?:go|py|java)$/.test(f.rel)) return removedDeclaration(owner, own, f, location);
    const textRemoved =
      has(f.before) &&
      (f.now === undefined ||
        !has(f.now) ||
        (keyStillRuns && dataRows(f.now, own, junit) < dataRows(f.before, own, junit)));
    return textRemoved || (junit && /\.[cm]?[jt]sx?$/.test(f.rel) && jsDeclarationRemoved(name, f));
  });
}

/** A literal's content without the escapes that only depend on its quotes. */
export const unescapeQuotes = (literal: string) => literal.replace(/\\(["'`])/g, "$1");

/**
 * Whether a JavaScript test is declared fewer times now. Result names join
 * the `describe` titles with Vitest's ` > ` or Jest's ` › `, and may lead
 * with the file's path. The title must also occur less often as a string: a
 * test that moved into a helper or a form `JS_TEST` doesn't know is still there.
 */
function jsDeclarationRemoved(name: string, file: ChangedTestFile): boolean {
  const titles = name.split(/ [>›] /);
  if (/\.[cm]?[jt]sx?$/.test(titles[0])) {
    if (file.rel !== titles[0] && !file.rel.endsWith(`/${titles[0]}`)) return false;
    titles.shift();
  }
  const { before, now } = jsIndex(file);
  const wanted = titles.join(JUNIT_SEPARATOR);
  const last = titles[titles.length - 1];
  const fewerNow = (of: (side: JsIndex) => Map<string, number>, key: string) =>
    (of(now).get(key) ?? 0) < (of(before).get(key) ?? 0);
  return fewerNow((side) => side.declared, wanted) && fewerNow((side) => side.spelled, last);
}

/** How often a file declares each test and spells each string outside comments. */
interface JsIndex {
  declared: Map<string, number>;
  spelled: Map<string, number>;
}

const tally = (values: string[]) => {
  const out = new Map<string, number>();
  for (const value of values) out.set(value, (out.get(value) ?? 0) + 1);
  return out;
};

const jsIndex = memo((file: ChangedTestFile) => {
  const index = (text: string): JsIndex => {
    const code = computeCommentMask(text);
    const strings = [...lineLiterals(text)].filter((l) => code[l.index]);
    return {
      declared: tally(jsTests(text).map(unescapeQuotes)),
      spelled: tally(strings.map((l) => unescapeQuotes(l.content))),
    };
  };
  return { before: index(file.before), now: index(file.now ?? "") };
});

/** xUnit (`InlineData`, `[Bit]AutoData(...)` with values), NUnit and MSTest attributes that each add a data row. */
const DATA_ROW = /\b(?:\w*InlineData|\w*AutoData|TestCase|DataRow)\s*\(/g;

/** Whether a test file has data-row attributes or `.each` cases. */
function hasDataRows(text: string): boolean {
  return new RegExp(DATA_ROW.source).test(text) || /\.each\s*[(`]/.test(text);
}

/**
 * How many data rows `own` has in `text`: the row attributes between the end
 * of the previous member and its declaration. For JUnit names (`it.each`
 * titles), how often the title appears.
 */
function dataRows(text: string, own: string, junit: boolean): number {
  if (junit) return text.split(own).length - 1;
  let rows = 0;
  for (const m of text.matchAll(new RegExp(`\\b${escapeRegExp(own)}\\s*\\(`, "g"))) {
    const before = text.slice(0, m.index);
    const start = Math.max(before.lastIndexOf("}"), before.lastIndexOf(";"), before.lastIndexOf("{")) + 1;
    rows += before.slice(start).match(DATA_ROW)?.length ?? 0;
  }
  return rows;
}

// --- declarations ----------------------------------------------------------------

const JS_CALL = /(?<![\w$.])(?:describe|fdescribe|xdescribe|context|suite|it|fit|xit|test)/g;
const SPACE = /\s*/y;
const WORD = /[\w$]*/y;
/** Modifiers between a call's name and its title: plain, with a table of rows, or with a condition. */
const PLAIN_MODIFIERS = new Set(["concurrent", "sequential", "shuffle", "fails", "failing", "only", "skip", "todo"]);
const ROW_MODIFIERS = new Set(["each", "for"]);
const CONDITION_MODIFIERS = new Set(["skipIf", "runIf"]);

/** The sticky pattern's match at `at`, empty when there is none. */
function read(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}

/**
 * The `describe`, `it` and `test` calls with a literal title, comments and
 * strings left out. The modifiers are walked one by one, argument lists by
 * their matching bracket: a regex that looks for the title past them
 * backtracks exponentially.
 */
function* jsCalls(text: string, code: Uint8Array) {
  const pairs = bracketPairs(text, code);
  const literal = literalReader(text, "any");
  const skip = (at: number) => at + read(SPACE, text, at).length;
  /** After the argument list opening at `at`; undefined when there is none or it is unbalanced. */
  const afterList = (at: number) => (text[at] === "(" && pairs[at] > at ? pairs[at] + 1 : undefined);
  const afterTemplate = templateReader(text);
  /** After the modifier whose name starts at `at`. */
  const afterModifier = (at: number) => {
    const word = read(WORD, text, at);
    const end = at + word.length;
    if (PLAIN_MODIFIERS.has(word)) return end;
    const args = skip(end);
    if (CONDITION_MODIFIERS.has(word)) return afterList(args);
    if (!ROW_MODIFIERS.has(word)) return undefined;
    return text[args] === "`" ? afterTemplate(args) : afterList(args);
  };

  let done = 0;
  for (const m of text.matchAll(JS_CALL)) {
    if (m.index < done || !code[m.index]) continue;
    let at: number | undefined = skip(m.index + m[0].length);
    while (at !== undefined && text[at] === ".") {
      const end = afterModifier(skip(at + 1));
      at = end === undefined ? undefined : skip(end);
    }
    if (at === undefined || text[at] !== "(") continue;
    const title = literal(skip(at + 1));
    if (!title) continue;
    done = title.end;
    yield { call: m[0], index: m.index, title: title.content };
  }
}

/** `it`/`test` titles prefixed with the titles of the `describe` blocks around them (by brace depth over code). */
export function jsTests(text: string): string[] {
  const code = computeCodeMask(text);
  const out: string[] = [];
  const open: Array<{ title: string; depth: number }> = [];
  let depth = 0;
  let pos = 0;
  for (const m of jsCalls(text, code)) {
    for (; pos < m.index; pos++) if (code[pos]) depth += text[pos] === "{" ? 1 : text[pos] === "}" ? -1 : 0;
    while (open.length && open[open.length - 1].depth >= depth) open.pop();
    if (/describe|context|suite/.test(m.call)) open.push({ title: m.title, depth });
    else out.push([...open.map((d) => d.title), m.title].join(JUNIT_SEPARATOR));
  }
  return out;
}

const CS_TEST =
  /\[(?:Fact|Theory|Test|TestCase|TestMethod)\b[^\]]*\][\s\S]*?\b(?:void|Task|ValueTask)(?:<[^>]*>)?\s+(\w+)\s*\(/g;

/** Test methods as TRX names them without data-row arguments: `Namespace.Class.Method`. */
function csTests(text: string): string[] {
  const ns = /^\s*namespace\s+([\w.]+)/m.exec(text)?.[1];
  return [...text.matchAll(CS_TEST)].map((m) => {
    const cls = [...text.slice(0, m.index).matchAll(/\bclass\s+(\w+)/g)].pop()?.[1];
    return [ns, cls, m[1]].filter(Boolean).join(".");
  });
}

/** How deep a Java class can be nested for its tests to be read. */
const MAX_NESTED = 20;

/** JUnit annotations that make a method a test. */
const JAVA_TEST = /^(?:Test|ParameterizedTest|RepeatedTest)$/;

/**
 * An annotation's name, a type declaration's name, a brace or semicolon, or a
 * name before `(`. `Cart.class` declares nothing.
 */
const JAVA_TOKEN =
  /@\s*(?:[\w$]+\s*\.\s*)*([\w$]+)|(?<![\w$.])(?:class|record|interface|enum)\s+([\w$]+)|[{};]|(?<![\w$])([\w$]+)\s*\(/g;

/** Test methods as JUnit XML names them: `package.Class$Nested › method`. */
function javaTests(text: string): string[] {
  // Comments and literals blanked: nothing in them declares anything or opens a block.
  const code = computeCodeMask(text, "java");
  let plain = "";
  for (let i = 0; i < text.length; i++) plain += code[i] || text[i] === "\n" ? text[i] : " ";
  // Not `^\s*`: from every line start it would run over all the blank lines below.
  const pkg = /^[^\S\n]*package\s+([\w.]+)\s*;/m.exec(plain)?.[1];
  const pairs = bracketPairs(plain, code);
  const out: string[] = [];
  /** One entry per open brace: whether it opens a type, whose name is then in `classes`. */
  const open: boolean[] = [];
  const classes: string[] = [];
  let type: string | undefined;
  let test = false;
  const tokens = new RegExp(JAVA_TOKEN);
  for (let m = tokens.exec(plain); m; m = tokens.exec(plain)) {
    const [token, annotation, declared, method] = m;
    if (annotation) {
      test ||= JAVA_TEST.test(annotation);
      // Its arguments can hold anything, braces included.
      const paren = /^\s*\(/.exec(plain.slice(tokens.lastIndex));
      if (paren) {
        const close = pairs[tokens.lastIndex + paren[0].length - 1];
        if (close !== -1) tokens.lastIndex = close + 1;
      }
    } else if (declared) type = declared;
    else if (method) {
      // No real test sits this deep, and each would copy every name above it.
      if (!test || classes.length > MAX_NESTED) continue;
      out.push(`${pkg ? `${pkg}.` : ""}${classes.join("$")}${JUNIT_SEPARATOR}${method}`);
      test = false;
    } else {
      if (token === "{") {
        open.push(type !== undefined);
        if (type !== undefined) classes.push(type);
      } else if (token === "}" && open.pop()) classes.pop();
      type = undefined;
      test = false;
    }
  }
  return out;
}

/** The tests a test file declares, named as result files name them where the syntax allows. */
export function declaredTests(text: string, file: string): string[] {
  if (/\.[cm]?[jt]sx?$/.test(file)) return jsTests(text);
  if (file.endsWith(".cs")) return csTests(text);
  if (file.endsWith(".java")) return javaTests(text);
  if (file.endsWith(".go")) return [...text.matchAll(/\bfunc (Test\w+)\s*\(/g)].map((m) => m[1]);
  if (file.endsWith(".py")) return [...text.matchAll(/^[^\S\n]*(?:async\s+)?def (test_\w+)\s*[([]/gm)].map((m) => m[1]);
  return [];
}

/** `from` without the names in `other`, counting duplicates. */
function minus(from: string[], other: string[]): string[] {
  const left = new Map<string, number>();
  for (const name of other) left.set(name, (left.get(name) ?? 0) + 1);
  return from.filter((name) => {
    const n = left.get(name) ?? 0;
    left.set(name, n - 1);
    return n <= 0;
  });
}

/**
 * What the changed test files declared at the baseline and don't now, the
 * new declarations, and all declared now: the stand-in for result files'
 * names when there are none.
 */
export function declaredTestDiff(ctx: RemovedTestsContext): {
  removed: string[];
  added: string[];
  now: string[];
  /** Whether a changed file has data rows or `.each` cases, which result logs count one by one and declarations don't. */
  rows: boolean;
  /** The changed test files read, for `classifyRemovedTests`. */
  files: ChangedTestFile[];
} {
  const before: string[] = [];
  const now: string[] = [];
  let rows = false;
  // A file new since the baseline declared nothing then, so a moved spec's tests cancel out.
  const files = changedTestFiles(ctx, true);
  for (const file of files) {
    rows ||= hasDataRows(file.before) || (file.now !== undefined && hasDataRows(file.now));
    before.push(...declaredTests(file.before, file.rel));
    if (file.now !== undefined) now.push(...declaredTests(file.now, file.rel));
  }
  return { removed: minus(before, now), added: minus(now, before), now, rows, files };
}
