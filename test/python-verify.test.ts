import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readBaseline } from "../src/core/baseline.js";
import type { CheckId, VerifyReport } from "../src/core/types.js";
import { removal } from "./support/removal.js";

// `verify` against test/fixtures/python-api without running a Python toolchain
// (test/toolchains/python.test.ts does).

const FLAG = "new-checkout";
const NO_COMMANDS: CheckId[] = ["build", "tests"];

async function golden() {
  const r = removal("python-api", FLAG);
  await r.baseline({ checks: false });
  r.applyAfter();
  return r;
}

const status = (report: VerifyReport, id: CheckId) => report.checks.find((c) => c.id === id)?.status;
const findings = (report: VerifyReport, id: CheckId, dir: string) =>
  (report.checks.find((c) => c.id === id)?.findings ?? [])
    .filter((f) => f.severity !== "info")
    .map((f) => `${f.severity} ${f.file ? path.relative(dir, f.file).split(path.sep).join("/") : ""} ${f.message}`);

const keep = (rel: string) =>
  fs.readFileSync(path.resolve(import.meta.dirname, "fixtures", "python-api", "before", rel), "utf8");

describe("verify on the python-api fixture", () => {
  it("records the wrapper property and the flags class member", async () => {
    const r = removal("python-api", FLAG);
    await r.baseline({ checks: false });
    const names = readBaseline(r.dir, FLAG).baseline.names.map((n) => n.name);
    expect(names).toEqual(expect.arrayContaining(["new_checkout_enabled", "Flags.NEW_CHECKOUT"]));
  });

  it("passes the golden removal", async () => {
    const r = await golden();
    const report = await r.verify(NO_COMMANDS);
    expect(findings(report, "leftovers", r.dir)).toEqual([]);
    expect(findings(report, "dead-code", r.dir).filter((f) => f.startsWith("warn"))).toEqual([]);
    expect(report.status).toBe("pass");
  });

  it.each(["bin/backfill.py", "shop/templates/checkout.html"])("fails on a leftover in %s", async (rel) => {
    const r = await golden();
    r.write(rel, keep(rel));
    const report = await r.verify(NO_COMMANDS);
    expect(status(report, "leftovers")).toBe("fail");
    expect(findings(report, "leftovers", r.dir).every((f) => f.startsWith(`fail ${rel} `))).toBe(true);
  });

  it("warns about a function only the OFF path used", async () => {
    const r = await golden();
    r.write("shop/pricing.py", keep("shop/pricing.py"));
    const report = await r.verify(NO_COMMANDS);
    expect(findings(report, "dead-code", r.dir)).toEqual([
      expect.stringMatching(/^warn shop\/pricing\.py legacy_total is now referenced only where it is declared/),
    ]);
  });

  it("lists the OFF test and the dropped row as deleted, from results shaped like pytest's", async () => {
    // Stands in for pytest: copies the results file written for each side.
    const r = removal("python-api", FLAG, (config) => {
      config.projects[0].build = false;
      config.projects[0].test = `node -e "require('fs').copyFileSync('fake.xml', 'junit.xml')"`;
      config.projects[0].testResults = path.join(config.root, "junit.xml");
    });
    const xml = (...names: string[]) =>
      `<testsuites><testsuite name="pytest" tests="${names.length}">${names
        .map((name) => `<testcase classname="tests.test_cart" name="${name}" time="0.001" />`)
        .join("")}</testsuite></testsuites>`;
    const on = ["test_total_with_new_checkout", "test_total_of_an_empty_cart[True]", "test_dark_theme"];
    r.write("fake.xml", xml(...on, "test_total_with_old_checkout", "test_total_of_an_empty_cart[False]"));
    await r.baseline();
    r.applyAfter();
    r.write("fake.xml", xml(...on));
    const report = await r.verify();
    expect(report.tests[0]).toMatchObject({ unexplained: [] });
    expect(report.tests[0].deleted).toHaveLength(2);
    expect(report.tests[0].deleted.join()).toContain("test_total_with_old_checkout");
    expect(report.tests[0].deleted.join()).toContain("test_total_of_an_empty_cart[False]");
    expect(status(report, "tests")).toBe("pass");
  });
});
