/**
 * A full `verify` of the react-node fixture with a real Jest. It is not a
 * dependency of flagrm: `npm install --no-save jest@29.7.0` puts it in
 * `node_modules/.bin`, which `npx` and `npm test` have on PATH.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { ToolConfig } from "../../src/core/config.js";
import { check, deleted, project, removed, web } from "../support/react-node.js";
import { withToolchain } from "../support/toolchain.js";

withToolchain(["jest"], "Jest", () => {
  const adjust = (config: ToolConfig) => {
    web(config);
    project(config, "web").test = false;
  };

  it("passes the golden removal, with the OFF test under deleted", { timeout: 120_000 }, async () => {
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
