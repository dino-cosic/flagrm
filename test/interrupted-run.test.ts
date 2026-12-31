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
else if (ending.startsWith("missing:")) { const [, names, code] = ending.split(":"); for (const c of names.split("+")) console.log("sh: line 1: " + c + ": command not found"); process.exit(Number(code ?? 1)); }
else if (ending === "docker") { console.log("Cannot connect to the Docker daemon"); process.exit(1); }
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

describe("a setup problem in the log of a run with only known failures", () => {
  const baselineShows = async (ending: string) => {
    mode(`known!,other ${ending}`);
    await baseline();
  };
  const verifyShows = async (ending: string) => {
    mode(`known!,other ${ending}`);
    const { status, messages } = await tests();
    return { status, news: messages.filter((m) => m.startsWith("new setup problem")) };
  };

  it.each([
    ["the same lines in another order", "missing:e2e-runner+reporter", "missing:reporter+e2e-runner"],
    ["one line of two, the removal having deleted a test", "missing:e2e-runner+reporter", "missing:reporter"],
  ])("says nothing new about %s", async (_, before, now) => {
    await baselineShows(before);
    expect(await verifyShows(now)).toEqual({ status: "warn", news: [] });
  });

  // A line in a log is no proof that tests were skipped: warn, and leave the known failure known.
  it.each([
    ["a name that varies from run to run", "missing:tool-a81f", "missing:tool-9c02", "tool-9c02"],
    ["a Docker message the known failure now prints", "exit", "docker", "Docker is not running"],
    ["a command that a test now logs as not found", "exit", "missing:x", "`x` is not installed"],
  ])("only warns about %s", async (_, before, now, named) => {
    await baselineShows(before);
    const { status, news } = await verifyShows(now);
    expect(status).toBe("warn");
    expect(news).toEqual([expect.stringContaining(named)]);
  });

  it.each([126, 127])("fails when the shell couldn't run the command (%i)", async (code) => {
    await baselineShows("exit");
    expect((await verifyShows(`missing:e2e-runner:${code}`)).status).toBe("fail");
  });

  it("keeps the failure known when the baseline ended with that code too", async () => {
    await baselineShows("missing:e2e-runner:127");
    expect(await verifyShows("missing:e2e-runner:127")).toEqual({ status: "warn", news: [] });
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
