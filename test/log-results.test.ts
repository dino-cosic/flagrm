import { describe, expect, it } from "vitest";
import { parseTestLog } from "../src/core/verify/log-results.js";

const result = (text: string) => {
  const r = parseTestLog(text);
  return r && { total: r.total, passed: r.passed, failed: r.failed, skipped: r.skipped, names: r.failedNames };
};

describe("parseTestLog", () => {
  it("reads Karma, keeping the last progress count of a \\r-updated line", () => {
    const log = [
      "Chrome Headless 120.0.0.0 (Mac OS 10.15.7) CheckoutComponent places the order FAILED",
      "\tError: Expected false to be true.",
      "Chrome Headless 120.0.0.0 (Mac OS 10.15.7): Executed 1 of 5 (1 FAILED)\rChrome Headless 120.0.0.0 (Mac OS 10.15.7): Executed 4 of 5 (1 FAILED) (skipped 1) (0.2 secs / 0.1 secs)",
      "TOTAL: 1 FAILED, 3 SUCCESS",
    ].join("\n");
    expect(result(log)).toEqual({
      total: 5,
      passed: 3,
      failed: 1,
      skipped: 1,
      names: ["CheckoutComponent places the order"],
    });
  });

  it("sums Karma's last summary per browser", () => {
    const log = [
      "Chrome Headless 120.0.0.0 (Mac OS 10.15.7): Executed 3 of 3 (1 FAILED) (0.1 secs / 0.1 secs)",
      "Firefox 121.0 (Mac OS 10.15): Executed 2 of 3\rFirefox 121.0 (Mac OS 10.15): Executed 3 of 3 (0.1 secs / 0.1 secs)",
      "TOTAL: 1 FAILED, 5 SUCCESS",
    ].join("\n");
    expect(result(log)).toMatchObject({ total: 6, passed: 5, failed: 1, skipped: 0 });
  });

  it("doesn't take Jest notices for failing tests", () => {
    const log = ["  ● Multiple configurations found:", "  ● A › b", "Tests:       1 failed, 1 total"].join("\n");
    expect(result(log)?.names).toEqual(["A › b"]);
  });

  it("reads Jest, ignoring suites that failed to run and console blocks", () => {
    const log = [
      "  ● CheckoutComponent › submit › places the order",
      "  ● Test suite failed to run",
      "  ● Console",
      "Tests:       1 failed, 1 skipped, 3 passed, 5 total",
    ].join("\n");
    expect(result(log)).toEqual({
      total: 5,
      passed: 3,
      failed: 1,
      skipped: 1,
      names: ["CheckoutComponent › submit › places the order"],
    });
  });

  it("reads Vitest, once per test though FAIL and × both name it", () => {
    const log = [
      "   × CheckoutComponent > places the order 12ms",
      " FAIL  src/app/checkout.spec.ts > CheckoutComponent > places the order",
      " FAIL  |chromium| src/b.spec.ts > Other > breaks",
      "      Tests  2 failed | 3 passed | 1 skipped (6)",
    ].join("\n");
    expect(result(log)).toEqual({
      total: 6,
      passed: 3,
      failed: 2,
      skipped: 1,
      names: ["CheckoutComponent › places the order", "Other › breaks"],
    });
  });

  it("reads dotnet test, summing the summaries of several test projects", () => {
    const log = [
      "  Failed Shop.Tests.CheckoutTests.Quote(express: False, expected: 5) [12 ms]",
      "Failed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3, Duration: 1 s - Shop.Tests.dll (net8.0)",
      "Passed!  - Failed:     0, Passed:     4, Skipped:     1, Total:     5, Duration: 1 s - Other.Tests.dll (net8.0)",
    ].join("\n");
    expect(result(log)).toEqual({
      total: 8,
      passed: 6,
      failed: 1,
      skipped: 1,
      names: ["Shop.Tests.CheckoutTests.Quote(express: False, expected: 5)"],
    });
  });

  it("reads Go and pytest failures without counts", () => {
    expect(result("--- FAIL: TestCheckout (0.00s)\nFAILED tests/test_cart.py::test_total - AssertionError")).toEqual({
      total: 0,
      passed: 0,
      failed: 2,
      skipped: 0,
      names: ["TestCheckout", "tests/test_cart.py::test_total"],
    });
  });

  it("strips ANSI colors and marks the source", () => {
    const r = parseTestLog("\u001b[31m  ● A › b\u001b[39m\nTests:       1 failed, 1 total");
    expect(r?.failedNames).toEqual(["A › b"]);
    expect(r?.names).toEqual(["A › b"]);
    expect(r?.source).toBe("log");
    expect(r?.files).toEqual([]);
  });

  it("takes a test titled ...Warning for a failing test", () => {
    expect(parseTestLog("  ● Cart › shows low-stock Warning")?.failedNames).toEqual(["Cart › shows low-stock Warning"]);
  });

  it("is undefined for a log without test output", () => {
    expect(parseTestLog("error TS2304: Cannot find name 'x'.\nnpm ERR! Test failed.")).toBeUndefined();
  });

  it.each([
    "× Build failed in 12ms",
    "✗ Build failed in 1.2s",
    "Failed to load config [foo]",
    "Step 3 (docker) build FAILED",
    "● Validation Warning:",
    "● Deprecation Warning:",
  ])("does not take %j for a failing test", (line) => {
    expect(parseTestLog(line)).toBeUndefined();
  });
});

// Samples follow pkg.go.dev/cmd/test2json (TestEvent, `attr`, `FailedBuild`), pkg.go.dev/cmd/go and the
// Go 1.24 release notes, not a real run. The build events are known only from a summary of those
// pages: unverified until CI's toolchains job runs real Go.
const event = (Action: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ Time: "2026-12-01T10:00:00.1Z", Action, ...fields });
const out = (Package: string, Output: string, Test?: string) => event("output", { Package, Test, Output });
const done = (Action: "pass" | "fail" | "skip", Package: string, Test?: string) =>
  event(Action, { Package, Test, Elapsed: 0.01 });
const run = (Package: string, Test: string) => event("run", { Package, Test });
const test = (Package: string, Test: string, outcome: "pass" | "fail" | "skip") => [
  run(Package, Test),
  out(Package, `=== RUN   ${Test}\n`, Test),
  done(outcome, Package, Test),
];
const go = (...lines: Array<string | string[]>) => `$ go test -json ./...\n${lines.flat().join("\n")}\n`;

const CART = "example.com/shop/cart";
const ORDER = "example.com/shop/order";
const named = (pkg: string, name: string) => `${pkg} › ${name}`;

/** A package that doesn't compile, as Go 1.24 and later report it. */
const brokenSince124 = [
  JSON.stringify({
    ImportPath: `${ORDER} [${ORDER}.test]`,
    Action: "build-output",
    Output: `# ${ORDER} [${ORDER}.test]\n`,
  }),
  JSON.stringify({
    ImportPath: `${ORDER} [${ORDER}.test]`,
    Action: "build-output",
    Output: "order/order.go:3:2: undefined: X\n",
  }),
  JSON.stringify({ ImportPath: `${ORDER} [${ORDER}.test]`, Action: "build-fail" }),
  event("start", { Package: ORDER }),
  out(ORDER, `FAIL\t${ORDER} [build failed]\n`),
  event("fail", { Package: ORDER, Elapsed: 0, FailedBuild: `${ORDER} [${ORDER}.test]` }),
];

/** The same before Go 1.24: the compiler writes plain text to stderr. */
const brokenBefore124 = [
  `# ${ORDER} [${ORDER}.test]`,
  "order/order.go:3:2: undefined: X",
  event("start", { Package: ORDER }),
  out(ORDER, `FAIL\t${ORDER} [build failed]\n`),
  event("fail", { Package: ORDER, Elapsed: 0 }),
];

describe("parseTestLog with go test -json", () => {
  const parse = (...lines: Array<string | string[]>) => parseTestLog(go(...lines));

  it("names every test and subtest by package, without marking the results as read from a log", () => {
    const r = parse(
      event("start", { Package: CART }),
      run(CART, "TestPrice"),
      test(CART, "TestPrice/off", "fail"),
      test(CART, "TestPrice/express_off", "pass"),
      done("fail", CART, "TestPrice"),
      test(CART, "TestSkipped", "skip"),
      out(CART, "FAIL\n"),
      done("fail", CART),
    );
    expect(r).toEqual({
      total: 4,
      passed: 1,
      failed: 2,
      skipped: 1,
      names: [
        named(CART, "TestPrice"),
        named(CART, "TestPrice/off"),
        named(CART, "TestPrice/express_off"),
        named(CART, "TestSkipped"),
      ],
      failedNames: [named(CART, "TestPrice"), named(CART, "TestPrice/off")],
      files: [],
    });
  });

  it("keeps the tests of interleaved packages apart", () => {
    const r = parse(
      run(CART, "TestA"),
      run(ORDER, "TestA"),
      done("fail", ORDER, "TestA"),
      done("pass", CART, "TestA"),
      done("pass", CART),
      done("fail", ORDER),
    );
    expect(r?.failedNames).toEqual([named(ORDER, "TestA")]);
    expect(r?.passed).toBe(1);
  });

  it("reads a cached package, whose events have no time, and one without tests", () => {
    const cached = [
      `{"Action":"start","Package":"${CART}"}`,
      `{"Action":"run","Package":"${CART}","Test":"TestA"}`,
      `{"Action":"pass","Package":"${CART}","Test":"TestA","Elapsed":0}`,
      `{"Action":"output","Package":"${CART}","Output":"ok  \\t${CART}\\t(cached)\\n"}`,
      `{"Action":"pass","Package":"${CART}","Elapsed":0}`,
    ];
    const empty = [out(ORDER, `?   \t${ORDER}\t[no test files]\n`), done("skip", ORDER)];
    expect(parse(cached, empty)).toMatchObject({ total: 1, passed: 1, failed: 0, skipped: 0 });
  });

  it("takes `attr` events and a benchmark's output without a test for no extra results", () => {
    const r = parse(
      run(CART, "TestA"),
      event("attr", { Package: CART, Test: "TestA", Key: "ticket", Value: "1" }),
      done("pass", CART, "TestA"),
      out(CART, "BenchmarkPrice-8   \t1000000\t      1000 ns/op\n"),
      done("pass", CART),
    );
    expect(r).toMatchObject({ total: 1, passed: 1, failed: 0, names: [named(CART, "TestA")] });
  });

  it("counts each run of -count=2", () => {
    const r = parse(test(CART, "TestA", "pass"), test(CART, "TestA", "fail"), done("fail", CART));
    expect(r).toMatchObject({ total: 2, passed: 1, failed: 1 });
  });

  it.each([
    ["since Go 1.24", brokenSince124],
    ["before Go 1.24", brokenBefore124],
    ["without any event for it, as older versions printed it", [`FAIL\t${ORDER} [build failed]`]],
    ["for a setup failure", [`FAIL\t${ORDER} [setup failed]`]],
  ])("records a package that doesn't compile as a failed test (%s)", (_name, broken) => {
    const r = parse(test(CART, "TestA", "pass"), done("pass", CART), broken);
    expect(r).toMatchObject({ total: 2, passed: 1, failed: 1, failedNames: [ORDER] });
  });

  it("records a package that panics or fails in TestMain, and keeps the tests that never finished", () => {
    expect(parse(out(ORDER, "panic: boom\n"), done("fail", ORDER))?.failedNames).toEqual([ORDER]);
    // All tests passed, then TestMain exits 1.
    expect(parse(test(ORDER, "TestA", "pass"), done("fail", ORDER))?.failedNames).toEqual([ORDER]);
    // log.Fatal in one test: it gets no result of its own.
    const fatal = parse(
      test(ORDER, "TestKnown", "fail"),
      run(ORDER, "TestFatal"),
      out(ORDER, "fatal\n", "TestFatal"),
      done("fail", ORDER),
    );
    expect(fatal?.failedNames).toEqual([named(ORDER, "TestKnown"), named(ORDER, "TestFatal")]);
  });

  it("takes a package without a result for failed: the run was cut off", () => {
    const cut = go(
      test(CART, "TestA", "fail"),
      done("fail", CART),
      test(ORDER, "TestDone", "pass"),
      run(ORDER, "TestRunning"),
    );
    const truncated = `${cut}{"Time":"2026-12-01T10:00:00.1Z","Action":"fail","Pack`;
    expect(parseTestLog(truncated)?.failedNames).toEqual([named(CART, "TestA"), named(ORDER, "TestRunning"), ORDER]);
  });

  it("skips lines that aren't events", () => {
    const r = parse(
      "go: downloading example.com/x v1.0.0",
      "{not json",
      test(CART, "TestA", "pass"),
      done("pass", CART),
    );
    expect(r).toMatchObject({ total: 1, passed: 1 });
  });

  it("still reads what another command of the same log reports", () => {
    const r = parse(test(CART, "TestA", "pass"), done("pass", CART), [
      "  ● Cart › places the order",
      "Tests:       1 failed, 2 passed, 3 total",
    ]);
    expect(r).toMatchObject({
      total: 4,
      passed: 3,
      failed: 1,
      failedNames: ["Cart › places the order"],
    });
  });

  it.each([
    ['{"Action":"deploy","Package":"web"}'],
    ['{"Action":"fail","package":"web"}'],
    ['{"Action":"fail"}'],
    ['{"level":"error","Action":"fail","Package":"web"}'],
    ['  {"Action":"fail","Package":"web"}'],
    ['{"Time":"2026-12-01T10:00:00Z","level":"info","message":"started"}'],
    ['[{"Action":"fail","Package":"web"}]'],
  ])("doesn't take other JSON lines for Go's: %s", (line) => {
    expect(parseTestLog(line)).toBeUndefined();
    const jest = ["  ● A › b", "Tests:       1 failed, 1 total"].join("\n");
    expect(parseTestLog(`${line}\n${jest}`)).toEqual(parseTestLog(jest));
  });
});
