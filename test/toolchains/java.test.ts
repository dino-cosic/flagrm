/**
 * The java-spring removal with real Maven and Gradle: the default commands, the
 * result files they write and the names those give the tests.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { VerifyReport } from "../../src/core/types.js";
import { type Removal, removal } from "../support/removal.js";
import { withToolchain } from "../support/toolchain.js";

const FLAG = "features.new-checkout";
const TEST = "src/test/java/com/example/shop/CheckoutServiceTest.java";
/** The first run downloads Spring Boot and JUnit. */
const TIMEOUT = 900_000;

const BUILD_GRADLE = `plugins {
    id 'java'
}

repositories {
    mavenCentral()
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:3.5.16')
    implementation 'org.springframework.boot:spring-boot-starter'
    testImplementation 'org.springframework.boot:spring-boot-starter-test'
    testRuntimeOnly 'org.junit.platform:junit-platform-launcher'
}

// Spring needs the parameter names, as its Maven parent compiles them in.
tasks.withType(JavaCompile).configureEach {
    options.compilerArgs << '-parameters'
}

tasks.named('test') {
    useJUnitPlatform()
}
`;

/** The status, the failed tests and each run, for a message when an assertion fails. */
const explain = (report: VerifyReport) => JSON.stringify({ checks: report.checks, tests: report.tests }, null, 2);

/** A baseline with its build and tests, then the golden result. */
async function removed(run: Removal, adjust: () => void = () => {}) {
  adjust();
  await run.baseline();
  run.applyAfter();
  adjust();
}

function expectRemoval(report: VerifyReport, rows: RegExp) {
  expect(report.status, explain(report)).toBe("pass");
  const [tests] = report.tests;
  expect(tests.unexplained, explain(report)).toEqual([]);
  for (const gone of [/usesTheLegacyCheckoutWhenOff/, /usesTheLegacyGatewayWhenOff/, rows]) {
    expect(
      tests.deleted.some((name) => gone.test(name)),
      `${gone} in ${explain(report)}`,
    ).toBe(true);
  }
  expect(tests.after).toBeGreaterThan(0);
}

/** A test that fails: the command must not exit 0. */
async function expectFailure(run: Removal) {
  const file = path.join(run.dir, TEST);
  run.write(TEST, fs.readFileSync(file, "utf8").replace('"new:100"', '"other:100"'));
  const report = await run.verify();
  expect(report.status, explain(report)).toBe("fail");
  expect(report.runs.find((r) => r.check === "test")?.exitCode, explain(report)).not.toBe(0);
  expect(report.tests[0].newFailures.join(), explain(report)).toContain("usesTheNewCheckout");
}

/**
 * The test matrix's runners have Java, Maven and Gradle too, with Java 17 as the
 * default: in CI only the `toolchains` job, which sets up Java 21, runs these.
 */
function withJava(programs: string[], name: string, suite: () => void): void {
  if (process.env.CI && process.env.FLAGRM_REQUIRE_TOOLCHAINS !== "1") describe.skip(name, suite);
  else withToolchain(programs, name, suite);
}

withJava(["java", "mvn"], "a Spring removal with Maven", () => {
  it(
    "passes with the OFF tests and the dropped row deleted, and fails on a failed test",
    async () => {
      const run = removal("java-spring", FLAG);
      await removed(run);
      expectRemoval(await run.verify(), /keepsTheAmount.*\[2\]/);
      await expectFailure(run);
    },
    TIMEOUT,
  );
});

withJava(["java", "gradle"], "a Spring removal with Gradle", () => {
  it(
    "reads results on every run, and fails on a failed test",
    async () => {
      const run = removal("java-spring", FLAG);
      // The same sources as a Gradle project; after/ brings the pom.xml back.
      await removed(run, () => {
        fs.rmSync(path.join(run.dir, "pom.xml"));
        run.write("settings.gradle", "rootProject.name = 'shop'\n");
        run.write("build.gradle", BUILD_GRADLE);
      });
      // Gradle names a parameterized row by its display name alone.
      const first = await run.verify();
      expectRemoval(first, /\[2\].*false/);
      // The same tree again: up-to-date tasks and the build cache must not leave it without results.
      const second = await run.verify();
      expectRemoval(second, /\[2\].*false/);
      expect(second.tests[0].after).toBe(first.tests[0].after);
      await expectFailure(run);
    },
    TIMEOUT,
  );
});
