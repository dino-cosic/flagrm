import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { javaCommands } from "../src/adapters/java/index.js";
import { ADAPTER_DEFAULTS } from "../src/core/adapter-defaults.js";
import { ADAPTER_IDS } from "../src/core/config.js";
import { projectCommands } from "../src/core/config-snapshot.js";
import { detectProjects } from "../src/core/detect.js";
import { runDoctor } from "../src/core/doctor.js";
import { configTemplate } from "../src/core/install.js";
import { getAdapter } from "../src/core/registry.js";
import type { CheckId } from "../src/core/types.js";
import { projectContext } from "./support/projects.js";
import { removal } from "./support/removal.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-java-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text = "") => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const detected = () => detectProjects(tmp).map((p) => [p.adapter, p.path, p.marker]);

describe("registration and defaults", () => {
  it("lists java before generic, with the Spring annotation as its attribute", () => {
    expect(ADAPTER_IDS.indexOf("java")).toBeLessThan(ADAPTER_IDS.indexOf("generic"));
    expect(ADAPTER_DEFAULTS.java).toEqual({
      methods: ["isEnabled", "isFeatureEnabled", "boolVariation", "getBooleanValue", "isActive", "isOn"],
      attributes: ["ConditionalOnProperty", "ConditionalOnBooleanProperty"],
    });
  });
});

describe("detection", () => {
  it("makes one project of a multi-module Maven build", () => {
    write("pom.xml");
    for (const module of ["api", "core", "web"]) write(`${module}/pom.xml`);
    expect(detected()).toEqual([["java", ".", "pom.xml"]]);
  });

  it("finds Gradle builds outside Maven projects only", () => {
    write("maven/pom.xml");
    write("maven/sub/build.gradle");
    write("gradle/settings.gradle.kts");
    write("gradle/app/build.gradle.kts");
    write("other/build.gradle");
    expect(detected()).toEqual([
      ["java", "maven", "maven/pom.xml"],
      ["java", "gradle", "gradle/settings.gradle.kts"],
      ["java", "other", "other/build.gradle"],
    ]);
  });

  it("writes the project's default commands as comments", () => {
    write("pom.xml");
    const template = configTemplate(detectProjects(tmp), undefined, tmp);
    expect(template).toContain("    adapter: java\n    path: .\n    # build: mvn -B test-compile\n");
    expect(template).toContain("    # test: mvn -B test --fail-at-end\n");
    expect(template).toContain("    # testResults: ./**/target/surefire-reports/TEST-*.xml\n");
  });
});

describe("javaCommands", () => {
  const surefire = () => path.join(tmp, "**/target/surefire-reports/TEST-*.xml");
  const gradleResults = () => path.join(tmp, "**/build/test-results/test/*.xml");

  it.each([
    ["linux", [], "mvn"],
    ["win32", [], "mvn"],
    ["linux", ["mvnw", "mvnw.cmd"], "./mvnw"],
    ["win32", ["mvnw", "mvnw.cmd"], "mvnw.cmd"],
  ] as const)("Maven on %s with %j starts %s", (platform, wrappers, program) => {
    write("pom.xml");
    for (const wrapper of wrappers) write(wrapper);
    expect(javaCommands(tmp, platform)).toEqual({
      build: `${program} -B test-compile`,
      test: `${program} -B test --fail-at-end`,
      testResults: surefire(),
    });
  });

  it.each([
    ["linux", [], "gradle"],
    ["win32", [], "gradle"],
    ["linux", ["gradlew", "gradlew.bat"], "./gradlew"],
    ["win32", ["gradlew", "gradlew.bat"], "gradlew.bat"],
  ] as const)("Gradle on %s with %j starts %s", (platform, wrappers, program) => {
    write("build.gradle.kts");
    for (const wrapper of wrappers) write(wrapper);
    expect(javaCommands(tmp, platform)).toEqual({
      build: `${program} testClasses`,
      test: `${program} --no-build-cache cleanTest test --continue`,
      testResults: gradleResults(),
    });
  });

  it("has none without a build file", () => {
    expect(javaCommands(tmp, "linux")).toEqual({});
  });

  it("is what an unconfigured project runs", () => {
    write("pom.xml");
    const ctx = projectContext("java", tmp);
    expect(projectCommands(getAdapter("java"), ctx)).toMatchObject(javaCommands(tmp, process.platform));
  });
});

describe("scanned files", () => {
  const scanned = () => projectContext("java", tmp).files.map((f) => path.relative(tmp, f).split(path.sep).join("/"));

  it("keeps a package named build and leaves build output out", () => {
    const kept = [
      "src/main/java/com/x/build/Plan.java",
      "src/main/kotlin/com/x/Cart.kt",
      "build.gradle.kts",
      "src/main/resources/application.yml",
      "src/main/resources/templates/cart.html",
      "pom.xml",
      ".env",
      "docker/.env.prod",
      "bin/Seed.java",
    ];
    const dropped = [
      "build/classes/A.java",
      "build/generated/B.java",
      "build/resources/main/application.yml",
      "target/classes/application.yml",
      "bin/main/application.yml",
      "bin/test/C.java",
      "out/production/D.java",
      "out/test/application.yml",
    ];
    for (const rel of [...kept, ...dropped]) write(rel);
    expect(scanned().sort()).toEqual([...kept].sort());
  });
});

describe("unused code", () => {
  it("is skipped with the reason", async () => {
    expect(getAdapter("java").unusedDiagnostics?.(projectContext("java", tmp), undefined as never)).toEqual({
      skipped: "javac reports no unused code",
    });
  });

  it("doesn't read as a pass after a change to a Java project", async () => {
    const run = removal("generic-go", "new-checkout", (config) => {
      for (const project of config.projects)
        Object.assign(project, { adapter: "java", build: false, test: false, globs: ["**/*.go"] });
    });
    await run.baseline({ checks: false });
    run.applyAfter();
    const skip: CheckId[] = ["build", "tests"];
    const check = (await run.verify(skip)).checks.find((c) => c.id === "dead-code");
    expect(check?.status).toBe("skipped");
    expect(check?.summary).toBe("compiler diagnostics skipped for svc: javac reports no unused code");
  });
});

describe("doctor", () => {
  it("says where a test command of one's own writes results", async () => {
    write("pom.xml");
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: java, path: ., test: node -v }\n");
    const messages = (await runDoctor(tmp)).checks.flatMap((c) => [c.message, ...(c.details ?? [])]).join("\n");
    expect(messages).toContain("fix: set testResults: ./**/target/surefire-reports/TEST-*.xml");
  });
});
