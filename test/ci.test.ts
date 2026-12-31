import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

interface Job {
  "runs-on": string;
  env?: Record<string, unknown>;
  steps: Array<{ uses?: string; run?: string }>;
}

const ci = YAML.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "..", ".github", "workflows", "ci.yml"), "utf8"),
) as { jobs: Record<string, Job> };

describe("CI", () => {
  it("runs the toolchain tests where a missing toolchain fails", () => {
    const job = ci.jobs.toolchains;
    expect(job?.["runs-on"]).toBe("ubuntu-latest");
    expect(String(job?.env?.FLAGRM_REQUIRE_TOOLCHAINS)).toBe("1");
    expect(job?.steps.map((s) => s.run)).toContain("npx vitest run test/toolchains --passWithNoTests");
  });

  it("pins every action to a commit", () => {
    const uses = Object.values(ci.jobs).flatMap((job) => job.steps.flatMap((s) => (s.uses ? [s.uses] : [])));
    expect(uses.filter((u) => !/@[0-9a-f]{40}$/.test(u))).toEqual([]);
  });
});
