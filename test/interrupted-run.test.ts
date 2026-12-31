/**
 * A run that was cut short says nothing about the tests it never reached, so
 * it fails even when every failure it did record was known at the baseline.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { runDoctor } from "../src/core/doctor.js";
import { progress } from "../src/core/progress.js";
import { resolveProjects } from "../src/core/registry.js";
import { verifyFlag } from "../src/core/verify/index.js";

const FLAG = "new-checkout";
const posix = process.platform !== "win32";

/** Writes the JUnit results for `cases` (`a!` is a failed `a`), then ends as `ending` says. */
const RUNNER = `
const fs = require("node:fs");
const [cases, ending] = fs.readFileSync(".flagrm/mode", "utf8").split(" ");
const xml = cases.split(",").map((c) => '<testcase classname="Cart" name="' + c.replace("!", "") + '">' + (c.endsWith("!") ? "<failure/>" : "") + "</testcase>");
fs.writeFileSync(".flagrm/results.xml", "<testsuite>" + xml.join("") + "</testsuite>");
if (ending === "hang") setInterval(() => {}, 1000);
else if (ending === "signal") process.kill(process.pid, "SIGKILL");
else if (ending === "137") process.exit(137);
else if (ending === "setup") { console.log("sh: line 1: e2e-runner: command not found"); process.exit(127); }
else if (ending.startsWith("missing:")) { for (const c of ending.slice(8).split("+")) console.log("sh: line 1: " + c + ": command not found"); process.exit(1); }
else process.exit(cases.includes("!") ? 1 : 0);
`;

let tmp: string;
const { write } = progress;
const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
const mode = (value: string) => fs.writeFileSync(path.join(tmp, ".flagrm", "mode"), value);
const workspace = () => resolveProjects(loadConfig({}, tmp));
const baseline = () => takeBaseline(tmp, workspace(), FLAG, { cwd: tmp, reuse: false });

async function tests() {
  const { report } = await verifyFlag(tmp, workspace(), FLAG, { reuse: false });
  const check = report.checks.find((c) => c.id === "tests");
  return { status: check?.status, messages: check?.findings.map((f) => f.message) ?? [], report };
}

beforeEach(() => {
  progress.write = () => {};
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-cut-")));
  fs.mkdirSync(path.join(tmp, ".flagrm"));
  fs.writeFileSync(path.join(tmp, "run.cjs"), RUNNER);
  fs.writeFileSync(path.join(tmp, ".gitignore"), ".flagrm/\n");
  fs.writeFileSync(path.join(tmp, "flags.go"), `package m\n\nconst NewCheckout = "${FLAG}"\n`);
  fs.writeFileSync(
    path.join(tmp, "flagrm.config.yaml"),
    "projects:\n  - name: svc\n    adapter: generic\n    path: .\n    build: false\n    test: node run.cjs\n    testResults: .flagrm/results.xml\n    timeout: 5\n",
  );
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "setup");
});

afterEach(() => {
  progress.write = write;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("a test run with a failure known at the baseline", () => {
  beforeEach(async () => {
    mode("known!,other exit");
    await baseline();
  });

  it("still passes with a warning when it ends normally", async () => {
    const { status, messages } = await tests();
    expect(status).toBe("warn");
    expect(messages).toContain("known failure: Cart › known");
  });

  it.each([
    ["that failure alone", "known!,other hang"],
    ["no failure at all", "known,other hang"],
  ])(
    "fails when it times out having written %s",
    async (_, ran) => {
      mode(ran);
      const { status, messages, report } = await tests();
      expect(status).toBe("fail");
      expect(messages).toContainEqual(expect.stringContaining("did not finish: timed out after 5s"));
      expect(report.status).toBe("fail");
      expect(report.tests[0].knownFailures).toEqual([]);
    },
    20_000,
  );

  it.skipIf(!posix).each([
    ["a signal", "signal", "killed by SIGKILL"],
    ["a signal the shell reports as an exit code", "137", "killed by SIGKILL (exit 137)"],
  ])("fails when it is killed by %s", async (_, ending, reason) => {
    mode(`known!,other ${ending}`);
    const { status, messages } = await tests();
    expect(status).toBe("fail");
    expect(messages).toContainEqual(expect.stringContaining(`did not finish: ${reason}`));
  });

  it("fails on a setup problem the baseline didn't have", async () => {
    mode("known!,other setup");
    const { status, messages } = await tests();
    expect(status).toBe("fail");
    expect(messages).toContainEqual(expect.stringMatching(/^setup problem: .*e2e-runner/));
  });
});

describe("a setup problem the baseline had too", () => {
  beforeEach(async () => {
    mode("known!,other missing:e2e-runner+reporter");
    await baseline();
  });

  it.each([
    ["in another order", "reporter+e2e-runner"],
    ["only in part", "reporter"],
  ])("leaves the failure known when it shows %s", async (_, commands) => {
    mode(`known!,other missing:${commands}`);
    expect((await tests()).status).toBe("warn");
  });

  it("fails when another problem joins it", async () => {
    mode("known!,other missing:e2e-runner+linter");
    expect((await tests()).status).toBe("fail");
  });
});

describe("a baseline whose test run was cut short", () => {
  beforeEach(async () => {
    mode("known!,other hang");
    await baseline();
  }, 20_000);

  it("keeps the failure it recorded as known", async () => {
    mode("known!,other exit");
    expect((await tests()).status).toBe("warn");
  });

  it("hides no other failure", async () => {
    mode("known!,other! exit");
    const { status, messages } = await tests();
    expect(status).toBe("fail");
    expect(messages).toContain("new failure: Cart › other");
  });
});

describe("doctor --run", () => {
  it("doesn't take a run that timed out for a suite with known failures", async () => {
    mode("known!,other hang");
    const report = await runDoctor(tmp, { run: true });
    const test = report.checks.filter((c) => c.message.includes("node run.cjs"));
    expect(test.map((c) => c.status)).toContain("fail");
    expect(test.map((c) => c.message).join()).not.toContain("known failure");
  }, 20_000);
});
