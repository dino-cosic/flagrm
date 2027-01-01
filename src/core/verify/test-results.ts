/**
 * Read test counts and names from the result files a test command writes:
 * TRX (`dotnet test --logger trx`), JUnit XML (Karma, Jest, Vitest, NUnit
 * and most CI reporters) and Jest JSON (`jest --json`, Vitest's `json`
 * reporter). They are parsed with regexes over tags and attributes, or
 * JSON.parse, which is enough for these machine-written formats.
 */

import fs from "node:fs";
import path from "node:path";
import { globAbsolute } from "../scan.js";
import type { TestRunResults } from "../types.js";

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3]);
  return out;
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function empty(): TestRunResults {
  return { total: 0, passed: 0, failed: 0, skipped: 0, names: [], failedNames: [], files: [] };
}

function record(results: TestRunResults, name: string, outcome: "passed" | "failed" | "skipped"): void {
  results.total++;
  results[outcome]++;
  results.names.push(name);
  if (outcome === "failed") results.failedNames.push(name);
}

/** One `<UnitTestResult>` per executed test or data row. */
export function parseTrx(xml: string): TestRunResults {
  const results = empty();
  for (const m of xml.matchAll(/<UnitTestResult\b[^>]*>/g)) {
    const attrs = attributes(m[0]);
    const outcome = (attrs.outcome ?? "").toLowerCase();
    const kind = outcome === "passed" ? "passed" : outcome === "failed" || outcome === "error" ? "failed" : "skipped";
    record(results, attrs.testName ?? "", kind);
  }
  return results;
}

/** Joins a JUnit `classname` and test `name` (Jest's separator; test titles may contain dots). */
export const JUNIT_SEPARATOR = " › ";

/**
 * A test name short enough to read in an overview. TRX names lose their
 * namespace and data-row arguments (`Ns.JobTests.Run(sutProvider: …)` becomes
 * `JobTests.Run(…)`); a JUnit name whose class repeats the title (Jest's
 * default) is shown once. Names are only shortened for display, never compared.
 */
export function shortTestName(name: string): string {
  const sep = name.indexOf(JUNIT_SEPARATOR);
  if (sep >= 0) {
    const cls = name.slice(0, sep);
    const title = name.slice(sep + JUNIT_SEPARATOR.length);
    if (cls.endsWith(title)) return cls;
    if (title.startsWith(cls)) return title;
    return name;
  }
  const paren = name.indexOf("(");
  const qualified = paren >= 0 ? name.slice(0, paren) : name;
  return qualified.split(".").slice(-2).join(".") + (paren >= 0 ? "(…)" : "");
}

/** Short names, each once, with a count when data rows collapse into one (`Run(…) ×3`). */
export function shortTestNames(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) {
    const short = shortTestName(name);
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return [...counts].map(([short, n]) => (n > 1 ? `${short} ×${n}` : short));
}

/**
 * The name a test is compared by: a TRX data row without its arguments, since
 * AutoFixture-style attributes put random values in them on every run. JUnit
 * names are kept whole (a test title may contain parentheses).
 */
export function testKey(name: string): string {
  if (name.includes(JUNIT_SEPARATOR)) return name;
  const m = /^([\w.`+<>,[\]]+)\(.*\)$/s.exec(name);
  return m ? m[1] : name;
}

/**
 * The tests in `before` that no longer run and the ones in `after` that are new.
 * Data rows are counted per test, so dropping the OFF row of a theory still
 * shows up; among a test's rows, the ones whose exact name is gone are reported.
 */
export function diffTestNames(before: string[], after: string[]): { removed: string[]; added: string[] } {
  const onlyIn = (from: string[], other: string[]) => {
    const exact = new Set(other);
    const left = new Map<string, number>();
    for (const name of exact) left.set(testKey(name), (left.get(testKey(name)) ?? 0) + 1);
    const rows = new Map<string, string[]>();
    for (const name of new Set(from)) rows.set(testKey(name), [...(rows.get(testKey(name)) ?? []), name]);
    const out: string[] = [];
    for (const [key, names] of rows) {
      const extra = names.length - (left.get(key) ?? 0);
      if (extra > 0)
        out.push(...[...names].sort((a, b) => Number(exact.has(a)) - Number(exact.has(b))).slice(0, extra));
    }
    return out;
  };
  return { removed: onlyIn(before, after), added: onlyIn(after, before) };
}

/**
 * Failures of the baseline that stand for a whole suite (a Go package that
 * didn't compile is a failed test under its own name) and whose tests run now:
 * there are results under that name and it didn't fail itself. A test among
 * them that fails is reported as a failure of its own.
 */
export function recoveredSuites(before: TestRunResults, after: TestRunResults): Set<string> {
  const ran = new Set(
    after.names.flatMap((n) => (n.includes(JUNIT_SEPARATOR) ? [n.slice(0, n.indexOf(JUNIT_SEPARATOR))] : [])),
  );
  const failed = new Set(after.failedNames);
  return new Set(before.failedNames.filter((n) => ran.has(n) && !failed.has(n)));
}

/**
 * Split the tests failing now into the ones that already failed at the
 * baseline (`known`) and the rest (`new`). Names are compared without TRX
 * data-row arguments, counting rows per test: a theory whose OFF row failed at
 * the baseline and whose ON row fails now has a new failure.
 */
export function splitFailures(baseline: string[], now: string[]): { known: string[]; new: string[] } {
  const left = new Map<string, number>();
  for (const name of baseline) left.set(testKey(name), (left.get(testKey(name)) ?? 0) + 1);
  const out = { known: [] as string[], new: [] as string[] };
  for (const name of now) {
    const n = left.get(testKey(name)) ?? 0;
    if (n > 0) left.set(testKey(name), n - 1);
    (n > 0 ? out.known : out.new).push(name);
  }
  return out;
}

/**
 * What {@link parseJUnit} reads: the openers of comments and CDATA, the tags of
 * a test case and of its output, and the elements that fail or skip it.
 */
const JUNIT_TOKEN =
  /<!--|<!\[CDATA\[|<testcase\b([^>]*)>|<\/testcase>|<(system-out|system-err)\b([^>]*)>|<\/(system-out|system-err)\s*>|<(failure|error|skipped)\b/g;

/**
 * One `<testcase>` per test; a `<failure>`/`<error>` element fails it,
 * `<skipped>` skips it. What a test prints (comments, CDATA, `<system-out>` and
 * `<system-err>`) is no element of it.
 */
export function parseJUnit(xml: string): TestRunResults {
  const results = empty();
  // A terminator that is missing once is missing for every later opener too.
  const unterminated = new Set<string>();
  const lastClose = (name: string) => xml.lastIndexOf(`</${name}`);
  const closes = { "system-out": lastClose("system-out"), "system-err": lastClose("system-err") };
  let test: { attrs: string; found: Set<string> } | undefined;
  /** The output element the scan is inside, and the elements seen there: they count if it is never closed. */
  let output: { name: string; found: string[] } | undefined;
  const finish = () => {
    if (!test) return;
    const attrs = attributes(test.attrs);
    const name = [attrs.classname, attrs.name].filter(Boolean).join(JUNIT_SEPARATOR);
    const { found } = test;
    const failed = found.has("failure") || found.has("error");
    record(results, name, failed ? "failed" : found.has("skipped") ? "skipped" : "passed");
    test = undefined;
  };
  const token = new RegExp(JUNIT_TOKEN);
  for (let m = token.exec(xml); m; m = token.exec(xml)) {
    const [tag, testAttrs, opened, openedRest, closed, element] = m;
    if (tag === "<!--" || tag === "<![CDATA[") {
      const terminator = tag === "<!--" ? "-->" : "]]>";
      const end = unterminated.has(terminator) ? -1 : xml.indexOf(terminator, token.lastIndex);
      if (end === -1) unterminated.add(terminator);
      else token.lastIndex = end + terminator.length;
    } else if (tag === "</testcase>") {
      for (const name of output?.found ?? []) test?.found.add(name);
      output = undefined;
      finish();
    } else if (output) {
      if (closed === output.name) output = undefined;
      else if (element) output.found.push(element);
    } else if (testAttrs !== undefined) {
      if (test) continue;
      const empty = testAttrs.endsWith("/");
      test = { attrs: empty ? testAttrs.slice(0, -1) : testAttrs, found: new Set() };
      if (empty) finish();
    } else if (opened) {
      const name = opened as keyof typeof closes;
      if (!openedRest.endsWith("/") && closes[name] > m.index) output = { name, found: [] };
    } else if (element) test?.found.add(element);
  }
  return results;
}

interface JestJson {
  testResults?: Array<{
    name?: string;
    assertionResults?: Array<{ ancestorTitles?: string[]; title?: string; status?: string }>;
  }>;
}

/**
 * Jest's `--json` output (Vitest's `json` reporter writes the same shape): a
 * test is named by its `describe` titles and its own, joined like JUnit names;
 * a test outside any `describe` by its file name. Undefined when the text isn't that.
 */
export function parseJestJson(text: string): TestRunResults | undefined {
  let json: JestJson;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(json?.testResults)) return undefined;
  const results = empty();
  for (const file of json.testResults) {
    if (!file || typeof file !== "object" || !Array.isArray(file.assertionResults ?? [])) return undefined;
    for (const test of file.assertionResults ?? []) {
      if (!test || typeof test !== "object") return undefined;
      const owners = test.ancestorTitles?.length ? test.ancestorTitles : file.name ? [path.basename(file.name)] : [];
      const status = test.status ?? "";
      record(
        results,
        [...owners, test.title ?? ""].join(JUNIT_SEPARATOR),
        status === "passed" ? "passed" : status === "failed" ? "failed" : "skipped",
      );
    }
  }
  return results;
}

/** What may stand before a document's root element (unterminated: to the end), or the root's name. */
const PROLOG_OR_ROOT = /<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<![^>]*(?:>|$)|<([A-Za-z_][\w.:-]*)/g;

/** The name of an XML document's root element. */
function rootElement(xml: string): string | undefined {
  for (const m of xml.matchAll(PROLOG_OR_ROOT)) if (m[1]) return m[1];
  return undefined;
}

/**
 * One result file by its content: TRX, Jest JSON or JUnit XML. Undefined when
 * it can't be read as any, or the XML document isn't complete (still being written).
 */
function parseResultFile(text: string): TestRunResults | undefined {
  if (/^\s*\{/.test(text)) return parseJestJson(text);
  const root = rootElement(text);
  if (root === "TestRun") return /<\/TestRun>\s*$/.test(text) ? parseTrx(text) : undefined;
  if (root !== "testsuites" && root !== "testsuite") return undefined;
  return /(?:<\/testsuites?>|<testsuites?\b[^>]*\/>)\s*$/.test(text) ? parseJUnit(text) : undefined;
}

/** Whether results name every test that ran (read from result files), not only the failing ones a log names. */
export function hasTestNames(results: TestRunResults | undefined): results is TestRunResults {
  return results !== undefined && results.source !== "log";
}

/** Result files earlier runs read, with their modification time then: a file rewritten since is new data. */
export type ClaimedResults = Map<string, number>;

/**
 * Merge every result file matching `pattern` (an absolute path or glob)
 * modified at or after `since` — test runners keep older result files around.
 * Files in `claimed` that haven't changed since are skipped: another
 * project's run just wrote them, and an overlapping pattern
 * (`./**\/TestResults/*.trx`) would count them twice. The files read are
 * added to `claimed`. Undefined when no such file exists or none can be read.
 */
export function collectTestResults(
  pattern: string,
  since: number,
  claimed: ClaimedResults = new Map(),
): TestRunResults | undefined {
  // Filesystem timestamps can be coarser than Date.now().
  const cutoff = since - 2000;
  const files = globAbsolute(pattern)
    .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
    .filter(({ file, mtime }) => mtime >= cutoff && claimed.get(file) !== mtime)
    .sort((a, b) => a.file.localeCompare(b.file));
  for (const { file, mtime } of files) claimed.set(file, mtime);
  if (files.length === 0) return undefined;
  const merged = empty();
  for (const { file } of files) {
    // A file that is still being written, or isn't a result file, is skipped rather than failing the run.
    const parsed = parseResultFile(fs.readFileSync(file, "utf8"));
    if (!parsed) continue;
    merged.total += parsed.total;
    merged.passed += parsed.passed;
    merged.failed += parsed.failed;
    merged.skipped += parsed.skipped;
    merged.names.push(...parsed.names);
    merged.failedNames.push(...parsed.failedNames);
    merged.files.push(file);
  }
  return merged.files.length ? merged : undefined;
}
