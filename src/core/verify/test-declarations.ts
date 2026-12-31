/**
 * Whether an edit removed a Go, Java or Python test, or one of its rows, from
 * the test's declaration. Result names such as `TestPrice/off` or
 * `test_price[False]` never occur in the code, so they are read against the
 * declaration, in a file that belongs to the test: otherwise an unrelated
 * deletion could excuse a lost test.
 */

import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import {
  commentSyntax,
  computeLexicalMask,
  escapeRegExp,
  isTestPath,
  LEX_CODE,
  LEX_COMMENT,
  LEX_STRING,
} from "../scan.js";
import { matchBracket } from "../text-utils.js";
import type { ChangedTestFile } from "./removed-tests.js";

export interface TestLocation {
  /** Config root; `ChangedTestFile.rel` is relative to it. */
  root: string;
  /** The test command's directory. */
  projectRoot: string;
  /** The changed test files: with the ones the diff deleted, they tell what there was at the baseline. */
  changed: ChangedTestFile[];
}

/** A test as one declaration holds it: whether it is there, and how many rows of it the declaration lists. */
interface Declared {
  /** Undefined when the rows live elsewhere and can't be counted. */
  rows?: number;
}

/** The declarations a result name can stand for, read from one version of a file. */
type Lookup = (code: Code) => Map<string, Declared>;

interface Code {
  text: string;
  /** LEX_* classes. */
  mask: Uint8Array;
  /** 1 where the character is code, for {@link matchBracket}. */
  code: Uint8Array;
}

interface Query {
  find: Lookup;
  /** Whether the name is a row, so fewer rows count as its deletion. */
  row: boolean;
}

/** Whether `file`, a changed `.go`, `.java` or `.py` test file, stopped declaring the test or row named `name`. */
export function removedDeclaration(owner: string, own: string, file: ChangedTestFile, location: TestLocation): boolean {
  const before = lex(file.rel, file.before);
  const query = file.rel.endsWith(".go")
    ? goQuery(owner, own, file.rel, location)
    : file.rel.endsWith(".py")
      ? pythonQuery(owner, own, file.rel, before, location)
      : javaQuery(owner, own, before);
  if (!query) return false;
  const was = query.find(before);
  const now = file.now === undefined ? new Map<string, Declared>() : query.find(lex(file.rel, file.now));
  for (const [key, declared] of was) {
    const after = now.get(key);
    if (!after) return true;
    if (query.row && declared.rows !== undefined && after.rows !== undefined && after.rows < declared.rows) return true;
  }
  return false;
}

function lex(file: string, text: string): Code {
  const lf = text.replace(/\r\n/g, "\n");
  const mask = computeLexicalMask(lf, commentSyntax(file) ?? "slash");
  return { text: lf, mask, code: mask.map((c) => (c === LEX_CODE ? 1 : 0)) };
}

const one = (declared: Declared | undefined): Map<string, Declared> => new Map(declared ? [["", declared]] : []);

/** The content between a bracket at `open` and its match, or undefined when unbalanced. */
function inside({ text, code }: Code, open: number): { from: number; to: number } | undefined {
  const pair = text[open] === "(" ? ")" : text[open] === "[" ? "]" : "}";
  const close = matchBracket(text, code, open, text[open], pair);
  return close === -1 ? undefined : { from: open + 1, to: close };
}

/** The parts of [from, to) between top-level commas, without comments; empty ones left out. */
function split({ text, mask, code }: Code, from: number, to: number): string[] {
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
    if (mask[i] !== LEX_COMMENT) part += text[i];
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

/** The directories of a module's own packages that have tests, or had them before the diff deleted some. */
function goTestDirs(module: string, { root, changed }: TestLocation): string[] {
  const find = (pattern: string) =>
    globSync(pattern, {
      cwd: module,
      expandDirectories: false,
      ignore: ["**/vendor/**", "**/testdata/**", "**/node_modules/**"],
    }).map((file) => path.dirname(path.join(module, file)));
  const nested = find("*/**/go.mod");
  const now = find("**/*_test.go").filter((dir) => !nested.some((n) => dir === n || dir.startsWith(`${n}${path.sep}`)));
  const deleted = changed
    .filter((f) => f.now === undefined && f.rel.endsWith("_test.go") && !/(?:^|\/)(?:vendor|testdata)\//.test(f.rel))
    .map((f) => path.dirname(path.join(root, f.rel)))
    .filter((dir) => goModule(dir)?.root === module);
  return [...now, ...deleted];
}

/**
 * Whether a result's classname names the package in `dir`. Some reporters
 * write less than the import path: the last element (`cart`) or the path below
 * the module (`internal/cart`, `.` for its root). Such a name only counts when
 * no other package with tests ends with it too.
 */
function namesGoPackage(owner: string, dir: string, location: TestLocation): boolean {
  const module = goModule(dir);
  if (!module) return false;
  const importPath = (of: string) => [module.name, ...path.relative(module.root, of).split(path.sep)].join("/");
  const pkg = dir === module.root ? module.name : importPath(dir);
  if (owner === module.name || owner.startsWith(`${module.name}/`)) return owner === pkg;
  if (owner === ".") return dir === module.root;
  const ends = (p: string) => p === owner || p.endsWith(`/${owner}`);
  return (
    ends(pkg) &&
    goTestDirs(module.root, location).every(
      (other) => other === dir || !ends(other === module.root ? module.name : importPath(other)),
    )
  );
}

/** `TestPrice` or `TestPrice/off`: the function, and the string literals in it that spell the subtest. */
function goQuery(owner: string, own: string, rel: string, location: TestLocation): Query | undefined {
  if (!namesGoPackage(owner, path.dirname(path.join(location.root, rel)), location)) return undefined;
  const segments = own.split("/");
  // Go numbers a repeated subtest name (`off#01`).
  const row = segments.length > 1 ? segments[segments.length - 1].replace(/#\d+$/, "") : undefined;
  return {
    row: row !== undefined,
    find: (file) => {
      const { text, mask, code } = file;
      for (const m of text.matchAll(new RegExp(`\\bfunc\\s+${escapeRegExp(segments[0])}\\s*\\(`, "g"))) {
        if (!code[m.index]) continue;
        const params = inside(file, m.index + m[0].length - 1);
        const open = params ? text.indexOf("{", params.to) : -1;
        const body = open === -1 ? undefined : inside(file, open);
        if (!body) continue;
        const rows = [...text.slice(body.from, body.to).matchAll(/(["`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].filter(
          (s) => mask[body.from + s.index] === LEX_STRING && s[2].replace(/\s/g, "_") === row,
        ).length;
        return one({ rows });
      }
      return one(undefined);
    },
  };
}

// --- Python --------------------------------------------------------------------

/** A statement up to the line end outside brackets and strings. */
interface Line {
  from: number;
  to: number;
  indent: number;
  text: string;
}

function logicalLines({ text, mask, code }: Code): Line[] {
  const out: Line[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= text.length; i++) {
    if (code[i] && "([{".includes(text[i])) depth++;
    else if (code[i] && ")]}".includes(text[i])) depth--;
    if (i < text.length && !(text[i] === "\n" && depth <= 0 && mask[i] !== LEX_STRING)) continue;
    const line = text.slice(from, i);
    const indent = line.length - line.trimStart().length;
    const start = from + indent;
    if (line.trim() && mask[start] !== LEX_COMMENT) out.push({ from: start, to: i, indent, text: line.trim() });
    from = i + 1;
  }
  return out;
}

/** The lines below `lines[at]` that are indented deeper. */
function block(lines: Line[], at: number): Line[] {
  let end = at + 1;
  while (end < lines.length && lines[end].indent > lines[at].indent) end++;
  return lines.slice(at + 1, end);
}

/** How many values the `parametrize` decorators above a test list; undefined when a list isn't literal. */
function parametrizeRows(file: Code, decorators: Line[]): number | undefined {
  let rows = 0;
  for (const line of decorators) {
    const call = /^@[\w.]*\bparametrize\s*\(/.exec(line.text);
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

/** The modules of the project's Python test files, those the diff deleted included. */
function pythonTestModules(location: TestLocation): string[][] {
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
}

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
  const others = () => pythonTestModules(location).filter((m) => m.join(".") !== module.join("."));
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
  const declaresClass = (cls: string) => new RegExp(`^\\s*class\\s+${escapeRegExp(cls)}\\b`, "m").test(before.text);
  while (segments.length && declaresClass(segments[segments.length - 1])) classes.unshift(segments.pop() as string);
  if (!namesPythonModule(segments, path.join(location.root, rel), location)) return undefined;
  const name = own.replace(/\[.*\]$/s, "");
  return {
    row: name !== own,
    find: (file) => {
      let lines = logicalLines(file);
      for (const cls of classes) {
        const at = lines.findIndex((l) => new RegExp(`^class\\s+${escapeRegExp(cls)}\\b`).test(l.text));
        if (at === -1) return one(undefined);
        lines = block(lines, at);
      }
      const level = lines.length ? Math.min(...lines.map((l) => l.indent)) : 0;
      const def = new RegExp(`^(?:async\\s+)?def\\s+${escapeRegExp(name)}\\s*\\(`);
      const at = lines.findIndex((l) => l.indent === level && def.test(l.text));
      if (at === -1) return one(undefined);
      let first = at;
      while (first > 0 && lines[first - 1].indent === level && lines[first - 1].text.startsWith("@")) first--;
      return one({ rows: parametrizeRows(file, lines.slice(first, at)) });
    },
  };
}

// --- Java ----------------------------------------------------------------------

interface JavaMethod {
  name: string;
  /** Its annotations and modifiers. */
  head: { from: number; to: number };
}

/** The methods with a body that `cls` (`CartTest`, then its nested classes) declares itself. */
function javaMethods(file: Code, classes: string[]): JavaMethod[] {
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
      // A member's body: a method when a parameter list precedes it, and skipped either way.
      const signature = /(?<![\w$.@])([\w$]+)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*(?:throws\b[^{;()]*)?$/.exec(
        text.slice(head, i),
      );
      if (signature) out.push({ name: signature[1], head: { from: head, to: head + signature.index } });
      const body = inside(file, i);
      if (!body) break;
      i = body.to;
      head = i + 1;
    }
  }
  return out;
}

const SOURCE_VALUES: Record<string, number> = { NullSource: 1, EmptySource: 1, NullAndEmptySource: 2 };

/** How many values the source annotations of a method list; undefined when some live elsewhere. */
function javaRows(file: Code, { from, to }: { from: number; to: number }): number | undefined {
  let rows = 0;
  for (const m of file.text.slice(from, to).matchAll(/@(?:\w+\.)*(\w+)(\s*\()?/g)) {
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

/**
 * `shop.CartTest$Off` + `price(boolean)[2]`, `price{boolean}[2]` or
 * `placesOrder()`; Gradle names a row by its display name alone (`[2] false`),
 * which any parameterized method of the class can hold.
 */
function javaQuery(owner: string, own: string, before: Code): Query | undefined {
  const [top, ...nested] = owner.split("$");
  const dot = top.lastIndexOf(".");
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(before.text)?.[1] ?? "";
  if (pkg !== top.slice(0, Math.max(dot, 0))) return undefined;
  const classes = [top.slice(dot + 1), ...nested];
  const displayName = /^\[\d+\]/.test(own);
  const method = /^[\w$]+/.exec(own)?.[0];
  if (!displayName && !method) return undefined;
  return {
    row: /\[\d+\]/.test(own),
    find: (file) =>
      new Map(
        javaMethods(file, classes)
          .filter((m) =>
            displayName
              ? /@(?:\w+\.)*ParameterizedTest\b/.test(file.text.slice(m.head.from, m.head.to))
              : m.name === method,
          )
          .map((m) => [m.name, { rows: javaRows(file, m.head) }]),
      ),
  };
}
