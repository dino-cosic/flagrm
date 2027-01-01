// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Spring placeholders, not templates
import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import { describe, expect, it } from "vitest";
import { readBaseline } from "../src/core/baseline.js";
import type { CheckId, VerifyReport } from "../src/core/types.js";
import { relativePath } from "../src/core/util.js";
import { removal } from "./support/removal.js";

const FLAG = "features.new-checkout";
const FIXTURE = path.join(import.meta.dirname, "fixtures", "java-spring");
const JAVA = "src/main/java/com/example/shop";
const PROD = "src/main/resources/application-prod.yml";
// The build and the tests need Maven: test/toolchains/java.test.ts.
const SKIP: CheckId[] = ["build", "tests"];

const files = (side: string) => globSync("**/*", { cwd: path.join(FIXTURE, side), dot: true }).sort();
const read = (side: string, rel: string) => fs.readFileSync(path.join(FIXTURE, side, rel), "utf8");

/** The baseline of before/, with after/ on top. */
async function removed() {
  const run = removal("java-spring", FLAG);
  await run.baseline({ checks: false });
  run.applyAfter();
  return run;
}

const check = (report: VerifyReport, id: CheckId) => {
  const found = report.checks.find((c) => c.id === id);
  return {
    status: found?.status,
    summary: found?.summary,
    findings: (found?.findings ?? []).filter((f) => f.severity !== "info"),
  };
};

describe("the java-spring fixture", () => {
  it("only edits or deletes files in after/, and keeps the other flag", () => {
    const before = new Set(files("before"));
    expect(files("after").filter((rel) => !before.has(rel))).toEqual([]);
    const after = files("after")
      .map((rel) => read("after", rel))
      .join("\n");
    expect(after).not.toMatch(/new-checkout|NEW_CHECKOUT|isNewCheckout/);
    for (const rel of [`${JAVA}/FeatureKeys.java`, PROD, "src/main/resources/application.yml"]) {
      expect(read("after", rel), rel).toMatch(/dark-mode|DARK_MODE/);
    }
  });

  it("records the constant, the wrapper and the @Value field", async () => {
    const run = removal("java-spring", FLAG);
    await run.baseline({ checks: false });
    const names = readBaseline(run.dir, FLAG).baseline.names.map((n) => `${n.kind} ${n.name}`);
    expect(names.sort()).toEqual(
      [`literal ${FLAG}`, "alias NEW_CHECKOUT", "wrapper isNewCheckout", "wrapper newCheckout"].sort(),
    );
  });
});

describe("verify on the java-spring fixture", () => {
  it("passes the golden result, without claiming that unused code was checked", async () => {
    const report = await (await removed()).verify(SKIP);
    expect(report.status).toBe("pass");
    expect(check(report, "leftovers")).toMatchObject({ status: "pass", findings: [] });
    expect(check(report, "dead-code")).toEqual({
      status: "skipped",
      summary: "compiler diagnostics skipped for shop: javac reports no unused code",
      findings: [],
    });
  });

  it.each([
    [PROD, "features:\n  new-checkout: true\n  dark-mode: true\n", `still configured ${FLAG}`],
    ["src/main/resources/application.properties", `${FLAG}=true\n`, `still references ${FLAG}=true`],
    [".env", "FEATURES_NEWCHECKOUT=true\n", "still references FEATURES_NEWCHECKOUT"],
    [
      "docker-compose.yml",
      "services:\n  shop:\n    environment:\n      - FEATURES_NEW_CHECKOUT=true\n",
      "still references FEATURES_NEW_CHECKOUT",
    ],
  ])("fails when %s still sets the flag", async (rel, text, message) => {
    const run = await removed();
    run.write(rel, text);
    const report = await run.verify(SKIP);
    expect(report.status).toBe("fail");
    const { status, findings } = check(report, "leftovers");
    expect(status).toBe("fail");
    expect(findings.map((f) => [relativePath(run.dir, f.file as string), f.message])).toContainEqual([rel, message]);
  });

  it("warns about the OFF bean that nothing references any more", async () => {
    const run = await removed();
    const bean = `${JAVA}/LegacyPaymentGateway.java`;
    run.write(
      bean,
      read("before", bean)
        .replace(/^@ConditionalOnProperty.*\n/m, "")
        .replace(/^import .*ConditionalOnProperty;\n/m, ""),
    );
    const { status, findings } = check(await run.verify(SKIP), "dead-code");
    expect(status).toBe("warn");
    expect(findings.map((f) => f.message)).toEqual([
      "LegacyPaymentGateway is now referenced only where it is declared: delete it if only the OFF path used it",
    ]);
  });
});
