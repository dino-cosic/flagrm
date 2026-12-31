import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { removal } from "./support/removal.js";

// test/support/removal.ts, which the fixture and toolchain tests build on.

const FIXTURE = path.join(import.meta.dirname, "fixtures", "generic-go");

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

/** Every file below `dir` but git's and flagrm's, with its content. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const rel = path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
    if (entry.isFile() && !/^(\.git|\.flagrm)\//.test(rel) && rel !== ".gitignore") {
      out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
    }
  }
  return out;
}

describe("removal", () => {
  it("commits before/ once, with .flagrm/ ignored", () => {
    const { dir } = removal("generic-go", "new-checkout");
    expect(tree(dir)).toEqual(tree(path.join(FIXTURE, "before")));
    expect(git(dir, "log", "--format=%s")).toBe("before");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(".flagrm/\n");
  });

  it("applies after/ and writes files", () => {
    const run = removal("generic-go", "new-checkout");
    run.write("svc/extra/new.go", "package extra\n");
    git(run.dir, "add", "-A");
    run.applyAfter();
    // A tracked file that after/ doesn't have is deleted.
    expect(tree(run.dir)).toEqual(tree(path.join(FIXTURE, "after")));
    run.write("svc/extra/new.go", "package extra\n");
    expect(fs.readFileSync(path.join(run.dir, "svc", "extra", "new.go"), "utf8")).toBe("package extra\n");
  });

  it("records a baseline without checks and verifies against it, running commands every time", async () => {
    const run = removal("generic-go", "new-checkout", (config) => {
      config.projects[0].build = "node -e 0";
      config.projects[0].test = false;
    });
    await run.baseline({ checks: false });
    const baseline = () =>
      JSON.parse(fs.readFileSync(path.join(run.dir, ".flagrm/new-checkout/baseline.json"), "utf8"));
    expect(baseline().checks).toBeUndefined();
    run.applyAfter();
    for (let i = 0; i < 2; i++) {
      const report = await run.verify(["dead-code"]);
      expect(report.status).toBe("pass");
      expect(report.skipped).toEqual(["dead-code"]);
      expect(report.runs.map((r) => [r.check, r.exitCode, r.reused])).toEqual([["build", 0, undefined]]);
    }
  });

  it("runs the checks in the baseline by default", async () => {
    const run = removal("generic-go", "new-checkout", (config) => {
      config.projects[0].build = "node -e 0";
      config.projects[0].test = false;
    });
    await run.baseline();
    const file = path.join(run.dir, ".flagrm", "new-checkout", "baseline.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).checks).toMatchObject([{ check: "build", exitCode: 0 }]);
  });
});
