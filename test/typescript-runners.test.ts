/**
 * A full `verify` of the react-node fixture with this repository's own Vitest
 * and `tsc`: the default test commands run and their results are read. Jest
 * needs installing: `toolchains/typescript.test.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolConfig } from "../src/core/config.js";
import { check, deleted, project, removed, web } from "./support/react-node.js";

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
