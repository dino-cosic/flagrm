import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { VerifyReport } from "../../src/core/types.js";
import { removal } from "../support/removal.js";
import { withToolchain } from "../support/toolchain.js";

// The go-service removal with the real Go toolchain.

const PACKAGE = "example.com/shop/cart";
const TIMEOUT = 600_000;

const status = (report: VerifyReport) => Object.fromEntries(report.checks.map((c) => [c.id, c.status]));

withToolchain(["go"], "Go toolchain", () => {
  it(
    "passes the golden result, with the OFF subtest listed as deleted",
    async () => {
      const run = removal("go-service", "new-checkout");
      await run.baseline();
      run.applyAfter();
      const report = await run.verify();
      expect(status(report)).toMatchObject({ leftovers: "pass", "dead-code": "pass", build: "pass", tests: "pass" });
      const [tests] = report.tests;
      expect(tests.deleted).toEqual([`${PACKAGE} › TestPlaceOrder/off`]);
      expect(tests.unexplained).toEqual([]);
      expect(tests.after).toBe((tests.before ?? 0) - 1);
    },
    TIMEOUT,
  );

  it(
    "fails the build on an unused import, and dead-code names it",
    async () => {
      const run = removal("go-service", "new-checkout");
      await run.baseline();
      run.applyAfter();
      const file = path.join(run.dir, "cart", "cart.go");
      run.write("cart/cart.go", fs.readFileSync(file, "utf8").replace('"context"', '"context"\n\t"os"'));
      const report = await run.verify();
      expect(status(report)).toMatchObject({ build: "fail", "dead-code": "fail", tests: "fail" });
      const unused = report.checks.find((c) => c.id === "dead-code")?.findings.find((f) => f.severity === "fail");
      expect(unused?.message).toMatch(/^unused-import .*"os"/);
      expect(unused?.file).toBe(file);
      expect(unused?.line).toBeGreaterThan(1);
      // The package that doesn't compile is a new failure, not a silent loss of its tests.
      const tests = report.checks.find((c) => c.id === "tests")?.findings.map((f) => f.message);
      expect(tests).toContain(`new failure: ${PACKAGE}`);
    },
    TIMEOUT,
  );
});
