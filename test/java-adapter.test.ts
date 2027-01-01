import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAndroidBuild } from "../src/adapters/java/android.js";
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

describe("detection of Android builds", () => {
  const java = () => detected().filter(([adapter]) => adapter === "java");

  it.each([
    ['apply plugin: "com.android.application"', "build.gradle"],
    ['apply(plugin = "com.android.application")', "build.gradle.kts"],
    ['plugins {\n  id("com.android.library")\n}', "build.gradle.kts"],
    ["plugins {\n  id 'com.android.application' version '8.7.0' apply false\n}", "settings.gradle"],
    ['buildscript {\n  dependencies {\n    classpath("com.android.tools.build:gradle")\n  }\n}', "build.gradle"],
  ])("leaves out %j in %s", (text, file) => {
    write(file, text);
    expect(detected()).toEqual([]);
  });

  it("leaves out a build whose module alone applies the plugin", () => {
    write("shop/settings.gradle", "include ':app'\n");
    write("shop/app/build.gradle", "apply plugin: 'com.android.application'\n");
    expect(detected()).toEqual([]);
  });

  it.each([
    [
      'android-application = { id = "com.android.application", version.ref = "agp" }',
      "libs.plugins.android.application",
    ],
    ['androidLib = "com.android.library:8.7.0"', "libs.plugins.androidLib"],
  ])("leaves out a catalog plugin %j used by alias", (entry, alias) => {
    write("gradle/libs.versions.toml", `[versions]\nagp = "8.7.0"\n\n[plugins]\n${entry}\n`);
    write("settings.gradle.kts", 'include(":app")\n');
    write("app/build.gradle.kts", `plugins {\n  alias(${alias})\n}\n`);
    expect(detected()).toEqual([]);
  });

  it("isn't fooled by comments, strings or other mentions of android", () => {
    write(
      "gradle/libs.versions.toml",
      '[plugins]\n# android = { id = "com.android.application" }\nspring = { id = "org.springframework.boot" }\n',
    );
    write(
      "build.gradle",
      [
        "plugins {",
        "  id 'java'",
        "  // id 'com.android.application'",
        "  alias(libs.plugins.spring)",
        "}",
        '/* apply plugin: "com.android.library" */',
        "println 'apply plugin: \"com.android.application\"'",
        "dependencies {",
        "  implementation 'com.google.guava:guava:33.0-android'",
        "  implementation 'com.android.tools.build:gradle:8.7.0'",
        "}",
      ].join("\n"),
    );
    expect(detected()).toEqual([["java", ".", "build.gradle"]]);
  });

  it("keeps a plain Gradle build and a Maven project beside an Android one", () => {
    write("mobile/build.gradle", "apply plugin: 'com.android.application'\n");
    write("server/build.gradle", "plugins {\n  id 'java'\n}\n");
    write("legacy/pom.xml");
    expect(java()).toEqual([
      ["java", "legacy", "legacy/pom.xml"],
      ["java", "server", "server/build.gradle"],
    ]);
  });

  const APP = "apply plugin: 'com.android.application'\n";
  const JAVA_BUILD = "plugins {\n  id 'java'\n}\n";
  /** An Android build of its own, as the React Native and Capacitor templates have it. */
  const androidBuild = (dir: string) => {
    write(`${dir}/settings.gradle`, "include ':app'\n");
    write(`${dir}/build.gradle`, "buildscript { dependencies { classpath 'com.android.tools.build:gradle:8.7.2' } }\n");
    write(`${dir}/app/build.gradle`, APP);
  };

  it.each([
    ["mobile", ["mobile"]],
    ["web/android", ["web/android"]],
    ["sample", ["sample"]],
  ])("keeps a backend at the root with an Android build in %s", (_name, dirs) => {
    write("settings.gradle", "rootProject.name = 'backend'\n");
    write("build.gradle", JAVA_BUILD);
    for (const dir of dirs) androidBuild(dir);
    expect(java()).toEqual([["java", ".", "build.gradle"]]);
  });

  it("keeps a backend at the root with an Android example it doesn't include", () => {
    write("settings.gradle", "");
    write("build.gradle", JAVA_BUILD);
    write("example/build.gradle", APP);
    expect(java()).toEqual([["java", ".", "build.gradle"]]);
  });

  it.each([
    "id 'java'",
    'id("java-library")',
    "id 'application'",
    "id 'war'",
    "id 'groovy'",
    "id 'org.springframework.boot' version '3.5.0'",
    'id("org.jetbrains.kotlin.jvm")',
    'kotlin("jvm")',
    "java",
    "`java-library`",
    "application",
    "alias(libs.plugins.spring.boot)",
  ])("keeps a build that mixes Android with a module applying %s", (plugin) => {
    write("gradle/libs.versions.toml", '[plugins]\nspring-boot = { id = "org.springframework.boot" }\n');
    write("settings.gradle.kts", 'include(":app", ":core")\n');
    write("app/build.gradle", APP);
    write("core/build.gradle.kts", `plugins {\n  ${plugin}\n}\n`);
    expect(java()).toEqual([["java", ".", "settings.gradle.kts"]]);
  });

  it.each(["plugins { java }\n", "subprojects { apply plugin: 'java' }\n", 'apply(plugin = "java-library")\n'])(
    "keeps a build whose root alone says %j",
    (root) => {
      write("build.gradle.kts", root);
      write("app/build.gradle", APP);
      expect(java()).toEqual([["java", ".", "build.gradle.kts"]]);
    },
  );

  it("keeps a build with a module that only a convention plugin describes", () => {
    write("settings.gradle", "include ':app', ':server'\n");
    write("app/build.gradle", APP);
    write("server/build.gradle", "plugins {\n  id 'shop.jvm-conventions'\n}\n");
    expect(java()).toEqual([["java", ".", "settings.gradle"]]);
  });

  it.each([
    'apply from: "$rootDir/gradle/java.gradle"',
    'apply(from = "../gradle/java.gradle.kts")',
    "apply<JavaPlugin>()",
    "apply plugin: JavaPlugin",
    "apply(plugin = libs.plugins.acme.get().pluginId)",
  ])("keeps a build with a module that says %s", (line) => {
    write("settings.gradle", "include ':app', ':server'\n");
    write("app/build.gradle", APP);
    write("server/build.gradle", `${line}\n`);
    expect(java()).toEqual([["java", ".", "settings.gradle"]]);
  });

  it.each([
    'subprojects { if (name == "server") { apply from: "java.gradle" } }',
    "allprojects { apply<JavaPlugin>() }",
    "subprojects { apply plugin: JavaPlugin }",
    "subprojects { if (name == 'server') apply plugin: 'com.acme.java-service' }",
  ])("keeps a build whose root says %s", (line) => {
    write("build.gradle", `${line}\n`);
    write("app/build.gradle", APP);
    expect(java()).toEqual([["java", ".", "build.gradle"]]);
  });

  it("leaves out a build whose blocks give every project only Android plugins", () => {
    write("build.gradle", "subprojects { apply plugin: 'com.android.library' }\napply from: 'variables.gradle'\n");
    write("app/build.gradle", APP);
    expect(detected()).toEqual([]);
  });

  it.each([
    [
      "React Native",
      'apply plugin: "com.android.application"\napply plugin: "com.facebook.react"\napply from: file("../../node_modules/@react-native-community/cli-platform-android/native_modules.gradle")\n',
    ],
    [
      "Capacitor",
      "apply plugin: 'com.android.application'\nrepositories { flatDir { dirs 'libs' } }\napply from: 'capacitor.build.gradle'\ntry {\n  apply plugin: 'com.google.gms.google-services'\n} catch (Exception e) {}\n",
    ],
  ])("leaves out a %s app module that has apply from", (_name, module) => {
    write("android/settings.gradle", "include ':app'\n");
    write(
      "android/build.gradle",
      'buildscript { dependencies { classpath "com.android.tools.build:gradle:8.7.2" } }\napply from: "variables.gradle"\n',
    );
    write("android/app/build.gradle", module);
    expect(detected()).toEqual([]);
  });

  it("applies nothing with apply false", () => {
    write(
      "build.gradle",
      "plugins {\n  id 'java' apply false\n  id 'org.springframework.boot' version '3' apply false\n}\n",
    );
    write("app/build.gradle", APP);
    expect(detected()).toEqual([]);
  });

  it("keeps a build that only declares the Android plugin beside a Java module", () => {
    write("build.gradle", "plugins {\n  id 'com.android.application' apply false\n}\n");
    write("core/build.gradle", JAVA_BUILD);
    expect(java()).toEqual([["java", ".", "build.gradle"]]);
  });

  it("finds a Java build of its own below an Android app at the root", () => {
    write("settings.gradle", "include ':app'\n");
    write("app/build.gradle", APP);
    write("server/settings.gradle", "");
    write("server/build.gradle", JAVA_BUILD);
    expect(detected()).toEqual([["java", "server", "server/build.gradle"]]);
  });

  it("doesn't take an Android build's own plugin build for a project", () => {
    write("settings.gradle.kts", 'includeBuild("build-logic")\ninclude(":app")\n');
    write("app/build.gradle", APP);
    write("build-logic/settings.gradle.kts", "");
    write("build-logic/convention/build.gradle.kts", "plugins {\n  `kotlin-dsl`\n}\n");
    write("buildSrc/build.gradle.kts", "plugins {\n  `kotlin-dsl`\n}\n");
    expect(detected()).toEqual([]);
  });

  it("keeps a build with a file it can't read", () => {
    const text = (file: string) => (file.endsWith("build.gradle") ? APP : undefined);
    const files = [path.join(tmp, "build.gradle"), path.join(tmp, "core", "build.gradle.kts")];
    expect(isAndroidBuild(tmp, files, text)).toBe(false);
    expect(isAndroidBuild(tmp, files.slice(0, 1), text)).toBe(true);
  });

  it("gives a React Native repository only its JavaScript project", () => {
    write("package.json", JSON.stringify({ dependencies: { react: "19.0.0", "react-native": "0.80.0" } }));
    write("android/settings.gradle", "include ':app'\n");
    write(
      "android/build.gradle",
      'buildscript {\n  dependencies {\n    classpath("com.android.tools.build:gradle")\n  }\n}\napply plugin: "com.facebook.react.rootproject"\n',
    );
    write("android/app/build.gradle", 'apply plugin: "com.android.application"\n');
    expect(detected()).toEqual([["typescript", ".", "package.json"]]);
  });

  it("reads large build files in linear time", () => {
    const space = " ".repeat(200_000);
    write(
      "build.gradle",
      `id${space}x\napply${space}x\nclasspath${space}x\nalias${space}x\n${"id ".repeat(100_000)}\n${"id 'x' ".repeat(20_000)}\n${"subprojects { apply from: x } ".repeat(20_000)}\n${"plugins { ".repeat(20_000)}${" }".repeat(20_000)}`,
    );
    write("gradle/libs.versions.toml", `a = {${"{".repeat(200_000)}\n${space}x\n`);
    const started = Date.now();
    expect(detected()).toEqual([["java", ".", "build.gradle"]]);
    expect(Date.now() - started).toBeLessThan(5_000);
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
