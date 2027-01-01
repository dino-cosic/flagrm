/** `verify` on a React app and an Express API (test/fixtures/react-node), with the flag `new-checkout` removed. */
import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import { describe, expect, it } from "vitest";
import type { VerifyReport } from "../src/core/types.js";
import { removal } from "./support/removal.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "react-node");
const files = (side: string) => globSync("**/*", { cwd: path.join(FIXTURE, side), dot: true });
const fixture = (rel: string) => fs.readFileSync(path.join(FIXTURE, "before", rel), "utf8");

/** A repository with a baseline of `new-checkout` and the removal applied. */
async function removed() {
  const r = removal("react-node", "new-checkout");
  await r.baseline({ checks: false });
  r.applyAfter();
  return r;
}

const check = (report: VerifyReport, id: string) => report.checks.find((c) => c.id === id);
const failing = (report: VerifyReport, id: string, dir: string) =>
  (check(report, id)?.findings ?? [])
    .filter((f) => f.severity === "fail")
    .map((f) => `${path.relative(dir, f.file ?? "").replace(/\\/g, "/")}:${f.line}`);

const run = (r: Awaited<ReturnType<typeof removed>>) => r.verify(["build", "tests"]);

describe("the react-node fixture", () => {
  it("only edits or deletes files in after/", () => {
    expect(files("before")).toEqual(expect.arrayContaining(files("after")));
  });

  it("records the names the flag's value travels through", async () => {
    const r = removal("react-node", "new-checkout");
    await r.baseline({ checks: false });
    const baseline = JSON.parse(fs.readFileSync(path.join(r.dir, ".flagrm/new-checkout/baseline.json"), "utf8"));
    expect(baseline.names.map((n: { name: string; file?: string }) => `${n.name} ${n.file ?? ""}`.trim())).toEqual([
      "new-checkout",
      "newCheckout web/src/useCheckoutSteps.ts",
      "showNew web/src/CheckoutPage.tsx",
      "useNewCheckout",
      "newCheckout web/src/Cart.tsx",
    ]);
  });

  it("passes the golden removal, and keeps dark-mode", async () => {
    const r = await removed();
    const report = await run(r);
    expect(check(report, "leftovers")).toMatchObject({ status: "pass" });
    expect(check(report, "dead-code")?.findings.filter((f) => f.severity !== "info")).toEqual([]);
    expect(report.status).toBe("pass");
    expect(fs.readFileSync(path.join(r.dir, "web/src/CheckoutPage.tsx"), "utf8")).toContain("darkMode");
    expect(fs.readFileSync(path.join(r.dir, "api/.env"), "utf8")).toContain("dark-mode");
  });

  it.each([
    ["the API's bin script", "api/bin/seed.js"],
    ["the .env file", "api/.env"],
    ["the web project's custom hook", "web/src/hooks.ts"],
    ["the web project's destructured read", "web/src/useCheckoutSteps.ts"],
    ["the prop's file", "web/src/Cart.tsx"],
  ])("fails leftovers while %s is left as it was", async (_name, rel) => {
    const r = await removed();
    r.write(rel, fixture(rel));
    const report = await run(r);
    expect(failing(report, "leftovers", r.dir).map((f) => f.split(":")[0])).toContain(rel);
  });

  it("fails dead-code with TS6133 for a kept legacy import", async () => {
    const r = await removed();
    const page = fs.readFileSync(path.join(r.dir, "web/src/CheckoutPage.tsx"), "utf8");
    r.write("web/src/CheckoutPage.tsx", `import LegacyCheckout from "./LegacyCheckout";\n${page}`);
    r.write("web/src/LegacyCheckout.tsx", fixture("web/src/LegacyCheckout.tsx"));
    const report = await run(r);
    expect(check(report, "dead-code")?.findings).toContainEqual(
      expect.objectContaining({ severity: "fail", message: expect.stringContaining("TS6133") }),
    );
    expect(failing(report, "dead-code", r.dir)).toEqual(["web/src/CheckoutPage.tsx:1"]);
  });
});
