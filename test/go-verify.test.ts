import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { buildInventory } from "../src/core/inventory.js";
import { resolveProjects } from "../src/core/registry.js";
import type { VerifyReport } from "../src/core/types.js";
import { removal } from "./support/removal.js";

// The Go adapter on test/fixtures/go-service, without running Go.

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "go-service");
const FLAG = "new-checkout";

const status = (report: VerifyReport) => Object.fromEntries(report.checks.map((c) => [c.id, c.status]));
const findings = (report: VerifyReport, id: string) =>
  report.checks.find((c) => c.id === id)?.findings.map((f) => `${f.file ?? ""} ${f.message}`) ?? [];

async function removed() {
  const run = removal("go-service", FLAG);
  await run.baseline({ checks: false });
  run.applyAfter();
  return run;
}

describe("go-service fixture", () => {
  it("only edits and deletes files of before/", () => {
    const files = (side: string) => globSync("**/*", { cwd: path.join(FIXTURE, side), dot: true });
    const before = new Set(files("before"));
    expect(files("after").filter((f) => !before.has(f))).toEqual([]);
  });

  it("lists both flags, with the wrapper and the value's holders", async () => {
    const report = await buildInventory(resolveProjects(loadConfig({}, path.join(FIXTURE, "before"))));
    expect(report.flags.map((f) => f.flag)).toEqual(["dark-mode", FLAG]);
    const flag = report.flags.find((f) => f.flag === FLAG);
    const found = JSON.stringify(flag);
    for (const name of ["UsesNewCheckout", "enabled"]) expect(found).toContain(`"${name}"`);
  });

  it("passes on the golden result", async () => {
    const run = await removed();
    const report = await run.verify(["build", "tests"]);
    expect(status(report)).toMatchObject({ leftovers: "pass", "dead-code": "skipped" });
    expect(report.status).toBe("pass");
    expect(findings(report, "dead-code").join()).not.toContain("referenced only where it is declared");
  });

  it("fails on a leftover in YAML", async () => {
    const run = await removed();
    run.write("config/flags.yaml", "flags:\n  new-checkout: true\n  dark-mode: false\n");
    const report = await run.verify(["build", "tests"]);
    expect(status(report).leftovers).toBe("fail");
    expect(findings(report, "leftovers").join()).toContain("flags.yaml");
  });

  it.each([
    ["static/js/app.js", 'const on = flags["new-checkout"];\n'],
    ["app.ini", "new-checkout = true\n"],
    ["config/app.properties", "new-checkout=true\n"],
  ])("fails on a leftover in %s only once the top-level `include` names it", async (rel, text) => {
    const run = await removed();
    run.write(rel, text);
    expect(status(await run.verify(["build", "tests"])).leftovers).toBe("pass");
    // The globs of the README's Go section.
    const config = fs.readFileSync(path.join(run.dir, "flagrm.config.yaml"), "utf8");
    run.write("flagrm.config.yaml", `${config}\ninclude: ["static/**/*.js", "**/*.{ini,properties}"]\n`);
    const report = await run.verify(["build", "tests"]);
    expect(status(report).leftovers).toBe("fail");
    expect(findings(report, "leftovers").join()).toContain(path.join(rel));
  });

  it("warns about a function the removal left without references", async () => {
    const run = await removed();
    const file = path.join(run.dir, "cart", "cart.go");
    run.write(
      "cart/cart.go",
      `${fs.readFileSync(file, "utf8")}\nfunc placeOrderLegacy(total int) string {\n\treturn ""\n}\n`,
    );
    const report = await run.verify(["build", "tests"]);
    expect(status(report)["dead-code"]).toBe("warn");
    expect(findings(report, "dead-code").join()).toContain(
      "placeOrderLegacy is now referenced only where it is declared",
    );
  });
});
