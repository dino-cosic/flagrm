import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { configSnapshot } from "../src/core/config-snapshot.js";
import { detectProjects } from "../src/core/detect.js";
import { runDoctor } from "../src/core/doctor.js";
import { configTemplate, initProject } from "../src/core/install.js";
import { resolveProjects } from "../src/core/registry.js";
import type { CheckId, VerifyReport } from "../src/core/types.js";
import { verifyFlag } from "../src/core/verify/index.js";

// What `angular`, `dotnet` and `generic` projects get today: detection, the config template, scanned files,
// defaults and verify's findings. The language adapters move this behind `Adapter`, so these go through public
// behavior only. Don't change an assertion, except for a fix that CHANGELOG.md names.

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-hooks-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(files: Record<string, string>, root = tmp): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

const lines = (...all: string[]) => `${all.join("\n")}\n`;
const posix = (text: string) => text.split(path.sep).join("/");

function workspace() {
  return resolveProjects(loadConfig({}, tmp));
}

/** A config with one project at the root per entry; the entry's lines go under it. */
function config(projects: Record<string, string[]>): void {
  write({
    "flagrm.config.yaml": lines(
      "projects:",
      ...Object.entries(projects).flatMap(([adapter, keys]) => [
        `  - name: ${adapter}`,
        `    adapter: ${adapter}`,
        "    path: .",
        ...keys.map((key) => `    ${key}`),
      ]),
    ),
  });
}

describe("project detection", () => {
  it("finds an Angular workspace beside a solution, and nothing for their manifests", () => {
    write({
      "frontend/angular.json": "{}",
      "frontend/package.json": '{ "dependencies": { "@angular/core": "20.0.0" } }',
      "frontend/tsconfig.json": "{}",
      "frontend/e2e/angular.json": "{}",
      "backend/Backend.sln": "",
      "backend/src/Api/Api.csproj": "",
      "backend/tools/Tools.sln": "",
      "package.json": '{ "devDependencies": { "husky": "9.0.0" } }',
      "node_modules/x/angular.json": "{}",
      "dist/angular.json": "{}",
      "bin/Old.sln": "",
      "obj/Old.sln": "",
      "a/b/c/d/Deep.sln": "",
    });
    expect(detectProjects(tmp)).toStrictEqual([
      {
        name: "frontend",
        adapter: "angular",
        path: "frontend",
        marker: "frontend/angular.json",
        testRunner: { kind: "unknown" },
      },
      { name: "backend", adapter: "dotnet", path: "backend", marker: "backend/Backend.sln" },
    ]);
  });

  it("takes the common directory of .csproj files when there is no solution", () => {
    write({
      "services/Api/Api.csproj": "",
      "services/Domain/Domain.csproj": "",
      "services/Domain/obj/Generated.csproj": "",
    });
    expect(detectProjects(tmp)).toStrictEqual([
      { name: "services", adapter: "dotnet", path: "services", marker: "services/Api/Api.csproj" },
    ]);
  });

  it("finds every top-level solution (.sln and .slnx) and keeps project names apart", () => {
    write({ "app/angular.json": "{}", "app/App.slnx": "", "other/Other.sln": "" });
    expect(detectProjects(tmp).map((p) => `${p.name} ${p.adapter} ${p.marker}`)).toEqual([
      "app angular app/angular.json",
      "app-dotnet dotnet app/App.slnx",
      "other dotnet other/Other.sln",
    ]);
  });
});

describe("config template", () => {
  it("writes an Angular project", () => {
    const template = configTemplate(
      [
        {
          name: "web",
          adapter: "angular",
          path: "web",
          marker: "web/angular.json",
          testRunner: { kind: "unknown" },
        },
      ],
      undefined,
      tmp,
    );
    expect(template).toMatchInlineSnapshot(`
      "# flagrm configuration, used by the flagrm agent skills (Claude Code, GitHub Copilot, Codex).
      # Paths are relative to this file. build/test commands run inside each project's path.
      projects:
        - name: web
          adapter: angular
          path: ./web
          # build: npx ng build
          # test: npx ng test --watch=false
          # testResults: ./web/test-results/junit.xml   # JUnit XML, TRX or Jest JSON, so verify can compare tests
          # to get test results: make the test runner write JUnit XML, TRX or Jest JSON and point testResults at the file
          # methods: [isEnabled, isFeatureEnabled, hasFeature, getFlag, isOn]   # flag evaluation methods (defaults shown)
        # Any other stack: the generic adapter
        # - name: service
        #   adapter: generic
        #   path: ./service
        #   globs: ['**/*.go', 'config/**/*.yaml']
        #   methods: [IsEnabled]

      # Optional: extra globs, unioned with the built-in ignore list / language globs
      # exclude: ['**/Migrations/**', '**/*.g.cs']
      # include: ['**/*.razor.cs']
      "
    `);
  });

  it("writes the test command of a detected runner", () => {
    write({ "angular.json": "{}", "vitest.config.ts": "" });
    const template = configTemplate(detectProjects(tmp), ["claude-code"], tmp);
    expect(template.replaceAll(path.basename(tmp), "<dir>")).toMatchInlineSnapshot(`
      "# flagrm configuration, used by the flagrm agent skills (Claude Code, GitHub Copilot, Codex).
      # Paths are relative to this file. build/test commands run inside each project's path.
      # The AI coding tools \`flagrm init\` and \`flagrm update\` set up.
      tools: [claude-code]
      projects:
        - name: <dir>
          adapter: angular
          path: .
          # build: npx ng build
          # test: npx vitest run --reporter=default --reporter=junit --outputFile.junit=".flagrm/test-results/<dir>/junit.xml"
          # testResults: ./.flagrm/test-results/<dir>/junit.xml   # the default test command writes these
          # methods: [isEnabled, isFeatureEnabled, hasFeature, getFlag, isOn]   # flag evaluation methods (defaults shown)
        # Any other stack: the generic adapter
        # - name: service
        #   adapter: generic
        #   path: ./service
        #   globs: ['**/*.go', 'config/**/*.yaml']
        #   methods: [IsEnabled]

      # Optional: extra globs, unioned with the built-in ignore list / language globs
      # exclude: ['**/Migrations/**', '**/*.g.cs']
      # include: ['**/*.razor.cs']
      "
    `);
  });

  it("writes a .NET project", () => {
    const template = configTemplate(
      [{ name: "api", adapter: "dotnet", path: ".", marker: "Shop.sln" }],
      undefined,
      tmp,
    );
    expect(template).toMatchInlineSnapshot(`
      "# flagrm configuration, used by the flagrm agent skills (Claude Code, GitHub Copilot, Codex).
      # Paths are relative to this file. build/test commands run inside each project's path.
      projects:
        - name: api
          adapter: dotnet
          path: .
          # build: dotnet build Shop.sln --no-incremental
          # test: dotnet test Shop.sln --logger trx
          # testResults: ./**/TestResults/*.trx
          # methods: [IsEnabledAsync, IsEnabled, IsFeatureEnabled, BoolVariation, GetFeatureFlag, GetValue<bool>]
          # attributes: [FeatureGate, Feature]
        # Any other stack: the generic adapter
        # - name: service
        #   adapter: generic
        #   path: ./service
        #   globs: ['**/*.go', 'config/**/*.yaml']
        #   methods: [IsEnabled]

      # Optional: extra globs, unioned with the built-in ignore list / language globs
      # exclude: ['**/Migrations/**', '**/*.g.cs']
      # include: ['**/*.razor.cs']
      "
    `);
  });

  it("writes the example projects when nothing is detected", () => {
    expect(configTemplate([], undefined, tmp)).toMatchInlineSnapshot(`
      "# flagrm configuration, used by the flagrm agent skills (Claude Code, GitHub Copilot, Codex).
      # Paths are relative to this file. build/test commands run inside each project's path.
      projects:
        - name: frontend
          adapter: angular
          path: ./frontend
          # build: npx ng build
          # test: npx ng test --watch=false
          # testResults: ./frontend/test-results/junit.xml   # JUnit XML, TRX or Jest JSON, so verify can compare tests
          # to get test results: make the test runner write JUnit XML, TRX or Jest JSON and point testResults at the file
          # methods: [isEnabled, isFeatureEnabled, hasFeature, getFlag, isOn]   # flag evaluation methods (defaults shown)
        - name: backend
          adapter: dotnet
          path: ./backend
          # build: dotnet build Backend.sln --no-incremental
          # test: dotnet test Backend.sln --logger trx
          # testResults: ./backend/**/TestResults/*.trx
          # methods: [IsEnabledAsync, IsEnabled, IsFeatureEnabled, BoolVariation, GetFeatureFlag, GetValue<bool>]
          # attributes: [FeatureGate, Feature]
        # Any other stack: the generic adapter
        # - name: service
        #   adapter: generic
        #   path: ./service
        #   globs: ['**/*.go', 'config/**/*.yaml']
        #   methods: [IsEnabled]

      # Optional: extra globs, unioned with the built-in ignore list / language globs
      # exclude: ['**/Migrations/**', '**/*.g.cs']
      # include: ['**/*.razor.cs']
      "
    `);
  });

  it("is left alone by init, also for a Go module on the generic adapter", () => {
    const text = lines("tools: [claude-code]", "projects:", "  - name: svc", "    adapter: generic", "    path: .");
    write({ "flagrm.config.yaml": text, "go.mod": "module example.com/svc\n" });
    initProject(tmp, ["claude-code"]);
    expect(fs.readFileSync(path.join(tmp, "flagrm.config.yaml"), "utf8")).toBe(text);
    expect(configSnapshot(workspace()).projects[0].test?.command).toBe("go test ./...");
  });
});

// One tree with something for, and something to skip for, each adapter.
const MIXED_TREE = [
  "src/app.ts",
  "src/app.d.ts",
  "src/app.tsx",
  "src/app.js",
  "src/app.mjs",
  "src/app.cjs",
  "src/app.mts",
  "src/app.html",
  "src/App.vue",
  "src/App.svelte",
  "src/Api.cs",
  "src/Page.cshtml",
  "src/Page.razor",
  "src/Main.kt",
  "src/build.gradle.kts",
  "src/Main.java",
  "src/Main.scala",
  "src/main.go",
  "src/main.py",
  "src/main.rb",
  "src/main.rs",
  "src/main.php",
  "src/main.swift",
  "src/main.dart",
  "src/main.c",
  "src/main.h",
  "src/main.cc",
  "src/main.cpp",
  "src/main.hpp",
  "src/README.md",
  "src/styles.css",
  "src/settings.json",
  "src/appsettings.json",
  "src/appsettings.Development.json",
  "src/flags.yaml",
  "src/flags.yml",
  "src/flags.toml",
  "src/flags.properties",
  "src/flags.ini",
  "src/flags.xml",
  "src/Migrations/001_Init.cs",
  "src/Migrations/001_Init.Designer.cs",
  "src/Migrations/AppModelSnapshot.cs",
  ".env",
  ".env.local",
  "src/.env",
  ".hidden/secret.ts",
  "package-lock.json",
  "build/output.ts",
  "build/output.html",
  "build/Output.cs",
  "bin/seed.js",
  "bin/seed.ts",
  "bin/Seed.cs",
  "obj/Gen.cs",
  "obj/gen.ts",
  "node_modules/x/index.ts",
  "dist/main.ts",
  "coverage/report.html",
  ".angular/cache.ts",
  "vendor/lib.go",
  "vendor/lib.ts",
  "target/Out.java",
  "venv/lib.py",
  "__pycache__/x.py",
];

function scanned(adapter: string, keys: string[] = [], overrides: Parameters<typeof loadConfig>[0] = {}): string[] {
  config({ [adapter]: keys });
  const [{ ctx }] = resolveProjects(loadConfig(overrides, tmp));
  return ctx.files
    .map((file) => posix(path.relative(tmp, file)))
    .filter((rel) => rel !== "flagrm.config.yaml")
    .sort();
}

describe("scanned files", () => {
  beforeEach(() => write(Object.fromEntries(MIXED_TREE.map((file) => [file, ""]))));

  it("angular", () => {
    expect(scanned("angular")).toMatchInlineSnapshot(`
      [
        "build/output.html",
        "build/output.ts",
        "src/app.d.ts",
        "src/app.html",
        "src/app.ts",
        "vendor/lib.ts",
      ]
    `);
  });

  it("dotnet", () => {
    expect(scanned("dotnet")).toMatchInlineSnapshot(`
      [
        "build/Output.cs",
        "src/Api.cs",
        "src/Migrations/001_Init.cs",
        "src/Page.cshtml",
        "src/Page.razor",
        "src/appsettings.Development.json",
        "src/appsettings.json",
      ]
    `);
  });

  it("generic", () => {
    expect(scanned("generic")).toMatchInlineSnapshot(`
      [
        ".env",
        ".env.local",
        "build/Output.cs",
        "build/output.html",
        "build/output.ts",
        "src/.env",
        "src/Api.cs",
        "src/App.svelte",
        "src/App.vue",
        "src/Main.java",
        "src/Main.kt",
        "src/Main.scala",
        "src/Migrations/001_Init.Designer.cs",
        "src/Migrations/001_Init.cs",
        "src/Migrations/AppModelSnapshot.cs",
        "src/app.cjs",
        "src/app.d.ts",
        "src/app.html",
        "src/app.js",
        "src/app.mjs",
        "src/app.ts",
        "src/app.tsx",
        "src/appsettings.Development.json",
        "src/appsettings.json",
        "src/build.gradle.kts",
        "src/flags.ini",
        "src/flags.properties",
        "src/flags.toml",
        "src/flags.yaml",
        "src/flags.yml",
        "src/main.c",
        "src/main.cc",
        "src/main.cpp",
        "src/main.dart",
        "src/main.go",
        "src/main.h",
        "src/main.hpp",
        "src/main.php",
        "src/main.py",
        "src/main.rb",
        "src/main.rs",
        "src/main.swift",
        "src/settings.json",
      ]
    `);
  });

  it("globs replace the defaults, include adds to them and exclude removes", () => {
    expect(scanned("generic", ["globs: ['src/*.go']"])).toEqual(["src/main.go"]);
    const include = ["src/*.md", "bin/*"];
    expect(scanned("angular", [], { include, exclude: ["build/**"] })).toEqual([
      "src/README.md",
      "src/app.d.ts",
      "src/app.html",
      "src/app.ts",
      "vendor/lib.ts",
    ]);
  });
});

/** The resolved commands of the only project, with `testResults` relative to the config root. */
function commands(adapter: string, files: Record<string, string> = {}, keys: string[] = []) {
  write(files);
  config({ [adapter]: keys });
  const [{ name: _name, ...entry }] = configSnapshot(workspace()).projects;
  return Object.fromEntries(
    Object.entries(entry).map(([key, value]) => [key, typeof value === "string" ? value : value.command]),
  );
}

const pkg = (content: object) => ({ "package.json": JSON.stringify(content) });

describe("default commands", () => {
  it("angular without a known runner", () => {
    expect(commands("angular")).toEqual({ build: "npx ng build", test: "npx ng test --watch=false" });
  });

  it("angular with Vitest writes results under .flagrm/", () => {
    expect(commands("angular", { "vitest.config.ts": "" })).toEqual({
      build: "npx ng build",
      test: 'npx vitest run --reporter=default --reporter=junit --outputFile.junit=".flagrm/test-results/angular/junit.xml"',
      testResults: ".flagrm/test-results/angular/junit.xml",
    });
  });

  it("angular with Jest writes results under .flagrm/", () => {
    expect(commands("angular", pkg({ devDependencies: { jest: "30.0.0" } }))).toEqual({
      build: "npx ng build",
      test: 'npx jest --ci --json --outputFile=".flagrm/test-results/angular/jest.json"',
      testResults: ".flagrm/test-results/angular/jest.json",
    });
  });

  it("dotnet", () => {
    expect(commands("dotnet")).toEqual({
      build: "dotnet build --no-incremental",
      test: 'dotnet test --logger trx --results-directory ".flagrm/test-results/dotnet"',
      testResults: ".flagrm/test-results/dotnet/*.trx",
    });
  });

  it("generic: Go before Cargo before npm scripts, else none", () => {
    expect(commands("generic")).toEqual({});
    expect(commands("generic", pkg({ scripts: { lint: "x" } }))).toEqual({});
    expect(commands("generic", pkg({ scripts: { build: "x", test: "y" } }))).toEqual({
      build: "npm run build",
      test: "npm test",
    });
    expect(commands("generic", { "Cargo.toml": "" })).toEqual({ build: "cargo build", test: "cargo test" });
    expect(commands("generic", { "go.mod": "" })).toEqual({ build: "go build ./...", test: "go test ./..." });
  });

  it("a configured command replaces the default, `false` runs none", () => {
    expect(commands("dotnet", {}, ["build: false", "test: make test", "lint: make lint"])).toEqual({
      test: "make test",
      lint: "make lint",
    });
  });
});

describe("default methods and attributes", () => {
  const defaults = (adapter: string, keys: string[] = []) => {
    config({ [adapter]: keys });
    const [{ methods, attributes }] = loadConfig({}, tmp).projects;
    return { methods, attributes };
  };

  it("angular", () => {
    expect(defaults("angular")).toEqual({
      methods: ["isEnabled", "isFeatureEnabled", "hasFeature", "getFlag", "isOn"],
      attributes: [],
    });
  });

  it("dotnet", () => {
    expect(defaults("dotnet")).toEqual({
      methods: ["IsEnabledAsync", "IsEnabled", "IsFeatureEnabled", "BoolVariation", "GetFeatureFlag", "GetValue<bool>"],
      attributes: ["FeatureGate", "Feature"],
    });
  });

  it("generic", () => {
    expect(defaults("generic")).toEqual({
      methods: [
        "isEnabled",
        "isFeatureEnabled",
        "hasFeature",
        "getFlag",
        "isOn",
        "IsEnabledAsync",
        "IsEnabled",
        "IsFeatureEnabled",
        "BoolVariation",
        "GetFeatureFlag",
        "GetValue<bool>",
      ],
      attributes: ["FeatureGate", "Feature"],
    });
  });

  it("configured ones replace them", () => {
    expect(defaults("dotnet", ["methods: [Check]", "attributes: [Gate]"])).toEqual({
      methods: ["Check"],
      attributes: ["Gate"],
    });
  });
});

// ---------------------------------------------------------------------------
// doctor and verify
// ---------------------------------------------------------------------------

describe("doctor's command warnings", () => {
  /** The warnings and failures about the project's commands. */
  async function problems(adapter: string, keys: string[], files: Record<string, string> = {}): Promise<string[]> {
    write(files);
    config({ [adapter]: [...keys, "timeout: 60"] });
    const report = await runDoctor(tmp);
    return report.checks
      .filter((c) => c.status !== "ok" && c.message.startsWith(`${adapter}: `))
      .flatMap((c) => [c.message, ...(c.details ?? [])]);
  }

  it("angular: tsc doesn't check templates, and how to get test results", async () => {
    expect(
      await problems("angular", ["build: node tsc", "test: node t.js"], { "vitest.config.ts": "" }),
    ).toMatchInlineSnapshot(`
        [
          "angular: \`tsc\` doesn't type-check Angular templates: add \`npx ngc -p <app>/tsconfig.json --noEmit\` to \`build\` so a member removed from a component but still used in its template fails the build",
          "angular: test command has no testResults — verify reads failing tests and counts from the log only and deleted tests from the diff, so it can't compare tests by name",
          "fix: add \`--reporter=default --reporter=junit --outputFile.junit=".flagrm/test-results/angular/junit.xml"\` to the test command and set testResults: ./.flagrm/test-results/angular/junit.xml (or remove \`test\` to use the adapter default)",
        ]
      `);
  });

  it("dotnet: an incremental build, and how to get test results", async () => {
    expect(await problems("dotnet", ["build: node dotnet build", "test: node t.js"])).toMatchInlineSnapshot(`
      [
        "dotnet: \`dotnet build\` without \`--no-incremental\` skips up-to-date projects and prints none of their warnings, so the dead-code check may report existing unused code as new: add \`--no-incremental\` to \`build\`",
        "dotnet: test command has no testResults — verify reads failing tests and counts from the log only and deleted tests from the diff, so it can't compare tests by name",
        "fix: add \`--logger trx --results-directory ".flagrm/test-results/dotnet"\` to the test command and set testResults: ./.flagrm/test-results/dotnet/*.trx",
      ]
    `);
  });

  it("generic: how to get test results, also for go test", async () => {
    expect(await problems("generic", ["build: node tsc", "test: node go test -json"])).toMatchInlineSnapshot(`
      [
        "generic: test command has no testResults — verify reads failing tests and counts from the log only and deleted tests from the diff, so it can't compare tests by name",
        "fix: make the test runner write JUnit XML, TRX or Jest JSON and point testResults at the file",
      ]
    `);
  });

  it.each(["angular", "dotnet", "generic"])("%s without commands: only that there are none", async (adapter) => {
    expect(await problems(adapter, ["build: false", "test: false"])).toEqual([
      `${adapter}: no build command — verify can't check the build`,
      `${adapter}: no test command — verify can't compare tests`,
    ]);
  });
});

/**
 * The stand-in for the build and test commands: `test` copies `fake/<file>` to `results/`, `build` prints
 * `fake/build.log` with `{root}` as the project directory. Neither is part of the tree.
 */
const FAKE = lines(
  'const fs = require("node:fs");',
  "const [kind, file] = process.argv.slice(2);",
  'if (kind === "test") {',
  '  fs.mkdirSync("results", { recursive: true });',
  '  fs.writeFileSync("results/" + file, fs.readFileSync("fake/" + file));',
  '  process.exit(Number(fs.readFileSync("fake/exit", "utf8")));',
  "}",
  'if (fs.existsSync("fake/build.log")) process.stdout.write(fs.readFileSync("fake/build.log", "utf8").replaceAll("{root}", process.cwd()));',
);

/** The findings of a check as `severity file:line message`, without what differs per machine and run. */
function check(report: VerifyReport, id: CheckId) {
  const found = report.checks.find((c) => c.id === id);
  const clean = (text: string) => posix(text.replaceAll(tmp, "<root>"));
  return {
    status: found?.status,
    summary: found?.summary,
    findings: found?.findings.map((f) => {
      const at = f.file ? `${posix(path.relative(tmp, f.file))}${f.line ? `:${f.line}` : ""} ` : "";
      return `${f.severity} ${at}${clean(f.message)}`;
    }),
  };
}

/** Baseline `before`, apply `after` (`null` deletes), verify. */
async function removal(
  flag: string,
  before: Record<string, string>,
  after: Record<string, string | null>,
): Promise<VerifyReport> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
  write({ ".gitignore": ".flagrm/\nfake/\nresults/\n", "fake.cjs": FAKE, ...before });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
  await takeBaseline(tmp, workspace(), flag, { reuse: false });
  for (const [rel, text] of Object.entries(after)) {
    if (text === null) fs.rmSync(path.join(tmp, rel));
    else write({ [rel]: text });
  }
  return (await verifyFlag(tmp, workspace(), flag, { reuse: false })).report;
}

const junit = (cases: Array<[string, string, "failed"?]>) =>
  lines(
    "<testsuites><testsuite>",
    ...cases.map(([cls, name, failed]) =>
      failed
        ? `<testcase classname="${cls}" name="${name}"><failure/></testcase>`
        : `<testcase classname="${cls}" name="${name}"/>`,
    ),
    "</testsuite></testsuites>",
  );

const trx = (names: string[]) =>
  lines("<TestRun>", ...names.map((n) => `<UnitTestResult testName="${n}" outcome="Passed"/>`), "</TestRun>");

describe("tests and dead-code findings of a removal", () => {
  it("angular", async () => {
    config({
      angular: ["build: node fake.cjs build", "test: node fake.cjs test junit.xml", "testResults: results/junit.xml"],
    });
    const spec = (...tests: string[]) =>
      lines('describe("Checkout", () => {', ...tests.map((t) => `  it("${t}", () => {});`), "});");
    const component = (body: string) =>
      lines(
        'import { FLAGS } from "./flags";',
        'import { legacyTotal, total } from "./totals";',
        "export class Checkout {",
        body,
        "}",
      );
    const report = await removal(
      "new-checkout",
      {
        "src/flags.ts": lines('export const FLAGS = { newCheckout: "new-checkout" };'),
        "src/totals.ts": lines("export function total() { return 1; }", "export function legacyTotal() { return 2; }"),
        "src/checkout.ts": component(
          "  run() { return this.flags.isEnabled(FLAGS.newCheckout) ? total() : legacyTotal(); }",
        ),
        "src/checkout.spec.ts": spec("uses the new flow", "uses the old flow", "keeps totals", "goes missing"),
        "src/unused.spec.ts": lines('describe("Other", () => {', '  it("is not run", () => {});', "});"),
        "fake/exit": "0",
        "fake/junit.xml": junit([
          ["Checkout", "uses the new flow"],
          ["Checkout", "uses the old flow"],
          ["Checkout", "keeps totals"],
          ["Checkout", "goes missing"],
          ["Checkout", "shows the banner with new checkout"],
        ]),
      },
      {
        "src/flags.ts": lines("export const FLAGS = {};"),
        "src/checkout.ts": component("  run() { return total(); }"),
        "src/checkout.spec.ts": spec("uses the new flow", "keeps totals", "goes missing"),
        "src/unused.spec.ts": lines('describe("Other", () => {', '  it("is still not run", () => {});', "});"),
        "fake/junit.xml": junit([
          ["Checkout", "uses the new flow"],
          ["Checkout", "keeps totals"],
          ["Checkout", "shows the banner"],
        ]),
      },
    );
    expect(check(report, "tests")).toMatchInlineSnapshot(`
      {
        "findings": [
          "warn 1 test no longer runs though the diff doesn't delete or rename it and the test config is unchanged: account for it in the PR",
          "info no longer runs: Checkout › goes missing",
          "warn src/unused.spec.ts changed, but none of its tests ran, so verify didn't check it: run them yourself or widen the project's \`test\` command",
        ],
        "status": "warn",
        "summary": "tests passed (angular 5 → 3: 1 deleted, 1 renamed, 1 unexplained)",
      }
    `);
    expect(check(report, "dead-code")).toMatchInlineSnapshot(`
      {
        "findings": [
          "fail src/checkout.ts:1 TS6133 'FLAGS' is declared but its value is never read.",
          "fail src/checkout.ts:2 TS6133 'legacyTotal' is declared but its value is never read.",
        ],
        "status": "fail",
        "summary": "2 new unused-code diagnostics",
      }
    `);
  });

  it("dotnet", async () => {
    config({
      dotnet: ["build: node fake.cjs build", "test: node fake.cjs test run.trx", "testResults: results/run.trx"],
    });
    const tests = (...members: string[]) =>
      lines("namespace Shop.Tests;", "public class CheckoutTests", "{", ...members, "}");
    const fact = (name: string) => `    [Fact] public void ${name}() { }`;
    const theory = (...rows: string[]) =>
      lines(
        "    [Theory]",
        ...rows.map((r) => `    [InlineData(${r})]`),
        "    public void Totals(bool express) { }",
      ).trimEnd();
    const service = (body: string, members: string) =>
      lines("namespace Shop;", "public class CheckoutService", "{", `    public int Run() { ${body} }`, members, "}");
    const warning = (code: string, line: number, name: string) =>
      `{root}/CheckoutService.cs(${line},9): warning ${code}: The field '${name}' is never used [{root}/Shop.csproj]`;
    const report = await removal(
      "NewCheckout",
      {
        "Flags.cs": lines(
          "namespace Shop;",
          "public static class Flags",
          "{",
          '    public const string NewCheckout = "NewCheckout";',
          "}",
        ),
        "CheckoutService.cs": service(
          "return _flags.IsEnabled(Flags.NewCheckout) ? 1 : LegacyTotal();",
          "    public int LegacyTotal() => 2;",
        ),
        "CheckoutTests.cs": tests(fact("UsesNewFlow"), fact("UsesOldFlow"), theory("true", "false"), fact("Lost")),
        "OtherTests.cs": lines("namespace Shop.Other;", "public class OtherTests", "{", fact("NotRun"), "}"),
        "fake/exit": "0",
        "fake/build.log": lines(warning("CS0169", 3, "CheckoutService._old")),
        "fake/run.trx": trx([
          "Shop.Tests.CheckoutTests.UsesNewFlow",
          "Shop.Tests.CheckoutTests.UsesOldFlow",
          "Shop.Tests.CheckoutTests.Totals(express: True)",
          "Shop.Tests.CheckoutTests.Totals(express: False)",
          "Shop.Tests.CheckoutTests.Lost",
        ]),
      },
      {
        "Flags.cs": lines("namespace Shop;", "public static class Flags", "{", "}"),
        "CheckoutService.cs": service("return 1;", "    public int LegacyTotal() => 2;"),
        "CheckoutTests.cs": tests(fact("UsesNewFlow"), theory("true"), fact("Lost")),
        "OtherTests.cs": lines("namespace Shop.Other;", "public class OtherTests", "{", fact("StillNotRun"), "}"),
        "fake/build.log": lines(
          warning("CS0169", 3, "CheckoutService._old"),
          warning("CS0169", 4, "CheckoutService._flags"),
        ),
        "fake/run.trx": trx(["Shop.Tests.CheckoutTests.UsesNewFlow", "Shop.Tests.CheckoutTests.Totals(express: True)"]),
      },
    );
    expect(check(report, "tests")).toMatchInlineSnapshot(`
      {
        "findings": [
          "warn 1 test no longer runs though the diff doesn't delete or rename it and the test config is unchanged: account for it in the PR",
          "info no longer runs: CheckoutTests.Lost",
          "warn OtherTests.cs changed, but none of its tests ran, so verify didn't check it: run them yourself or widen the project's \`test\` command",
        ],
        "status": "warn",
        "summary": "tests passed (dotnet 5 → 2: 2 deleted, 1 unexplained)",
      }
    `);
    expect(check(report, "dead-code")).toMatchInlineSnapshot(`
      {
        "findings": [
          "fail CheckoutService.cs:4 CS0169 The field 'CheckoutService._flags' is never used",
          "warn Flags.cs:2 Flags is now referenced only where it is declared: delete it if only the OFF path used it",
          "warn CheckoutService.cs:5 LegacyTotal is now referenced only where it is declared: delete it if only the OFF path used it",
        ],
        "status": "fail",
        "summary": "1 new unused-code diagnostic; 2 declarations left without references",
      }
    `);
  });

  it("generic", async () => {
    config({
      generic: ["build: node fake.cjs build", "test: node fake.cjs test junit.xml", "testResults: results/junit.xml"],
    });
    const gotest = (...names: string[]) =>
      lines("package cart", 'import "testing"', ...names.map((n) => `func ${n}(t *testing.T) {}`));
    const cart = (body: string) =>
      lines("package cart", "func Total(c Client) int {", body, "}", "func legacyTotal() int { return 2 }");
    const cls = "example.com/shop/cart";
    const cases = (...names: string[]): Array<[string, string, "failed"?]> => names.map((n) => [cls, n]);
    const report = await removal(
      "new-checkout",
      {
        "go.mod": lines("module example.com/shop"),
        "flags/flags.go": lines("package flags", 'const NewCheckout = "new-checkout"'),
        "cart/cart.go": cart("\tif c.IsEnabled(flags.NewCheckout) {\n\t\treturn 1\n\t}\n\treturn legacyTotal()"),
        "cart/cart_test.go": gotest("TestNew", "TestOld", "TestLost", "TestFlaky"),
        "other/other_test.go": lines("package other", "func TestElsewhere(t *testing.T) {}"),
        "fake/exit": "1",
        "fake/junit.xml": junit([...cases("TestNew", "TestOld", "TestLost"), [cls, "TestFlaky", "failed"]]),
      },
      {
        "flags/flags.go": lines("package flags"),
        "cart/cart.go": cart("\treturn 1"),
        "cart/cart_test.go": gotest("TestNew", "TestLost", "TestFlaky"),
        "other/other_test.go": lines("package other", "func TestElsewhere(t *testing.T) { t.Skip() }"),
        "fake/junit.xml": junit([...cases("TestNew"), [cls, "TestFlaky", "failed"]]),
      },
    );
    expect(check(report, "tests")).toMatchInlineSnapshot(`
      {
        "findings": [
          "warn .flagrm/new-checkout/verify/generic.test.log 1 test fails, as at the baseline (known failures; log: <root>/.flagrm/new-checkout/verify/generic.test.log)",
          "info known failure: example.com/shop/cart › TestFlaky",
          "warn 1 test no longer runs though the diff doesn't delete or rename it and the test config is unchanged: account for it in the PR",
          "info no longer runs: example.com/shop/cart › TestLost",
          "warn other/other_test.go changed, but none of its tests ran, so verify didn't check it: run them yourself or widen the project's \`test\` command",
        ],
        "status": "warn",
        "summary": "tests passed apart from 1 known failure (generic 4 → 2: 1 deleted, 1 unexplained)",
      }
    `);
    expect(check(report, "dead-code")).toMatchInlineSnapshot(`
      {
        "findings": [
          "warn cart/cart.go:5 legacyTotal is now referenced only where it is declared: delete it if only the OFF path used it",
        ],
        "status": "warn",
        "summary": "compiler diagnostics skipped: no adapter reports unused code here; 1 declaration left without references",
      }
    `);
  });

  // The build check repeats a gap only for what verify can't see otherwise: Angular templates.
  it.each([
    ["angular", "tsc", "src/a.html"],
    ["dotnet", "dotnet build", "A.cs"],
    ["generic", "tsc", "src/a.html"],
  ])("%s: the build check's command gaps", async (adapter, args, changed) => {
    config({ [adapter]: [`build: node fake.cjs build ${args}`, "test: false"] });
    const report = await removal("new-checkout", { [changed]: "before\n" }, { [changed]: "after\n" });
    const gaps = check(report, "build").findings;
    if (adapter === "angular") {
      expect(gaps).toEqual([expect.stringMatching(/^warn `tsc` doesn't type-check Angular templates/)]);
    } else expect(gaps).toEqual([]);
  });
});

describe("a baseline from an earlier 1.x", () => {
  it("is still read", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
    config({ generic: [] });
    write({ ".gitignore": ".flagrm/\n", "main.go": 'const NewCheckout = "new-checkout"\n' });
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    write({
      ".flagrm/new-checkout/baseline.json": JSON.stringify({
        schemaVersion: 6,
        flag: "new-checkout",
        createdAt: "2026-11-08T00:00:00.000Z",
        projects: [{ name: "generic", adapter: "generic" }],
        git: { sha: git("rev-parse", "HEAD").trim(), dirty: false },
        names: [{ name: "new-checkout", kind: "literal", source: "discovery" }],
      }),
    });
    const { report } = await verifyFlag(tmp, workspace(), "new-checkout");
    expect(check(report, "leftovers")).toMatchInlineSnapshot(`
      {
        "findings": [
          "fail main.go:1 still references new-checkout",
        ],
        "status": "fail",
        "summary": "1 reference left",
      }
    `);
  });
});
