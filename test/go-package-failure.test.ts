import { describe, expect, it } from "vitest";
import { goAdapter } from "../src/adapters/go/index.js";
import { compareTests } from "../src/core/verify/commands.js";
import { parseTestLog } from "../src/core/verify/log-results.js";

// A package that fails as a whole is recorded as a failed test named after it (`go doc test2json`).

const PKG = "example.com/shop/order";
const event = (Action: string, Test?: string) => JSON.stringify({ Action, Package: PKG, Test });
const results = (...lines: string[]) => parseTestLog(lines.join("\n"));
const broken = () => results(event("start"), event("fail"));
const test = (name: string, outcome: string) => [event("run", name), event(outcome, name)];

function compare(now: ReturnType<typeof results>) {
  const run = { project: "shop", check: "test", command: "go test -json ./...", durationMs: 0 };
  const v = {
    root: "/nowhere",
    projects: [{ adapter: goAdapter, ctx: { name: "shop", root: "/nowhere" } }],
    runs: [{ ...run, exitCode: 0, results: now }],
    baseline: { git: { sha: null }, names: [], checks: [{ ...run, exitCode: 1, results: broken() }] },
    originalConfigChanges: [],
  } as unknown as Parameters<typeof compareTests>[0];
  return compareTests(v)[0];
}

describe("a package that failed as a whole at the baseline", () => {
  it("is explained once its tests run and pass", () => {
    const c = compare(results(event("start"), ...test("TestA", "pass"), event("pass")));
    expect(c.removed).toEqual([]);
    expect(c.unexplained).toEqual([]);
  });

  it.each([
    ["has no results now", undefined],
    ["has a failing test now", results(event("start"), ...test("TestA", "fail"), event("fail"))],
  ])("stays unexplained when it %s", (_name, now) => {
    const other = JSON.stringify({ Action: "pass", Package: "example.com/shop/cart", Test: "TestB" });
    const c = compare(now ?? results(other));
    expect(c.unexplained).toEqual([PKG]);
  });
});
