/**
 * A full `verify` of the react-node fixture with real runners: the default test
 * commands run, their results are read, and `tsc` type-checks the web app.
 *
 * Vitest and `tsc` are this repository's own. Jest is not a dependency: CI's
 * `toolchains` job installs it, and elsewhere its half is skipped. React isn't
 * installed either, so the web app type-checks against a few declarations.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolConfig } from "../../src/core/config.js";
import type { VerifyReport } from "../../src/core/types.js";
import { removal } from "../support/removal.js";

const MODULES = path.resolve(import.meta.dirname, "..", "..", "node_modules");

// The commands run through npm, which would otherwise look for a newer npm now and then.
process.env.npm_config_update_notifier = "false";

const REACT = `declare module "react" {
  export const lazy: any;
  export const Suspense: any;
}
declare module "launchdarkly-react-client-sdk" {
  export function useFlags(): any;
}
declare namespace JSX {
  interface IntrinsicElements {
    [name: string]: any;
  }
}
`;

/** A committed repository of the fixture with `node_modules` in both projects, and a baseline that ran them. */
async function removed(adjust: (config: ToolConfig) => void) {
  const r = removal("react-node", "new-checkout", adjust);
  r.write("web/src/react.d.ts", REACT);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: r.dir });
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "declarations");
  // Ignored by the fixture's .gitignore; a junction needs no rights on Windows.
  for (const project of ["web", "api"]) fs.symlinkSync(MODULES, path.join(r.dir, project, "node_modules"), "junction");
  await r.baseline();
  r.applyAfter();
  // applyAfter drops tracked files after/ doesn't have.
  r.write("web/src/react.d.ts", REACT);
  return r;
}

const check = (report: VerifyReport, id: string) => report.checks.find((c) => c.id === id);
const deleted = (report: VerifyReport) => report.tests.flatMap((t) => t.deleted).join("\n");
const project = (config: ToolConfig, name: string) => {
  const found = config.projects.find((p) => p.name === name);
  if (!found) throw new Error(`no project ${name}`);
  return found;
};

/** `vite build` needs a page to bundle: the type-check is the part that can break. */
const web = (config: ToolConfig) => {
  project(config, "web").build = "npx --no -- tsc --noEmit";
};

describe("Vitest and tsc", () => {
  const adjust = (config: ToolConfig) => {
    web(config);
    project(config, "api").test = false;
  };

  it("passes the golden removal, with the OFF test under deleted", { timeout: 120_000 }, async () => {
    const report = await (await removed(adjust)).verify();
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(check(report, "build")?.status).toBe("pass");
    expect(check(report, "tests")?.status).toBe("pass");
    expect(deleted(report)).toContain("asks for the address first in the old checkout");
  });

  it("fails tests for a changed assertion", { timeout: 120_000 }, async () => {
    const r = await removed(adjust);
    const test = path.join(r.dir, "web/src/useCheckoutSteps.test.ts");
    r.write("web/src/useCheckoutSteps.test.ts", fs.readFileSync(test, "utf8").replace('["pay"]', '["address"]'));
    expect(check(await r.verify(), "tests")?.status).toBe("fail");
  });
});

const jest = fs.existsSync(path.join(MODULES, "jest", "package.json"));
const required = process.env.FLAGRM_REQUIRE_TOOLCHAINS === "1";

describe.skipIf(!jest && !required)("Jest", () => {
  const adjust = (config: ToolConfig) => {
    web(config);
    project(config, "web").test = false;
  };

  it("passes the golden removal, with the OFF test under deleted", { timeout: 120_000 }, async () => {
    expect(jest, "jest is not installed: npm install --no-save jest@29.7.0").toBe(true);
    const report = await (await removed(adjust)).verify();
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(check(report, "tests")?.status).toBe("pass");
    expect(deleted(report)).toContain("adds the handling fee of the old checkout");
  });

  it("fails tests for a changed assertion", { timeout: 120_000 }, async () => {
    const r = await removed(adjust);
    const test = path.join(r.dir, "api/test/checkout.test.js");
    r.write("api/test/checkout.test.js", fs.readFileSync(test, "utf8").replace("toBe(10)", "toBe(9)"));
    expect(check(await r.verify(), "tests")?.status).toBe("fail");
  });
});
