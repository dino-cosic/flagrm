import { describe, expect, it } from "vitest";
import type { CheckId, VerifyReport } from "../../src/core/types.js";
import { removal } from "../support/removal.js";
import { withToolchain } from "../support/toolchain.js";

// The python-api fixture against real mypy, pytest and Ruff, with the default
// commands. CI installs them into the Python that `python3` runs.

const FLAG = "new-checkout";
const TIMEOUT = 180_000;

const status = (report: VerifyReport, id: CheckId) => report.checks.find((c) => c.id === id)?.status;
const messages = (report: VerifyReport, id: CheckId) =>
  (report.checks.find((c) => c.id === id)?.findings ?? []).map((f) => f.message).join("\n");

async function golden() {
  const r = removal("python-api", FLAG);
  await r.baseline();
  r.applyAfter();
  return r;
}

withToolchain(["python3", "pytest", "mypy", "ruff"], "verify with mypy, pytest and Ruff", () => {
  describe("python-api", () => {
    it(
      "passes the golden removal, with the OFF test and row listed as deleted",
      async () => {
        const report = await (await golden()).verify();
        // The fixture has no `lint` command.
        expect(report.checks.filter((c) => c.status !== "pass").map((c) => `${c.id} ${c.status}`)).toEqual([
          "lint skipped",
        ]);
        expect(report.status).toBe("pass");
        const deleted = report.tests[0].deleted.join("\n");
        expect(deleted).toContain("test_total_with_old_checkout");
        expect(deleted).toContain("test_total_of_an_empty_cart[False]");
      },
      TIMEOUT,
    );

    it(
      "fails dead-code on an import the removal left unused",
      async () => {
        const r = await golden();
        r.write("shop/pricing.py", "import os\n\n\ndef new_total(prices: list[int]) -> int:\n    return sum(prices)\n");
        const report = await r.verify(["build", "tests"]);
        expect(status(report, "dead-code")).toBe("fail");
        expect(messages(report, "dead-code")).toContain("F401");
      },
      TIMEOUT,
    );

    it(
      "fails build on a call to a deleted function",
      async () => {
        const r = await golden();
        r.write("bin/backfill.py", "from shop.pricing import legacy_total\n\nprint(legacy_total([1]))\n");
        const report = await r.verify(["tests"]);
        expect(status(report, "build")).toBe("fail");
      },
      TIMEOUT,
    );
  });
});
