/**
 * Whether an edit removed a Go, Java or Python test, or one of its rows, from
 * the test's declaration. Result names such as `TestPrice/off` or
 * `test_price[False]` never occur in the code, so they are read against the
 * declaration, in a file that belongs to the test: otherwise an unrelated
 * deletion could excuse a lost test. When the declaration can't be read with
 * certainty, the test stays unexplained.
 */

import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import { memo } from "../memo.js";
import { blockEnd, decoratorsAbove, type PythonLine, pythonLines } from "../python-lines.js";
import {
  commentSyntax,
  computeLexicalMask,
  escapeRegExp,
  isTestPath,
  LEX_CODE,
  LEX_COMMENT,
  LEX_STRING,
} from "../scan.js";
import { bracketPairs, lineLiterals } from "../text-utils.js";
import { type ChangedTestFile, jsTests, unescapeQuotes } from "./removed-tests.js";
import { JUNIT_SEPARATOR } from "./test-results.js";

export interface TestLocation {
  /** Config root; `ChangedTestFile.rel` is relative to it. */
  root: string;
  /** The test command's directory. */
  projectRoot: string;
  /** The changed test files: with the ones the diff deleted, they tell what there was at the baseline. */
  changed: ChangedTestFile[];
}

interface Code {
  /** With `\n` line ends and the comments blanked, so that no comment changes what is read. */
  text: string;
  /** LEX_* classes. */
  mask: Uint8Array;
  /** 1 where the character is code. */
  code: Uint8Array;
  /** {@link bracketPairs} of the code. */
  pairs: Int32Array;
}

/** Whether the edit from `before` to `now` (undefined: the file was deleted) removed the test or the row. */
type Query = (before: Code, now: Code | undefined) => boolean;

/** Whether `file`, a changed `.go`, `.java` or `.py` test file, stopped declaring the test or row named `name`. */
export function removedDeclaration(owner: string, own: string, file: ChangedTestFile, location: TestLocation): boolean {
  const { before, now } = lexed(file);
  const query = file.rel.endsWith(".go")
    ? goQuery(owner, own, file.rel, location)
    : file.rel.endsWith(".py")
      ? pythonQuery(owner, own, file.rel, before, location)
      : javaQuery(owner, own, before);
  return query?.(before, now) ?? false;
}

/** The text of a file's comments, without their markers. */
function commented({ text, mask }: Code): string {
  let out = "";
  for (let i = 0; i < text.length; i++) if (mask[i] === LEX_COMMENT || text[i] === "\n") out += text[i];
  return out;
}

/** The titles of the JavaScript tests a text declares, without the `describe` titles, and how often each. */
const jsTitles = memo((source: { text: string }) => {
  const out = new Map<string, number>();
  for (const test of jsTests(source.text)) {
    const title = unescapeQuotes(test).split(JUNIT_SEPARATOR).pop() as string;
    out.set(title, (out.get(title) ?? 0) + 1);
  }
  return out;
});

/** How often `source` declares the test `name`, or the method or function of one of its rows. */
function declarationsOf(file: string, name: string, source: { text: string }): number {
  const { text } = source;
  const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
  if (file.endsWith(".go")) return count(new RegExp(`\\bfunc\\s+${escapeRegExp(name.split("/")[0])}\\s*\\(`, "g"));
  if (file.endsWith(".py"))
    return count(new RegExp(`\\bdef\\s+${escapeRegExp(name.replace(/\[.*\]$/s, ""))}\\s*[([]`, "g"));
  if (file.endsWith(".java")) {
    const method = /^([\w$]+)(?:[({].*)?$/s.exec(name)?.[1];
    // A name only an annotation gives: its display name, or a row of a parameterized test.
    if (!method) return count(/@\s*(?:[\w$]+\.)*(?:DisplayName|ParameterizedTest)\b/g);
    return javaBodies(text, method);
  }
  return jsTitles(source).get(name.split(/ [>›] /).pop() ?? name) ?? 0;
}

/** How often a method `name` is declared with a body. Its parameters end at the first `)`, read once for all. */
function javaBodies(text: string, name: string): number {
  const rest = /\s*(?:throws[^{};]*)?\{/y;
  let count = 0;
  let close = -1;
  /** Where the body after `close` opens, undefined when none does. */
  let body: number | undefined;
  let done = 0;
  for (const m of text.matchAll(new RegExp(`[\\w>\\]]\\s+${escapeRegExp(name)}\\s*\\(`, "g"))) {
    const open = m.index + m[0].length;
    if (m.index < done) continue;
    if (close < open) {
      close = text.indexOf(")", open);
      if (close === -1) break;
      rest.lastIndex = close + 1;
      body = rest.test(text) ? rest.lastIndex : undefined;
    }
    if (body === undefined) continue;
    count++;
    done = body;
  }
  return count;
}

/**
 * Whether the edit commented the test out: the code declares it less often, and
 * a comment of the file still does. Such a test was not deleted.
 */
export function commentedOut(name: string, file: ChangedTestFile): boolean {
  if (file.now === undefined || !/\.(?:go|py|java|[cm]?[jt]sx?)$/.test(file.rel)) return false;
  const { before, now } = lexed(file);
  if (!now || !declarationsOf(file.rel, name, comments(file))) return false;
  return declarationsOf(file.rel, name, now) < declarationsOf(file.rel, name, before);
}

/** A file now, as its comments alone read. */
const comments = memo((file: ChangedTestFile) => {
  const now = lexed(file).now as Code;
  // Comments are read from the text as it is: `lex` blanks them.
  const raw = (file.now as string).replace(/\r\n/g, "\n");
  const marks = file.rel.endsWith(".py") ? /^[ \t]*#+[ \t]?/gm : /^[ \t]*(?:\/\/+|\/\*+|\*(?!\/))[ \t]?|\*\//gm;
  return { text: commented({ ...now, text: raw }).replace(marks, "") };
});

/** A changed file, lexed once for all the names looked up in it. */
const lexed = memo((file: ChangedTestFile) => ({
  before: lex(file.rel, file.before),
  now: file.now === undefined ? undefined : lex(file.rel, file.now),
}));

function lex(file: string, text: string): Code {
  const lf = text.replace(/\r\n/g, "\n");
  const mask = computeLexicalMask(lf, commentSyntax(file) ?? "slash");
  let blanked = "";
  for (let i = 0; i < lf.length; i++) blanked += mask[i] === LEX_COMMENT && lf[i] !== "\n" ? " " : lf[i];
  const code = mask.map((c) => (c === LEX_CODE ? 1 : 0));
  return { text: blanked, mask, code, pairs: bracketPairs(blanked, code) };
}

/** Whether both row counts are known and there are fewer now. */
const fewer = (was: number | undefined, now: number | undefined) => was !== undefined && now !== undefined && now < was;

/** The content between a bracket at `open` and its match, or undefined when unbalanced. */
function inside({ pairs }: Code, open: number): { from: number; to: number } | undefined {
  const close = pairs[open];
  return close > open ? { from: open + 1, to: close } : undefined;
}

/** The parts of [from, to) between top-level commas; empty ones left out. */
function split({ text, code }: Code, from: number, to: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let part = "";
  for (let i = from; i <= to; i++) {
    const c = code[i] ? text[i] : "";
    if (i === to || (c === "," && depth === 0)) {
      if (part.trim()) out.push(part.trim());
      part = "";
      continue;
    }
    if (c && "([{".includes(c)) depth++;
    else if (c && ")]}".includes(c)) depth--;
    part += text[i];
  }
  return out;
}

// --- Go ------------------------------------------------------------------------

/** The module of the nearest `go.mod` at or above `dir`: its directory and import path. */
function goModule(dir: string): { root: string; name: string } | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    let mod: string | undefined;
    try {
      mod = fs.readFileSync(path.join(at, "go.mod"), "utf8");
    } catch {
      mod = undefined;
    }
    if (mod !== undefined) {
      const name = /^module\s+"?([^\s"]+)/m.exec(mod)?.[1];
      return name ? { root: at, name } : undefined;
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * The directories of packages that have tests, or had them before the diff
 * deleted some: those below the config root, whichever module they are in, and
 * those of a module that starts above it.
 */
function goTestDirs(module: string, location: TestLocation): string[] {
  const { root } = location;
  const above = path.relative(root, module).startsWith("..") ? module : "";
  const cache = goCache(location).testDirs;
  const known = cache.get(above);
  if (known) return known;
  const now = (above ? [root, above] : [root]).flatMap((cwd) =>
    globSync("**/*_test.go", {
      cwd,
      expandDirectories: false,
      ignore: ["**/vendor/**", "**/testdata/**", "**/node_modules/**"],
    }).map((file) => path.dirname(path.join(cwd, file))),
  );
  const deleted = location.changed
    .filter((f) => f.now === undefined && f.rel.endsWith("_test.go") && !/(?:^|\/)(?:vendor|testdata)\//.test(f.rel))
    .map((f) => path.dirname(path.join(root, f.rel)));
  const dirs = [...new Set([...now, ...deleted])];
  cache.set(above, dirs);
  return dirs;
}

/** What one classification reads from disk, read once however many names ask. */
const goCache = memo((_location: TestLocation) => ({
  testDirs: new Map<string, string[]>(),
  packages: new Map<string, GoPackage>(),
  modules: new Map<string, { module: ReturnType<typeof goModule> }>(),
}));

function moduleAt(dir: string, location: TestLocation): ReturnType<typeof goModule> {
  const cache = goCache(location).modules;
  let known = cache.get(dir);
  if (!known) {
    known = { module: goModule(dir) };
    cache.set(dir, known);
  }
  return known.module;
}

/** Whether `owner`, less than a full import path, can stand for the package in `dir`. */
function shortNameOf(owner: string, dir: string, location: TestLocation): boolean {
  const module = moduleAt(dir, location);
  if (owner === ".") return dir === module?.root;
  // A module deleted with its tests has no path left to read but the directory's.
  const below = path.relative(module?.root ?? location.root, dir).split(path.sep);
  const pkg = [module?.name ?? "", ...below].filter(Boolean).join("/");
  return pkg === owner || pkg.endsWith(`/${owner}`);
}

/**
 * Whether a result's classname names the package in `dir`. Some reporters
 * write less than the import path: the last element (`cart`) or the path below
 * the module (`internal/cart`, `.` for its root). Such a name only counts when
 * no other package with tests, in this module or another, answers to it.
 */
function namesGoPackage(owner: string, dir: string, location: TestLocation): boolean {
  const module = moduleAt(dir, location);
  if (!module) return false;
  if (owner === module.name || owner.startsWith(`${module.name}/`)) {
    return owner === [module.name, ...path.relative(module.root, dir).split(path.sep)].filter(Boolean).join("/");
  }
  return (
    shortNameOf(owner, dir, location) &&
    goTestDirs(module.root, location).every((other) => other === dir || !shortNameOf(owner, other, location))
  );
}

// --- testify suites ------------------------------------------------------------

/** The Go files of one directory: the tests as they were, and every file as it is. */
interface GoPackage {
  before: Code[];
  now: Array<{ code: Code; source: string }>;
}

function goPackage(dir: string, location: TestLocation): GoPackage {
  const cache = goCache(location).packages;
  let known = cache.get(dir);
  if (known) return known;
  const changed = location.changed.filter((f) => path.dirname(path.join(location.root, f.rel)) === dir);
  const edited = new Set(changed.map((f) => path.join(location.root, f.rel)));
  const now = globSync("*.go", { cwd: dir, expandDirectories: false }).map((name) => {
    const file = path.join(dir, name);
    const source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    return { file, source, code: lex(name, source) };
  });
  const before = [
    ...changed.filter((f) => f.rel.endsWith("_test.go")).map((f) => lex(f.rel, f.before)),
    ...now.filter((f) => f.file.endsWith("_test.go") && !edited.has(f.file)).map((f) => f.code),
  ];
  known = { before, now };
  cache.set(dir, known);
  return known;
}

const packageName = ({ text }: Code) => /^package\s+(\w+)/m.exec(text)?.[1];

/** The types `file` declares a method `name` on. */
function receivers({ text, code }: Code, name: string): string[] {
  const declared = new RegExp(
    `^func\\s*\\(\\s*(?:\\w+\\s+)?\\*?\\s*(\\w+)(?:\\[[^\\]]*\\])?\\s*\\)\\s*${escapeRegExp(name)}\\s*\\(`,
    "gm",
  );
  return [...text.matchAll(declared)].flatMap((m) => (code[m.index] ? m[1] : []));
}

/** The body of the top-level function `name`. */
function goFunction(file: Code, name: string): { from: number; to: number } | undefined {
  const { text, code } = file;
  for (const m of text.matchAll(new RegExp(`\\bfunc\\s+${escapeRegExp(name)}\\s*\\(`, "g"))) {
    if (!code[m.index]) continue;
    const params = inside(file, m.index + m[0].length - 1);
    const open = params ? text.indexOf("{", params.to) : -1;
    const body = open === -1 ? undefined : inside(file, open);
    if (body) return body;
  }
  return undefined;
}

/** `new(CartSuite)` or `&CartSuite{`. */
const NEW_SUITE = /^(?:new\(\s*(\w+)(?:\[[^\]]*\])?\s*\)|&\s*(\w+)(?:\[[^\]]*\])?\s*\{)/;

/**
 * The suite types the test function `name` hands to testify's `suite.Run`;
 * none when one of them can't be told.
 */
function suitesRun(file: Code, name: string): string[] {
  const body = goFunction(file, name);
  const imported = /^[^\S\n]*(?:import\s+)?(?:(\w+)[^\S\n]+)?"github\.com\/stretchr\/testify\/suite"/m.exec(file.text);
  if (!body || !imported) return [];
  const { text, code } = file;
  const within = text.slice(body.from, body.to);
  const type = (expression: string) => {
    const found = NEW_SUITE.exec(expression);
    return found?.[1] ?? found?.[2];
  };
  const out: Array<string | undefined> = [];
  for (const call of within.matchAll(new RegExp(`(?<![\\w.])${imported[1] ?? "suite"}\\.Run\\s*\\(`, "g"))) {
    const at = body.from + call.index;
    if (!code[at]) continue;
    const args = inside(file, at + call[0].length - 1);
    const suite = args ? split(file, args.from, args.to)[1] : undefined;
    if (suite === undefined || !/^\w+$/.test(suite)) {
      out.push(suite === undefined ? undefined : type(suite));
      continue;
    }
    // A variable: every value the function gives it says which type it is.
    const values = [...within.matchAll(new RegExp(`(?<![\\w.])${suite}\\s*:?=(?!=)\\s*`, "g"))]
      .filter((m) => code[body.from + m.index])
      .map((m) => type(within.slice(m.index + m[0].length)));
    out.push(...(values.length ? values : [undefined]));
  }
  return out.every((t) => t !== undefined) ? out : [];
}

/**
 * Whether `before`'s file lost the method `method` of the one suite that the
 * test function `test` runs (`TestCartSuite/TestOne` in the results).
 */
function droppedSuiteMethod(test: string, method: string, before: Code, dir: string, location: TestLocation): boolean {
  const own = receivers(before, method);
  if (own.length === 0) return false;
  const name = packageName(before);
  const files = goPackage(dir, location);
  // `cart_test` can hold types of the same names as `cart`.
  const then = files.before.filter((f) => packageName(f) === name);
  const declaring = new Set(then.flatMap((f) => receivers(f, method)));
  const suites = [...new Set(then.flatMap((f) => suitesRun(f, test)))].filter((s) => declaring.has(s));
  if (suites.length !== 1 || !own.includes(suites[0])) return false;
  return !files.now.some(
    ({ code, source }) =>
      packageName(code) === name &&
      (receivers(code, method).includes(suites[0]) ||
        // Commented out, it was not deleted.
        new RegExp(`func\\s*\\([^()]*\\b${suites[0]}\\b[^()]*\\)\\s*${method}\\s*\\(`).test(
          commented({ ...code, text: source }),
        )),
  );
}

// --- Go tests and rows ---------------------------------------------------------

/** `TestPrice` or `TestPrice/off`: the function, and the string literals in it that spell the subtest. */
function goQuery(owner: string, own: string, rel: string, location: TestLocation): Query | undefined {
  if (!namesGoPackage(owner, path.dirname(path.join(location.root, rel)), location)) return undefined;
  const segments = own.split("/");
  // Go numbers a repeated subtest name (`off#01`).
  const row = segments.length > 1 ? segments[segments.length - 1].replace(/#\d+$/, "") : undefined;
  const find = (file: Code) => {
    const { text, mask, code } = file;
    for (const m of text.matchAll(new RegExp(`\\bfunc\\s+${escapeRegExp(segments[0])}\\s*\\(`, "g"))) {
      if (!code[m.index]) continue;
      const params = inside(file, m.index + m[0].length - 1);
      const open = params ? text.indexOf("{", params.to) : -1;
      const body = open === -1 ? undefined : inside(file, open);
      if (!body) continue;
      const rows = [...lineLiterals(text.slice(body.from, body.to), /["`]/g)].filter(
        (s) => mask[body.from + s.index] === LEX_STRING && s.content.replace(/\s/g, "_") === row,
      ).length;
      return { rows };
    }
    return undefined;
  };
  const dir = path.dirname(path.join(location.root, rel));
  return (before, after) => {
    if (segments.length > 1 && droppedSuiteMethod(segments[0], segments[1], before, dir, location)) return true;
    const was = find(before);
    const now = after && find(after);
    if (!was || !now) return was !== undefined;
    return row !== undefined && now.rows < was.rows;
  };
}

// --- Python --------------------------------------------------------------------

/** A file's {@link pythonLines}, read once. */
const logicalLines = memo(({ text, mask }: Code) => pythonLines(text, mask));

/** The lines that belong to this scope: those of an `if` or `try` included, those of a class or function not. */
function members(lines: PythonLine[]): PythonLine[] {
  let below: number | undefined;
  return lines.filter((line) => {
    if (below !== undefined && line.indent > below) return false;
    below = /^(?:(?:async\s+)?def|class)\b/.test(line.text) ? line.indent : undefined;
    return true;
  });
}

/** A scope's `pytestmark` lines, and where it first declares each class and function. */
const declaredIn = memo((scope: PythonLine[]) => {
  const marks: PythonLine[] = [];
  const classes = new Map<string, number>();
  const functions = new Map<string, number>();
  const at = new Map(scope.map((line, i) => [line, i]));
  for (const line of members(scope)) {
    if (/^pytestmark\b/.test(line.text)) marks.push(line);
    const cls = /^class\s+([^\s([:]+)/.exec(line.text)?.[1];
    const fn = /^(?:async\s+)?def\s+([^\s([]+)\s*[([]/.exec(line.text)?.[1];
    if (cls && !classes.has(cls)) classes.set(cls, at.get(line) as number);
    if (fn && !functions.has(fn)) functions.set(fn, at.get(line) as number);
  }
  return { marks, classes, functions };
});

/** How many values the `parametrize` decorators on a test and its classes list; undefined when a list isn't literal. */
function parametrizeRows(file: Code, decorators: PythonLine[]): number | undefined {
  let rows = 0;
  for (const line of decorators) {
    const call = /^@\s*[\w.]*\bparametrize\s*\(/.exec(line.text);
    if (!call) continue;
    const args = inside(file, line.from + call[0].length - 1);
    if (!args) return undefined;
    const parts = split(file, args.from, args.to);
    const values = parts.find((p) => /^argvalues\s*=/.test(p))?.replace(/^argvalues\s*=\s*/, "") ?? parts[1];
    if (!values || !/^[[(]/.test(values)) return undefined;
    const list = lex(".py", values);
    const items = inside(list, 0);
    if (!items || items.to !== values.length - 1) return undefined;
    const each = split(list, items.from, items.to);
    if (each.some((v) => v.startsWith("*") || /\sfor\s/.test(v))) return undefined;
    rows += each.length;
  }
  return rows;
}

/** A Python file's path below the project as the segments of its module. */
function moduleOf(file: string, { projectRoot }: TestLocation): string[] {
  return path.relative(projectRoot, file).replace(/\.py$/, "").split(path.sep);
}

/** The modules of the project's Python test files, those the diff deleted included; listed once per classification. */
const pythonTestModules = memo((location: TestLocation): string[][] => {
  const { root, projectRoot, changed } = location;
  const now = globSync("**/*.py", {
    cwd: projectRoot,
    expandDirectories: false,
    ignore: ["**/venv/**", "**/site-packages/**", "**/node_modules/**", "**/build/lib/**"],
  }).map((file) => path.join(projectRoot, file));
  const deleted = changed
    .filter((f) => f.now === undefined && f.rel.endsWith(".py"))
    .map((f) => path.join(root, f.rel));
  return [...now, ...deleted]
    .filter((file) => isTestPath(path.relative(projectRoot, file)))
    .map((file) => moduleOf(file, location));
});

const endsWith = (segments: string[], end: string[]) =>
  end.length <= segments.length && end.every((s, i) => s === segments[segments.length - end.length + i]);

/**
 * Whether a result's module path names `file`. pytest writes it from its root
 * directory: above the project it has more segments than the file's path below
 * the project, below the project or in the test folder fewer. A shorter one
 * only counts when no other test file ends with it.
 */
function namesPythonModule(segments: string[], file: string, location: TestLocation): boolean {
  if (segments.length === 0) return false;
  const module = moduleOf(file, location);
  const key = module.join(".");
  const others = () => pythonTestModules(location).filter((m) => m.join(".") !== key);
  if (segments.length < module.length)
    return endsWith(module, segments) && !others().some((m) => endsWith(m, segments));
  // `api.tests.test_cart` also ends with `test_cart`: not this file when a longer path is another one.
  return endsWith(segments, module) && !others().some((m) => m.length > module.length && endsWith(segments, m));
}

/**
 * `tests.test_cart.TestPrice` + `test_price[False]`: the module's dotted path,
 * then the test's classes.
 */
function pythonQuery(owner: string, own: string, rel: string, before: Code, location: TestLocation): Query | undefined {
  const segments = owner.split(".");
  const classes: string[] = [];
  const declared = classNames(before);
  while (segments.length && declared.has(segments[segments.length - 1])) classes.unshift(segments.pop() as string);
  if (!namesPythonModule(segments, path.join(location.root, rel), location)) return undefined;
  const name = own.replace(/\[.*\]$/s, "");
  const find = (file: Code) => {
    let scope = logicalLines(file);
    const decorators: PythonLine[] = [];
    const marks: PythonLine[] = [];
    const declared = (kind: "classes" | "functions", of: string) => {
      const inScope = declaredIn(scope);
      marks.push(...inScope.marks);
      const at = inScope[kind].get(of);
      if (at !== undefined) decorators.push(...decoratorsAbove(scope, at));
      return at;
    };
    // Marks are inherited, so a base class can hold rows the test's own declarations don't show.
    let inherits = false;
    for (const cls of classes) {
      const at = declared("classes", cls);
      if (at === undefined) return undefined;
      const bases = /^class\s+\w+\s*\(([\s\S]*)\)\s*:/.exec(scope[at].text)?.[1] ?? "";
      inherits ||= bases
        .split(",")
        .some((b) => !/^(?:object|(?:unittest\.)?(?:IsolatedAsyncio)?TestCase)?$/.test(b.trim()));
      scope = scope.slice(at + 1, blockEnd(scope, at));
    }
    if (declared("functions", name) === undefined) return undefined;
    const elsewhere = inherits || marks.some((l) => /\bparametrize\b/.test(l.text)) || parametrizedFixture(file);
    return {
      rows: elsewhere ? undefined : parametrizeRows(file, decorators),
      // An alias of `parametrize` (`@cases`) may list values too, which the count wouldn't show.
      unknown: decorators.some((d) => !KNOWN_DECORATOR.test(d.text)),
    };
  };
  return (old, after) => {
    const was = find(old);
    const now = after && find(after);
    if (!was || !now) return was !== undefined;
    return name !== own && !was.unknown && !now.unknown && fewer(was.rows, now.rows);
  };
}

/** Decorators known to add no rows of their own, and `parametrize`, whose values are counted. */
const KNOWN_DECORATOR =
  /^@\s*(?:(?:pytest|mark)\.|[\w.]*\bparametrize\b|(?:unittest\.)?(?:mock\.)?patch\b|(?:unittest\.)?skip(?:If|Unless)?\b|(?:functools\.)?wraps\b|(?:staticmethod|classmethod|property)\b)/;

const parametrizedFixture = memo((file: Code) =>
  logicalLines(file).some((l) => /^@[\w.]*\bfixture\s*\([\s\S]*\bparams\s*=/.test(l.text)),
);

const classNames = memo(
  (file: Code) => new Set(logicalLines(file).flatMap((l) => /^class\s+([^\s([:]+)/.exec(l.text)?.[1] ?? [])),
);

// --- Java ----------------------------------------------------------------------

interface JavaMethod {
  name: string;
  /** The simple names of the parameter types, `String` or `int[]`. */
  types: string[];
  /** A `@DisplayName` written as a plain literal. */
  displayName?: string;
  parameterized: boolean;
  /** What `@ParameterizedTest(name = …)` can name a row: `literal` when it says more than the arguments do. */
  pattern?: { matches: (row: string) => boolean; literal: boolean };
  /** How many values its sources list; undefined when some live elsewhere. */
  rows?: number;
}

function parameterTypes(list: string): string[] {
  const plain = withoutGenerics(list.replace(/\s+/g, " ").replace(/@\s*[\w$.]+(?:\s*\([^()]*\))?/g, ""));
  return plain
    .split(",")
    .map((p) =>
      p
        .replace(/\bfinal\b/g, "")
        .replace("...", "[] ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .map((p) => {
      const [, type, , dimensions] = /^([\s\S]*?)\s*\b([\w$]+)\s*((?:\[\s*\])*)$/.exec(p) ?? ["", p, "", ""];
      return simpleType(`${type}${dimensions}`);
    });
}

/** `list` without its `<…>` type arguments, nested ones included; a bracket without its partner stays. */
function withoutGenerics(list: string): string {
  const out: string[] = [];
  const open: number[] = [];
  for (const c of list) {
    if (c === ">" && open.length) out.length = open.pop() as number;
    else {
      if (c === "<") open.push(out.length);
      out.push(c);
    }
  }
  return out.join("");
}

const simpleType = (type: string) => type.replace(/\s/g, "").replace(/^(?:[\w$]+\.)+/, "");

/** The row names a `@ParameterizedTest(name = …)` gives; any name when it isn't a literal. */
function rowPattern(annotations: string): JavaMethod["pattern"] {
  const set = /@\s*(?:[\w$]+\.)*ParameterizedTest\s*\(\s*(?:\w+\s*=\s*[\w$.]+\s*,\s*)*name\s*=\s*/.exec(annotations);
  if (!set) return undefined;
  const value = /^"((?:\\.|[^"\\\n])*)"\s*[,)]/.exec(annotations.slice(set.index + set[0].length))?.[1];
  // `{0}` and the like stand for arguments; MessageFormat writes a quote as `''`.
  const parts = value
    ?.replace(/\\(["'\\])/g, "$1")
    .replace(/''/g, "'")
    .split(/\{[^{}]*\}/);
  if (!parts?.join("").trim()) return { matches: () => true, literal: false };
  return { matches: (row) => inOrder(row, parts), literal: true };
}

/**
 * Whether `text` starts with the first part, ends with the last and holds the
 * others in order between them. A regex with a `.*` for each placeholder takes
 * forever to say no.
 */
function inOrder(text: string, parts: string[]): boolean {
  const [first, ...rest] = parts;
  const last = rest.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const part of rest) {
    const found = text.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/** The method whose body opens at `open`, when what precedes it is a method's signature. */
function javaMethod(file: Code, head: number, open: number): JavaMethod | undefined {
  const { text, code } = file;
  const end = /\)\s*(?:throws\b[^{;()]*)?$/.exec(text.slice(head, open));
  if (!end || !code[head + end.index]) return undefined;
  const paren = file.pairs[head + end.index];
  const name = /(?<![\w$])([\w$]+)\s*$/.exec(text.slice(head, paren));
  if (paren < head || !name || /(?:[@.]|\bnew|\brecord)\s*$/.test(text.slice(head, head + name.index)))
    return undefined;
  const annotations = text.slice(head, head + name.index);
  const literal = /@\s*(?:[\w$]+\.)*DisplayName\s*\(\s*(?:value\s*=\s*)?"((?:\\.|[^"\\\n])*)"\s*\)/.exec(annotations);
  const parameterized = /@\s*(?:[\w$]+\.)*ParameterizedTest\b/.test(annotations);
  const rows = javaRows(file, head, head + name.index);
  return {
    name: name[1],
    types: parameterTypes(text.slice(paren + 1, head + end.index)),
    displayName: literal?.[1].replace(/\\(["'\\])/g, "$1"),
    parameterized,
    pattern: rowPattern(annotations),
    // A parameterized test without a source here gets its rows from somewhere else.
    rows: parameterized && rows === 0 ? undefined : rows,
  };
}

const methodsByClass = memo((_file: Code) => new Map<string, JavaMethod[]>());

/** The methods with a body that `cls` (`CartTest`, then its nested classes) declares itself; read once per file. */
function javaMethods(file: Code, classes: string[]): JavaMethod[] {
  const cache = methodsByClass(file);
  const key = classes.join("$");
  let methods = cache.get(key);
  if (!methods) {
    methods = readJavaMethods(file, classes);
    cache.set(key, methods);
  }
  return methods;
}

function readJavaMethods(file: Code, classes: string[]): JavaMethod[] {
  const { text, code } = file;
  let scope = { from: 0, to: text.length };
  for (const cls of classes) {
    const declaration = new RegExp(`\\b(?:class|record|interface|enum)\\s+${escapeRegExp(cls)}\\b`, "g");
    const found = [...text.slice(scope.from, scope.to).matchAll(declaration)].find((m) => code[scope.from + m.index]);
    const open = found ? text.indexOf("{", scope.from + found.index) : -1;
    const body = open === -1 ? undefined : inside(file, open);
    if (!body) return [];
    scope = body;
  }
  const out: JavaMethod[] = [];
  let parens = 0;
  let head = scope.from;
  for (let i = scope.from; i < scope.to; i++) {
    if (!code[i]) continue;
    if (text[i] === "(") parens++;
    else if (text[i] === ")") parens--;
    else if (parens === 0 && text[i] === ";") head = i + 1;
    else if (parens === 0 && text[i] === "{") {
      // A member's body: skipped whether or not it is a method's.
      const method = javaMethod(file, head, i);
      if (method) out.push(method);
      const body = inside(file, i);
      if (!body) break;
      i = body.to;
      head = i + 1;
    }
  }
  return out;
}

const SOURCE_VALUES: Record<string, number> = { NullSource: 1, EmptySource: 1, NullAndEmptySource: 2 };

/** How many values the source annotations in [from, to) list; undefined when some live elsewhere. */
function javaRows(file: Code, from: number, to: number): number | undefined {
  let rows = 0;
  for (const m of file.text.slice(from, to).matchAll(/@\s*(?:\w+\.)*(\w+)(\s*\()?/g)) {
    const [, annotation, open] = m;
    if (!file.code[from + m.index] || !/Source$/.test(annotation)) continue;
    if (annotation in SOURCE_VALUES) {
      rows += SOURCE_VALUES[annotation];
      continue;
    }
    const args = open ? inside(file, from + m.index + m[0].length - 1) : undefined;
    if (!args) return undefined;
    const named = new Map<string, string>();
    for (const part of split(file, args.from, args.to)) {
      const [, key, value] = /^(?:(\w+)\s*=(?!=)\s*)?([\s\S]*)$/.exec(part) as RegExpExecArray;
      named.set(key ?? "value", value);
    }
    const count = (value: string) => {
      if (!value.startsWith("{")) return 1;
      const list = lex(".java", value);
      const items = inside(list, 0);
      return items ? split(list, items.from, items.to).length : 0;
    };
    if (annotation === "ValueSource") {
      rows += [...named.values()].reduce((sum, value) => sum + count(value), 0);
    } else if (annotation === "CsvSource") {
      const block = named.get("textBlock");
      const value = named.get("value");
      if (block && !block.startsWith('"""')) return undefined;
      if (block)
        rows += block
          .slice(3, -3)
          .split("\n")
          .filter((l) => l.trim() && !l.trim().startsWith("#")).length;
      else if (value) rows += count(value);
      else return undefined;
    } else if (annotation === "EnumSource") {
      const names = named.get("names");
      if (!names || !/(?:^|\.)INCLUDE$/.test(named.get("mode") ?? "INCLUDE")) return undefined;
      rows += count(names);
    } else return undefined;
  }
  return rows;
}

/** The rows of several overloads together; undefined when one can't be counted. */
const totalRows = (methods: JavaMethod[]) =>
  methods.reduce<number | undefined>(
    (sum, m) => (sum === undefined || m.rows === undefined ? undefined : sum + m.rows),
    0,
  );

/**
 * `shop.CartTest$Off` + `price(boolean)[2]`, `price{boolean}[2]` or
 * `placesOrder()`; Gradle names a test by its `@DisplayName`, and a row by its
 * display name alone (`[2] false`), which any parameterized method can hold.
 */
function javaQuery(owner: string, own: string, before: Code): Query | undefined {
  const [top, ...nested] = owner.split("$");
  const dot = top.lastIndexOf(".");
  const pkg = /^[^\S\n]*package\s+([\w.]+)\s*;/m.exec(before.text)?.[1] ?? "";
  if (pkg !== top.slice(0, Math.max(dot, 0))) return undefined;
  const classes = [top.slice(dot + 1), ...nested];
  const row = /\[\d+\]/.test(own);
  const named = (methods: JavaMethod[], name: string) => methods.filter((m) => m.name === name);
  /** Fewer overloads of `name`, or for a row fewer values in them. */
  const dropped = (was: JavaMethod[], now: JavaMethod[], name: string) =>
    named(now, name).length < named(was, name).length ||
    (row && fewer(totalRows(named(was, name)), totalRows(named(now, name))));
  return (old, after) => {
    const was = javaMethods(old, classes);
    const now = after ? javaMethods(after, classes) : [];
    const displayed = was.filter((m) => m.displayName === own);
    if (displayed.length) {
      // The method staying under another display name is not a deletion.
      const left = now.filter((m) => m.displayName === own || displayed.some((d) => d.name === m.name));
      return left.length < displayed.length;
    }
    if (/^\[\d+\]/.test(own)) return was.some((m) => m.parameterized && dropped(was, now, m.name));
    const matching = was.filter((m) => m.pattern?.matches(own));
    if (matching.some((m) => m.pattern?.literal)) {
      const [{ name }] = matching;
      return (
        matching.length === 1 &&
        (named(now, name).length < named(was, name).length ||
          fewer(totalRows(named(was, name)), totalRows(named(now, name))))
      );
    }
    const [, name, list] = /^([\w$]+)(?:[({](.*)[)}])?(?:\[\d+\])?$/s.exec(own) ?? [];
    if (!name) return false;
    if (list === undefined) return dropped(was, now, name);
    const types = list.split(",").map(simpleType).filter(Boolean).join();
    const overload = (methods: JavaMethod[]) => named(methods, name).filter((m) => m.types.join() === types);
    if (!overload(was).length) return false;
    // A changed parameter list alone leaves the method there.
    if (!overload(now).length) return named(now, name).length < named(was, name).length;
    return row && fewer(totalRows(overload(was)), totalRows(overload(now)));
  };
}
