import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// `withToolchain` decides while a file is collected, so it is run by a vitest of its own, on a temp directory.

const ROOT = path.resolve(import.meta.dirname, "..");
const HELPER = pathToFileURL(path.join(ROOT, "test", "support", "toolchain.ts")).href;
const VITEST = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");

let tmp: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-toolchain-")));
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  // On PATH, but its version command fails.
  for (const [program, status] of [
    ["flagrm-broken", 1],
    ["flagrm-working", 0],
  ] as const) {
    if (process.platform === "win32") fs.writeFileSync(path.join(bin, `${program}.cmd`), `@exit /b ${status}\r\n`);
    else fs.writeFileSync(path.join(bin, program), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 });
  }
  const suite = (name: string, ...programs: string[]) =>
    `withToolchain(${JSON.stringify(programs)}, "${name}", () => { it("runs", () => {}); });`;
  fs.writeFileSync(
    path.join(tmp, "probe.test.ts"),
    [
      `import { withToolchain } from ${JSON.stringify(HELPER)};`,
      suite("available", "node", "flagrm-working"),
      suite("missing", "flagrm-no-such-program"),
      suite("broken", "flagrm-broken"),
      suite("one of two", "node", "flagrm-broken"),
    ].join("\n"),
  );
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Each test of the probe file as `<suite> <test> <status>`. */
function probe(required: string, ci = ""): { exit: number | null; tests: string[] } {
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const report = path.join(tmp, `report${required}${ci}.json`);
  const run = spawnSync(
    process.execPath,
    [VITEST, "run", "--root", tmp, "--globals", "--reporter=json", `--outputFile=${report}`],
    {
      cwd: tmp,
      env: {
        ...process.env,
        [pathKey]: `${path.join(tmp, "bin")}${path.delimiter}${process.env[pathKey]}`,
        FLAGRM_REQUIRE_TOOLCHAINS: required,
        CI: ci,
      },
    },
  );
  const json = JSON.parse(fs.readFileSync(report, "utf8")) as {
    testResults: Array<{ assertionResults: Array<{ fullName: string; status: string }> }>;
  };
  return {
    exit: run.status,
    tests: json.testResults.flatMap((file) => file.assertionResults.map((t) => `${t.fullName} ${t.status}`)),
  };
}

describe("withToolchain", () => {
  it("skips a suite whose program is missing or fails its version command", () => {
    expect(probe("")).toEqual({
      exit: 0,
      tests: ["available runs passed", "missing runs skipped", "broken runs skipped", "one of two runs skipped"],
    });
  });

  it("skips every suite in CI without FLAGRM_REQUIRE_TOOLCHAINS=1, whatever is installed", () => {
    expect(probe("", "true")).toEqual({
      exit: 0,
      tests: ["available runs skipped", "missing runs skipped", "broken runs skipped", "one of two runs skipped"],
    });
  });

  it("runs what is installed and fails the rest in the CI job that requires them", () => {
    expect(probe("1", "true").tests.slice(0, 2)).toEqual(["available runs passed", "missing has its toolchain failed"]);
  });

  it("fails it with FLAGRM_REQUIRE_TOOLCHAINS=1", () => {
    expect(probe("1")).toEqual({
      exit: 1,
      tests: [
        "available runs passed",
        "missing has its toolchain failed",
        "broken has its toolchain failed",
        "one of two has its toolchain failed",
      ],
    });
  });
});
