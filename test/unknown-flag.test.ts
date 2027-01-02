import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { resolveProjects } from "../src/core/registry.js";
import { verifyFlag } from "../src/core/verify/index.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-unknown-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

function project(adapter: string, files: Record<string, string>) {
  write("flagrm.config.yaml", `projects:\n  - { name: a, adapter: ${adapter}, path: ., build: false, test: false }\n`);
  write(".gitignore", ".flagrm/\n");
  for (const [file, text] of Object.entries(files)) write(file, text);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
  return resolveProjects(loadConfig({}, tmp));
}

async function unknown(adapter: string, files: Record<string, string>, flag: string) {
  return (await takeBaseline(tmp, project(adapter, files), flag, { checks: false })).baseline.unknownFlag;
}

const TS = { "src/a.ts": 'export const f = () => c.isEnabled("new-checkout");\nc.isEnabled("dark");\n' };

describe("a flag that baseline doesn't find", () => {
  it.each(["new-chekout", "new-checkou", "newcheckot"])("suggests the flag that %s is close to", async (flag) => {
    const found = await unknown("typescript", TS, flag);
    expect(found?.suggestions).toEqual(["new-checkout"]);
    expect(found?.message).toContain(`No flag ${flag} was found in any project`);
  });

  it("suggests nothing when no flag is close", async () => {
    expect((await unknown("typescript", TS, "billing-export"))?.suggestions).toEqual([]);
  });

  it("suggests the flag a constant stands for", async () => {
    const files = {
      "src/a.ts": 'export enum Feature { NewCheckout = "new-checkout" }\nc.isEnabled(Feature.NewCheckout);\n',
    };
    const found = await unknown("typescript", files, "NewCheckout");
    expect(found?.suggestions).toEqual(["new-checkout"]);
    expect(found?.message).toContain("is the name of a constant");
  });

  it("suggests the flag's own spelling, though a class has the name asked for", async () => {
    const files = { ...TS, "src/b.ts": "export class NewCheckout {}\n" };
    expect((await unknown("typescript", files, "NewCheckout"))?.suggestions).toEqual(["new-checkout"]);
  });

  it.each([
    ["known", "typescript", TS, "new-checkout"],
    ["read from a flag object", "typescript", { "a.tsx": "const { newCheckout } = useFlags();\n" }, "new-checkout"],
    ["passed to something flagrm doesn't know", "typescript", { "a.ts": 'gate("new-checkout");\n' }, "new-checkout"],
    ["only in an environment variable", "python", { ".env": "FEATURE_NEW_CHECKOUT=1\n" }, "NEW_CHECKOUT"],
    ["only in JSON", "go", { "flags.json": '{ "new-checkout": true }\n' }, "new-checkout"],
    ["only in a comment", "go", { "a.go": "package a\n\n// new-checkout.\n" }, "new-checkout"],
    [
      "another spelling of the property",
      "java",
      { "application.yml": "features:\n  newCheckout: true\n" },
      "features.new-checkout",
    ],
    ["a Java constant's name", "java", { "F.java": 'enum Feature { NEW_CHECKOUT("new-checkout") }\n' }, "NEW_CHECKOUT"],
    [
      "in appsettings",
      "dotnet",
      { "appsettings.json": '{ "FeatureManagement": { "NewCheckout": true } }\n' },
      "NewCheckout",
    ],
  ])("says nothing when it is %s", async (_case, adapter, files, flag) => {
    expect(await unknown(adapter, files as Record<string, string>, flag)).toBeUndefined();
  });

  it("is not found in flagrm's own files either", async () => {
    const workspace = project("go", { "a.go": "package a\n" });
    await takeBaseline(tmp, workspace, "gone", { checks: false });
    const again = await takeBaseline(tmp, resolveProjects(loadConfig({}, tmp)), "gone", { checks: false, force: true });
    expect(again.baseline.unknownFlag).toBeDefined();
  });

  it("warns in verify, until the agent records a name of the flag", async () => {
    const workspace = project("typescript", { ...TS, "src/b.ts": "export const useIt = () => 1;\n" });
    await takeBaseline(tmp, workspace, "new-chekout", { checks: false });
    write("src/c.ts", "export const x = 1;\n");
    const verify = async () => {
      const { report } = await verifyFlag(tmp, resolveProjects(loadConfig({}, tmp)), "new-chekout");
      return { status: report.status, leftovers: report.checks.find((c) => c.id === "leftovers") };
    };
    const first = await verify();
    expect(first.status).toBe("pass");
    expect(first.leftovers).toMatchObject({ status: "warn", summary: "the flag was not found at the baseline" });
    expect(first.leftovers?.findings[0].message).toContain("Did you mean new-checkout?");
    await takeBaseline(tmp, workspace, "new-chekout", { names: ["gone"], kind: "wrapper" });
    expect((await verify()).leftovers?.status).toBe("pass");
  });
});
