import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pythonUnusedDiagnostics, type RuffRunner, spawnRuff } from "../src/adapters/python/unused.js";
import type { UnusedDiagnosticsInput, UnusedDiagnosticsResult } from "../src/core/adapter.js";
import { headSha } from "../src/core/git.js";
import { getAdapter } from "../src/core/registry.js";
import type { Baseline } from "../src/core/types.js";
import { deadCodeCheck } from "../src/core/verify/dead-code.js";
import { projectContext } from "./support/projects.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ruff-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel: string, text = "") => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

interface Call {
  args: string[];
  stdin: string;
  cwd: string;
}

/** A Ruff that reports an unused import for every `import x` line and an unused local for `unused = `. */
const fake =
  (calls: Call[]): RuffRunner =>
  (args, stdin, cwd) => {
    calls.push({ args, stdin, cwd });
    const found = stdin.split("\n").flatMap((line, i) => {
      const at = { location: { row: i + 1, column: 1 } };
      const name = /^import (\w+)/.exec(line)?.[1];
      if (name) return [{ code: "F401", message: `\`${name}\` imported but unused`, ...at }];
      if (line.includes("unused = ")) return [{ code: "F841", message: "Local variable `unused`", ...at }];
      if (line.includes("match ?")) return [{ code: "invalid-syntax", message: "SyntaxError: nope", ...at }];
      return [];
    });
    return JSON.stringify(found);
  };

function run(
  files: Record<string, { now: string; before?: string }>,
  runner?: RuffRunner,
  calls: Call[] = [],
): ReturnType<typeof pythonUnusedDiagnostics> {
  const changed = Object.entries(files).map(([rel, { now }]) => write(rel, now));
  const input: UnusedDiagnosticsInput = {
    changedFiles: changed,
    baselineText: (file) => files[path.relative(tmp, file).split(path.sep).join("/")]?.before,
  };
  return pythonUnusedDiagnostics(projectContext("python", tmp), input, runner ?? fake(calls));
}

describe("pythonUnusedDiagnostics", () => {
  it("reports what the baseline didn't have, with its file, line and rule", () => {
    const result = run({
      "shop/cart.py": { before: "import os\nx = 1\n", now: "import os\nimport legacy\n    unused = 1\n" },
    });
    const file = path.join(tmp, "shop", "cart.py");
    expect(result).toEqual({
      compared: true,
      diagnostics: [
        { file, line: 2, code: "F401", message: "`legacy` imported but unused" },
        { file, line: 3, code: "F841", message: "Local variable `unused`" },
      ],
    });
  });

  it("checks a new file without a baseline text once", () => {
    const calls: Call[] = [];
    const result = run({ "a.py": { now: "import os\n" } }, undefined, calls);
    expect(result).toMatchObject({ diagnostics: [{ code: "F401" }] });
    expect(calls).toHaveLength(1);
  });

  it("asks Ruff for those two rules only, on stdin, without the project's settings or a cache", () => {
    const calls: Call[] = [];
    run({ "-rf.py": { before: "a\n", now: "import b\n" } }, undefined, calls);
    const file = path.join(tmp, "-rf.py");
    expect(calls.map((c) => c.stdin)).toEqual(["import b\n", "a\n"]);
    expect(calls[0].cwd).toBe(tmp);
    const system = process.platform === "win32" ? "python" : "python3";
    expect(calls[0].args).toEqual([
      system,
      "-m",
      "ruff",
      "check",
      "--isolated",
      "--no-cache",
      "--exit-zero",
      "--select",
      "F401,F841",
      "--output-format",
      "json",
      `--stdin-filename=${file}`,
      "-",
    ]);
  });

  it("runs through uv without syncing, so nothing is installed and uv.lock stays", () => {
    write("uv.lock");
    const calls: Call[] = [];
    run({ "a.py": { now: "" } }, undefined, calls);
    expect(calls[0].args.slice(0, 5)).toEqual(["uv", "run", "--no-sync", "ruff", "check"]);
  });

  it.each([
    ["poetry.lock", ["poetry", "run", "ruff"]],
    ["Pipfile.lock", ["pipenv", "run", "ruff"]],
  ])("runs through the environment of %s", (lock, prefix) => {
    write(lock);
    const calls: Call[] = [];
    run({ "a.py": { now: "" } }, undefined, calls);
    expect(calls[0].args.slice(0, 3)).toEqual(prefix);
  });

  it("runs the virtual environment's Python by its full path", () => {
    const bin = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
    write(bin);
    const calls: Call[] = [];
    run({ "a.py": { now: "" } }, undefined, calls);
    expect(path.isAbsolute(calls[0].args[0])).toBe(true);
    expect(calls[0].args[0].startsWith(path.join(tmp, ".venv"))).toBe(true);
    expect(calls[0].args.slice(1, 3)).toEqual(["-m", "ruff"]);
  });

  it.each([
    ["isn't installed or times out", undefined],
    ["prints no JSON", "error: unknown"],
    ["prints JSON that isn't a list", "{}"],
    ["prints a list of something else", "[1]"],
  ])("is skipped, after one start, when Ruff %s", (_what, output) => {
    let starts = 0;
    const result = run({ "a.py": { before: "", now: "import os\n" }, "b.py": { now: "import re\n" } }, () => {
      starts++;
      return output;
    });
    expect(result).toEqual({ skipped: "Ruff is not installed or could not run" });
    expect(starts).toBe(1);
  });

  it("says that a file with a syntax error wasn't checked, and keeps the other files' findings", () => {
    const result = run({
      "a.py": { before: "", now: "match ?\n" },
      "b.py": { before: "", now: "import os\n" },
    });
    expect(result).toMatchObject({
      diagnostics: [{ code: "F401" }],
      unchecked: "Ruff could not parse a.py, so it wasn't checked",
    });
  });

  it("reports nothing as unused when only the baseline text has a syntax error", () => {
    expect(run({ "a.py": { before: "match ?\n", now: "import os\n" } })).toMatchObject({
      diagnostics: [],
      unchecked: "Ruff could not parse a.py, so it wasn't checked",
    });
  });

  it("starts once for a file without findings: there is nothing to subtract from", () => {
    const calls: Call[] = [];
    const result = run({ "a.py": { before: "match ?\n", now: "x = 1\n" } }, undefined, calls);
    expect(result).toEqual({ diagnostics: [], compared: true });
    expect(calls.map((c) => c.stdin)).toEqual(["x = 1\n"]);
  });

  it("starts nothing when no Python file changed", () => {
    let starts = 0;
    const result = run({ "templates/cart.html": { before: "a", now: "b" } }, () => {
      starts++;
      return "[]";
    });
    expect(result).toEqual({ diagnostics: [], compared: true });
    expect(starts).toBe(0);
  });
});

describe("spawnRuff", () => {
  const node = (script: string) => [process.execPath, "-e", script];

  it("hands over stdin without a shell and returns stdout", () => {
    const out = spawnRuff([...node("process.stdin.pipe(process.stdout)"), "$(x);"], "in", tmp);
    expect(out).toBe("in");
  });

  /** Exits `status` with `[]` on stdout and `stderr` on stderr, as a script so that it runs on Windows too. */
  const complaining = (stderr: string, status = 0) => {
    const script = write(
      "stub.cjs",
      `process.stdout.write("[]"); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${status};`,
    );
    return spawnRuff([process.execPath, script], "", tmp);
  };

  it.each([
    "error: Failed to parse a.py:1:1: Unexpected token\n",
    "warning: something\r\nerror: it broke\r\n",
    "a.py: Failed to parse\n",
  ])("returns nothing when stderr says %j, though the exit code is 0", (stderr) => {
    expect(complaining(stderr)).toBeUndefined();
  });

  it("keeps the output beside plain warnings", () => {
    expect(complaining("warning: `--select` is deprecated\nwarning: no error: here\n")).toBe("[]");
  });

  it("returns nothing for a missing program, a failing one and one past the timeout", () => {
    expect(spawnRuff(["flagrm-no-such-program"], "", tmp)).toBeUndefined();
    expect(spawnRuff(node("process.stdout.write('[]'); process.exit(2)"), "", tmp)).toBeUndefined();
    expect(spawnRuff(node("setTimeout(() => {}, 60_000)"), "", tmp, 200)).toBeUndefined();
  });
});

describe("dead-code with a file Ruff couldn't check", () => {
  function check(result: UnusedDiagnosticsResult) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
    write("a.py", "x = 1\n");
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    write("a.py", "x = 2\n");
    const adapter = { ...getAdapter("python"), unusedDiagnostics: () => result };
    return deadCodeCheck({
      root: tmp,
      flag: "new-checkout",
      projects: [{ adapter, ctx: projectContext("python", tmp) }],
      baseline: { git: { sha: headSha(tmp), dirty: false }, names: [] } as unknown as Baseline,
      changedFiles: ["a.py"],
      runs: [],
      configChanges: [],
      originalConfigChanges: [],
    });
  }

  it("is skipped, not passed, and says why", () => {
    const report = check({ diagnostics: [], compared: true, unchecked: "Ruff could not parse a.py" });
    expect(report.status).toBe("skipped");
    expect(report.summary).toContain("Ruff could not parse a.py");
  });

  it("still fails on a finding in another file", () => {
    const found = { file: path.join(tmp, "a.py"), line: 1, code: "F401", message: "`os` imported but unused" };
    const report = check({ diagnostics: [found], compared: true, unchecked: "Ruff could not parse b.py" });
    expect(report.status).toBe("fail");
    expect(report.summary).toContain("Ruff could not parse b.py");
  });
});
