import { describe, expect, it } from "vitest";
import { genericAdapter } from "../src/adapters/generic/index.js";
import { goAdapter } from "../src/adapters/go/index.js";
import type { CheckRun } from "../src/core/types.js";
import { compareTests, testsCheck } from "../src/core/verify/commands.js";
import { parseTestLog } from "../src/core/verify/log-results.js";

// A package that fails as a whole is recorded as a failed test named after it (`go doc test2json`).

const PKG = "example.com/shop/order";
const event = (Action: string, Test?: string) => JSON.stringify({ Action, Package: PKG, Test });
const results = (...lines: string[]) => parseTestLog(lines.join("\n"));
const broken = () => results(event("start"), event("fail"));
const test = (name: string, outcome: string) => [event("run", name), event(outcome, name)];

function compare(
  now: ReturnType<typeof results>,
  adapter = goAdapter,
  before = broken(),
  extra: Partial<CheckRun> = {},
) {
  const run = { project: "shop", check: "test", command: "go test -json ./...", durationMs: 0 };
  const v = {
    root: "/nowhere",
    projects: [{ adapter, ctx: { name: "shop", root: "/nowhere", project: {} } }],
    runs: [{ ...run, exitCode: now?.failed ? 1 : 0, results: now, ...extra }],
    baseline: { git: { sha: null }, names: [], checks: [{ ...run, exitCode: 1, results: before }] },
    originalConfigChanges: [],
    configChanges: [],
  } as unknown as Parameters<typeof compareTests>[0];
  const comparisons = compareTests(v);
  return { ...comparisons[0], check: () => testsCheck(v, comparisons) };
}

describe("a package that failed as a whole at the baseline", () => {
  it("is explained once its tests run and pass", () => {
    const c = compare(results(event("start"), ...test("TestA", "pass"), event("pass")));
    expect(c.removed).toEqual([]);
    expect(c.unexplained).toEqual([]);
  });

  it("is explained on any adapter that reads the events", () => {
    const c = compare(results(event("start"), ...test("TestA", "pass"), event("pass")), genericAdapter);
    expect(c.unexplained).toEqual([]);
  });

  it.each([
    ["TRX", "Shop.Tests.Cart", "Shop.Tests.CartTotal › adds"],
    ["TRX method", "Shop.Tests.Cart", "Shop.Tests.Cart.Total"],
    ["JUnit", "shop.Cart › adds", "shop.Cart › adds › twice"],
  ])("does not swallow a %s test that only looks like a prefix of another", (_kind, lost, other) => {
    const files = (names: string[], failedNames: string[]) => ({
      total: names.length,
      passed: names.length - failedNames.length,
      failed: failedNames.length,
      skipped: 0,
      names,
      failedNames,
      files: [],
    });
    const c = compare(files([other], []), genericAdapter, files([lost], [lost]));
    expect(c.removed).toContain(lost);
  });

  it("is explained when its tests run and one of them fails", () => {
    const c = compare(results(event("start"), ...test("TestA", "fail"), event("fail")));
    expect(c.unexplained).toEqual([]);
    expect(c.newFailures).toEqual([`${PKG} › TestA`]);
    const check = c.check();
    expect(check.status).toBe("fail");
    const messages = check.findings.map((f) => f.message);
    expect(messages).toContain(`new failure: ${PKG} › TestA`);
    expect(messages.join()).not.toContain("no longer runs");
  });

  it("is a known failure when it fails as a whole again, after its tests", () => {
    // TestMain: every test passes, then the package fails.
    const c = compare(results(event("start"), ...test("TestA", "pass"), event("fail")));
    expect(c.removed).toEqual([]);
    expect(c.knownFailures).toEqual([PKG]);
  });

  it.each([["has no results now", undefined]])("stays unexplained when it %s", (_name, now) => {
    const other = JSON.stringify({ Action: "pass", Package: "example.com/shop/cart", Test: "TestB" });
    const c = compare(now ?? results(other));
    expect(c.unexplained).toEqual([PKG]);
  });
});

describe("a go test -json run that is cut off", () => {
  const known = () => results(event("start"), ...test("TestKnown", "fail"), event("fail"));

  it.each([
    ["by the timeout", "timed out after 1s", [...test("TestKnown", "fail"), event("run", "TestSlow")]],
    ["by the timeout, with only the known failure seen", "timed out after 1s", test("TestKnown", "fail")],
    ["without flagrm noticing", undefined, [...test("TestKnown", "fail"), event("run", "TestSlow")]],
  ])("fails %s, beside a known failure", (_how, interrupted, lines) => {
    const c = compare(results(event("start"), ...lines), goAdapter, known(), { interrupted });
    expect(c.check().status).toBe("fail");
  });

  const run = (extra: Partial<CheckRun>) =>
    compare(results(event("start"), ...test("TestKnown", "fail"), event("fail")), goAdapter, known(), extra).check();

  it("only warns beside a known failure when the log names a new setup problem", () => {
    const check = run({ failure: { kind: "environment", message: "Docker isn't running" } });
    expect(check.status).toBe("warn");
  });

  it.each([126, 127])("fails when the shell exits %d", (exitCode) => {
    expect(run({ exitCode }).status).toBe("fail");
  });
});
