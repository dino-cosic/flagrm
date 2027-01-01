/** JavaScript's test and comment conventions, which every adapter shares. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { resolveProjects } from "../src/core/registry.js";
import { commentSyntax, isTestPath } from "../src/core/scan.js";
import { verifyFlag } from "../src/core/verify/index.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ts-conventions-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

async function verify(before: Record<string, string>, after: Record<string, string>) {
  write("flagrm.config.yaml", "projects:\n  - { name: web, adapter: generic, path: ., globs: ['src/**'] }\n");
  for (const [rel, text] of Object.entries(before)) write(rel, text);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
  const workspace = () => resolveProjects(loadConfig({}, tmp));
  await takeBaseline(tmp, workspace(), "new-checkout", { checks: false });
  for (const [rel, text] of Object.entries(after)) write(rel, text);
  const { report } = await verifyFlag(tmp, workspace(), "new-checkout", { skip: ["build", "tests"], reuse: false });
  return report.checks;
}

describe(".mts and .cts", () => {
  it("write comments with //", () => {
    expect([commentSyntax("flags.mts"), commentSyntax("flags.cts")]).toEqual(["slash", "slash"]);
  });

  it("a comment that still names the flag only warns", async () => {
    const checks = await verify(
      { "src/flags.mts": 'export const FLAGS = { newCheckout: "new-checkout" };\n' },
      { "src/flags.mts": "// new-checkout is gone\nexport const FLAGS = {};\n" },
    );
    const leftovers = checks.find((c) => c.id === "leftovers");
    expect(leftovers?.findings.map((f) => `${f.severity} ${f.line}`)).toEqual(["warn 1"]);
  });

  it.each(["mts", "cts"])("an orphaned function in a .%s file warns", async (ext) => {
    const checks = await verify(
      {
        [`src/cart.${ext}`]: [
          "export function legacyTotal() {\n  return 1;\n}",
          'export function total() {\n  return isEnabled("new-checkout") ? 2 : legacyTotal();\n}\n',
        ].join("\n"),
      },
      {
        [`src/cart.${ext}`]:
          "export function legacyTotal() {\n  return 1;\n}\nexport function total() {\n  return 2;\n}\n",
      },
    );
    const dead = checks.find((c) => c.id === "dead-code");
    expect(dead?.findings.filter((f) => f.severity === "warn").map((f) => f.message.split(" ")[0])).toEqual([
      "legacyTotal",
    ]);
  });
});

describe("deleted text in an .mts file", () => {
  it("is looked for in the tests", async () => {
    const test = 'it("shows the banner", () => expect(banner()).toBe("Try our old checkout"));\n';
    const checks = await verify(
      {
        "src/banner.mts":
          'export function banner() {\n  return isEnabled("new-checkout") ? "" : "Try our old checkout";\n}\n',
        "src/__tests__/banner.mts": test,
      },
      { "src/banner.mts": 'export function banner() {\n  return "";\n}\n' },
    );
    const leftovers = checks.find((c) => c.id === "leftovers");
    expect(leftovers?.findings.map((f) => `${f.severity} ${path.basename(f.file ?? "")}`)).toEqual(["warn banner.mts"]);
  });
});

describe("__tests__ folders", () => {
  it("hold test files", () => {
    expect(isTestPath("src/__tests__/Cart.js")).toBe(true);
    expect(isTestPath("__tests__\\Cart.tsx")).toBe(true);
    expect(isTestPath("src/my__tests__notes/Cart.js")).toBe(false);
  });
});
