import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UnusedDiagnostic } from "../src/core/adapter.js";
import { headSha } from "../src/core/git.js";
import { getAdapter } from "../src/core/registry.js";
import type { Baseline } from "../src/core/types.js";
import { deadCodeCheck } from "../src/core/verify/dead-code.js";
import { projectContext } from "./support/projects.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-nested-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), text);
};

/** `dead-code` after every file changed, each project reporting the given lines of the files it holds. */
function check(projects: Array<{ name: string; dir: string }>, files: string[], lines = [1]) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
  for (const file of files) write(file, "x = 1\n");
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
  for (const file of files) write(file, "import os\n");
  const report = deadCodeCheck({
    root: tmp,
    flag: "new-checkout",
    projects: projects.map(({ name, dir }) => ({
      adapter: {
        ...getAdapter("python"),
        unusedDiagnostics: (_ctx, input) => ({
          compared: true,
          diagnostics: input.changedFiles.flatMap((file): UnusedDiagnostic[] =>
            lines.map((line) => ({ file, line, code: "F401", message: "`os` imported but unused" })),
          ),
        }),
      },
      ctx: projectContext("python", path.join(tmp, dir), { name }, { root: tmp }),
    })),
    baseline: { git: { sha: headSha(tmp), dirty: false }, names: [] } as unknown as Baseline,
    changedFiles: files,
    runs: [],
    configChanges: [],
    originalConfigChanges: [],
  });
  const found = report.findings
    .filter((f) => f.severity === "fail")
    .map((f) => `${f.project} ${path.relative(tmp, f.file ?? "").replaceAll(path.sep, "/")}:${f.line}`);
  return { found, summary: report.summary };
}

const ROOT = { name: "root", dir: "." };
const API = { name: "api", dir: "api" };

describe("dead-code of a file two projects hold", () => {
  it.each([
    ["root first", [ROOT, API]],
    ["root last", [API, ROOT]],
  ])("reports it once, for the inner project (%s)", (_order, projects) => {
    const { found, summary } = check(projects, ["api/main.py"]);
    expect(found).toEqual(["api api/main.py:1"]);
    expect(summary).toContain("1 new");
  });

  it("keeps equal findings in different files", () => {
    const { found, summary } = check([API, { name: "jobs", dir: "jobs" }], ["api/main.py", "jobs/main.py"]);
    expect(found).toEqual(["api api/main.py:1", "jobs jobs/main.py:1"]);
    expect(summary).toContain("2 new");
  });

  it("keeps what one project reports twice", () => {
    const { found } = check([ROOT, API], ["api/main.py"], [1, 1]);
    expect(found).toEqual(["api api/main.py:1", "api api/main.py:1"]);
  });
});
