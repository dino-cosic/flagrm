/**
 * Test results from a test command's log, for a run without result files:
 * the failing tests' names and the summary counts the common runners print
 * (Karma, Jest, Vitest, `dotnet test`; Go and pytest failures without
 * counts). Passing tests aren't in these logs, so only failing ones are named.
 * `go test -json` is the exception: its events name every test.
 */

import { goEvent, isBrokenEvent } from "../go-test-json.js";
import type { TestRunResults } from "../types.js";
import { JUNIT_SEPARATOR } from "./test-results.js";

interface Counts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

const vitestName = (name: string) => name.split(" > ").join(JUNIT_SEPARATOR);

/** A failing test's name in one log line, per runner. */
const FAILED: Array<[RegExp, (m: RegExpExecArray) => string | undefined]> = [
  // Karma: `Chrome Headless 120.0.0.0 (Mac OS 10.15.7) CheckoutComponent places the order FAILED`
  [/^\S.*? \d[\d.]* \((?:Mac OS|Linux|Windows|Ubuntu)[^)]*\) (.+?) FAILED$/, (m) => m[1]],
  // Jest: `● CheckoutComponent › places the order`; its notices (`● Console`, `● Multiple configurations found:`) aren't tests
  [/^● (.+)$/, (m) => (/^(?:Test suite failed to run|Console)$|:$/.test(m[1]) ? undefined : m[1])],
  // Vitest: `FAIL  src/a.spec.ts > Suite > title` (optionally after a `|project|` tag) and `× Suite > title 12ms`
  [/^FAIL\s+(?:\|[^|]+\|\s+)?\S+ > (.+)$/, (m) => vitestName(m[1])],
  [/^[×✗] (.+ > .+?)(?: \d+ms)?$/, (m) => vitestName(m[1])],
  // dotnet test: `Failed Shop.Tests.CheckoutTests.Quote(express: False) [12 ms]`
  [/^Failed (\S.*?) \[(?:< ?)?[\d.,]+ (?:ms|s|m)\]$/, (m) => m[1]],
  // go test: `--- FAIL: TestX (0.00s)`
  [/^--- FAIL: (\S+)/, (m) => m[1]],
  // pytest: `FAILED tests/test_a.py::test_x - AssertionError`
  [/^FAILED (\S+::\S+)/, (m) => m[1]],
];

function count(parts: string, word: string): number {
  return Number(new RegExp(`(\\d+) ${word}`).exec(parts)?.[1] ?? 0);
}

/**
 * The summary counts in one log line; `sum` for runners that print one
 * summary per test project, `browser` for Karma's one summary per browser.
 */
function summary(line: string): { counts: Counts; sum?: boolean; browser?: string } | undefined {
  // Karma, possibly several `\r`-separated progress updates: the last one counts.
  const karma = [
    ...line.matchAll(
      /(?:^|\r)\s*(?:(\S[^\r]*?):\s+)?Executed (\d+) of (\d+)(?: \((\d+) FAILED\))?(?: \(skipped (\d+)\))?/g,
    ),
  ].pop();
  if (karma) {
    const failed = Number(karma[4] ?? 0);
    return {
      counts: { total: Number(karma[3]), passed: Number(karma[2]) - failed, failed, skipped: Number(karma[5] ?? 0) },
      browser: karma[1] ?? "",
    };
  }
  const jest = /^Tests:\s+(.*?)(\d+) total/.exec(line);
  if (jest) {
    return {
      counts: {
        total: Number(jest[2]),
        passed: count(jest[1], "passed"),
        failed: count(jest[1], "failed"),
        skipped: count(jest[1], "skipped") + count(jest[1], "todo"),
      },
    };
  }
  const vitest = /^Tests\s+(.+)\((\d+)\)$/.exec(line);
  if (vitest) {
    return {
      counts: {
        total: Number(vitest[2]),
        passed: count(vitest[1], "passed"),
        failed: count(vitest[1], "failed"),
        skipped: count(vitest[1], "skipped") + count(vitest[1], "todo"),
      },
    };
  }
  const dotnet = /^(?:Failed|Passed)!\s+-\s+Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+), Total:\s+(\d+)/.exec(
    line,
  );
  if (dotnet) {
    return {
      counts: {
        failed: Number(dotnet[1]),
        passed: Number(dotnet[2]),
        skipped: Number(dotnet[3]),
        total: Number(dotnet[4]),
      },
      sum: true,
    };
  }
  return undefined;
}

const add = (a: Counts, b: Counts): Counts => ({
  total: a.total + b.total,
  passed: a.passed + b.passed,
  failed: a.failed + b.failed,
  skipped: a.skipped + b.skipped,
});

export function parseTestLog(text: string): TestRunResults | undefined {
  return parseGoTestJson(text) ?? parseRunnerLog(text);
}

type Outcome = "passed" | "failed" | "skipped";

/** A package or `-failfast` run that didn't compile, as printed outside the events before Go 1.24. */
const GO_NOT_BUILT = /^FAIL\s+(\S+) \[(?:build|setup) failed\]$/;

const GO_OUTCOMES: Record<string, Outcome> = { pass: "passed", bench: "passed", fail: "failed", skip: "skipped" };

/**
 * Every test of a `go test -json` log, named by package and test. A package
 * that fails without a failing test (it doesn't compile, panics or fails in
 * `TestMain`), or that never got a result, is a failed test named after it.
 */
export function parseGoTestJson(text: string): TestRunResults | undefined {
  const tests: Array<{ pkg: string; test: string; outcome?: Outcome }> = [];
  const failedPackages = new Set<string>();
  /** Packages that started and have no result yet. */
  const pending = new Set<string>();
  const done = new Set<string>();
  /** A package's tests since its last result, by name; the latest run of each. */
  const running = new Map<string, Map<string, (typeof tests)[number]>>();
  const other: string[] = [];
  let events = false;

  const finish = (pkg: string, outcome: Outcome | "cut off") => {
    const own = [...(running.get(pkg)?.values() ?? [])];
    // A test that never finished didn't pass; in a package that passed it is a benchmark.
    if (outcome === "failed" || outcome === "cut off") for (const t of own) t.outcome ??= "failed";
    if (outcome === "cut off" || (outcome === "failed" && !own.some((t) => t.outcome === "failed"))) {
      failedPackages.add(pkg);
    }
    running.delete(pkg);
    pending.delete(pkg);
    done.add(pkg);
  };

  for (const line of text.split(/\r?\n/)) {
    const event = goEvent(line);
    if (!event) {
      if (!isBrokenEvent(line)) other.push(line);
      continue;
    }
    const { Package: pkg, Test: test, Action } = event;
    if (!pkg) continue;
    events = true;
    if (Action === "start" || Action === "run" || !done.has(pkg)) pending.add(pkg);
    const outcome = GO_OUTCOMES[Action];
    if (!test) {
      if (outcome) finish(pkg, outcome);
      continue;
    }
    const own = running.get(pkg) ?? new Map();
    running.set(pkg, own);
    let record = own.get(test);
    // `-count` runs a test again.
    if (!record || Action === "run") {
      record = { pkg, test };
      tests.push(record);
      own.set(test, record);
    }
    if (outcome) record.outcome = outcome;
  }
  if (!events) return undefined;

  const notBuilt = other.map((line) => GO_NOT_BUILT.exec(line)?.[1]).filter((pkg) => pkg !== undefined);
  for (const pkg of notBuilt) finish(pkg, "failed");
  for (const pkg of [...pending]) finish(pkg, "cut off");

  const results = [
    ...tests.flatMap((t) => (t.outcome ? [{ name: `${t.pkg}${JUNIT_SEPARATOR}${t.test}`, outcome: t.outcome }] : [])),
    ...[...failedPackages].map((name) => ({ name, outcome: "failed" as const })),
  ];
  const count = (outcome: Outcome) => results.filter((r) => r.outcome === outcome).length;
  // Another command of the same log (`go test -json ./... && npm test`) is read as it would be alone.
  const rest = parseRunnerLog(other.join("\n"));
  return {
    total: results.length + (rest?.total ?? 0),
    passed: count("passed") + (rest?.passed ?? 0),
    failed: count("failed") + (rest?.failed ?? 0),
    skipped: count("skipped") + (rest?.skipped ?? 0),
    names: [...results.map((r) => r.name), ...(rest?.names ?? [])],
    failedNames: [...results.filter((r) => r.outcome === "failed").map((r) => r.name), ...(rest?.failedNames ?? [])],
    files: [],
  };
}

function parseRunnerLog(text: string): TestRunResults | undefined {
  const failed = new Set<string>();
  let counts: Counts | undefined;
  const browsers = new Map<string, Counts>();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colors
  for (const raw of text.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    const found = summary(line);
    if (found?.browser !== undefined) {
      // Several browsers each run every test: the last summary per browser counts, summed over browsers.
      browsers.set(found.browser, found.counts);
      counts = [...browsers.values()].reduce(add);
    } else if (found) {
      counts = found.sum && counts ? add(counts, found.counts) : found.counts;
    }
    // Karma's progress updates share a line through `\r`: names are looked for in each part.
    for (const part of line.split("\r")) {
      for (const [pattern, name] of FAILED) {
        const m = pattern.exec(part.trim());
        const found = m && name(m);
        if (found) {
          failed.add(found);
          break;
        }
      }
    }
  }
  if (!counts && failed.size === 0) return undefined;
  const names = [...failed];
  return {
    total: counts?.total ?? 0,
    passed: counts?.passed ?? 0,
    failed: counts?.failed ?? names.length,
    skipped: counts?.skipped ?? 0,
    names,
    failedNames: [...names],
    files: [],
    source: "log",
  };
}
