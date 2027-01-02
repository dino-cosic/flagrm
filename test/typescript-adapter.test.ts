import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADAPTER_IDS, loadConfig } from "../src/core/config.js";
import { detectProjects } from "../src/core/detect.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";
import { runCheck } from "../src/core/run-command.js";
import { relativePath } from "../src/core/util.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ts-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text = "") => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const json = (rel: string, value: unknown) => write(rel, JSON.stringify(value));
const found = () => detectProjects(tmp).map((p) => `${p.adapter} ${p.path}`);

/** The context of a `typescript` project at `dir` of a config in `tmp`. */
function context(dir = ".") {
  write("flagrm.config.yaml", `projects:\n  - { name: web, adapter: typescript, path: ${dir} }\n`);
  const config = loadConfig({}, tmp);
  return createProjectContext(config.projects[0], config);
}
const commands = (dir = ".") => getAdapter("typescript").defaultCommands?.(context(dir));

describe("the typescript adapter", () => {
  it("is asked after dotnet and has its own methods", () => {
    expect([...ADAPTER_IDS]).toEqual(["angular", "dotnet", "typescript", "go", "java", "python", "generic"]);
    expect(context().project.methods).toEqual([
      "isEnabled",
      "isFeatureEnabled",
      "hasFeature",
      "getFlag",
      "isOn",
      "variation",
      "boolVariation",
      "getBooleanValue",
      "useFlag",
      "useFlags",
      "useFeature",
      "useFeatureIsOn",
      "useFeatureFlagEnabled",
      "useBooleanFlagValue",
      "useBooleanFlagDetails",
      "useBoolVariation",
    ]);
    expect(context().project.attributes).toEqual([]);
  });
});

describe("detection", () => {
  it("ignores a husky-only package.json beside a solution", () => {
    write("Shop.sln");
    json("package.json", { devDependencies: { husky: "^9.0.0" } });
    expect(found()).toEqual(["dotnet ."]);
  });

  it("leaves a directory to the Angular adapter", () => {
    json("angular.json", {});
    json("package.json", { dependencies: { "@angular/core": "^19.0.0" }, workspaces: ["libs/*"] });
    write("tsconfig.json", "{}");
    json("libs/a/package.json", {});
    write("libs/a/tsconfig.json", "{}");
    expect(found()).toEqual(["angular ."]);
  });

  it("finds a frontend and a backend", () => {
    json("frontend/package.json", { dependencies: { react: "^19.0.0" } });
    json("backend/package.json", { dependencies: { express: "^5.0.0" } });
    expect(found()).toEqual(["typescript backend", "typescript frontend"]);
  });

  it.each(["react", "next", "express", "fastify", "koa", "@nestjs/core"])("counts a dependency on %s", (name) => {
    json("app/package.json", { devDependencies: { [name]: "1.0.0" } });
    expect(found()).toEqual(["typescript app"]);
  });

  it.each(["tsconfig.json", "jsconfig.json"])("counts a %s beside package.json", (file) => {
    json("lib/package.json", {});
    write(`lib/${file}`, "{}");
    expect(found()).toEqual(["typescript lib"]);
  });

  it("finds a React app below a root solution", () => {
    write("Shop.sln");
    json("ClientApp/package.json", { dependencies: { react: "^19.0.0" } });
    expect(found()).toEqual(["dotnet .", "typescript ClientApp"]);
  });

  it.each([
    ["pnpm-workspace.yaml", () => write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n")],
    ["workspaces", () => json("package.json", { workspaces: ["packages/*"] })],
  ])("takes a workspace declared by %s as one project", (_name, declare) => {
    json("package.json", {});
    declare();
    json("packages/a/package.json", { dependencies: { react: "^19.0.0" } });
    json("packages/b/package.json", { dependencies: { koa: "^3.0.0" } });
    expect(found()).toEqual(["typescript ."]);
  });

  it("looks at the members of a workspace that contains an Angular workspace", () => {
    json("package.json", { workspaces: ["apps/*"] });
    json("apps/admin/angular.json", {});
    json("apps/admin/package.json", { dependencies: { "@angular/core": "^19.0.0" } });
    json("apps/shop/package.json", { dependencies: { react: "^19.0.0" } });
    expect(found()).toEqual(["angular apps/admin", "typescript apps/shop"]);
  });

  it("doesn't take an Nx root without angular.json", () => {
    json("package.json", { dependencies: { "@angular/core": "^19.0.0" } });
    write("tsconfig.json", "{}");
    expect(found()).toEqual([]);
  });
});

describe("scanned files", () => {
  it("has the source in bin, templates and .env files, and no build output", () => {
    const kept = [
      "bin/cli.js",
      "obj/model.ts",
      "src/App.vue",
      "src/App.svelte",
      "src/page.astro",
      "docs/a.mdx",
      "index.html",
      "package.json",
      "config/flags.yml",
      ".env",
      ".env.production",
      "src/flags.cjs",
      "build/webpack.config.js",
    ];
    const left = [
      "node_modules/x.js",
      "dist/main.js",
      "coverage/a.js",
      ".next/server/page.js",
      "build/static/js/main.js",
      "out/_next/static/a.js",
      "storybook-static/a.js",
      "package-lock.json",
      "pnpm-lock.yaml",
      "public/lib.min.js",
    ];
    for (const rel of [...kept, ...left]) write(rel, "x");
    const files = context().files.map((f) => relativePath(tmp, f));
    expect(files.filter((f) => f !== "flagrm.config.yaml").sort()).toEqual([...kept].sort());
  });
});

describe("default commands", () => {
  const RESULTS = ".flagrm/test-results/web";
  const jest = `--ci --json --outputFile="${RESULTS}/jest.json"`;
  const vitest = `--reporter=default --reporter=junit --outputFile.junit="${RESULTS}/junit.xml"`;
  const project = (scripts: Record<string, string>, extra: object = {}) => json("package.json", { scripts, ...extra });
  const test = () => commands()?.test;
  const results = () => relativePath(tmp, commands()?.testResults ?? tmp);

  const managers = [
    ["npm", undefined, "npm run test -- ", "npm run build", "npx --no -- "],
    ["npm", "package-lock.json", "npm run test -- ", "npm run build", "npx --no -- "],
    ["pnpm", "pnpm-lock.yaml", "pnpm run test ", "pnpm run build", "pnpm exec "],
    ["Yarn", "yarn.lock", "yarn run test ", "yarn run build", "yarn run "],
    ["Bun", "bun.lock", "bun run test ", "bun run build", "bunx --no-install "],
    ["Bun", "bun.lockb", "bun run test ", "bun run build", "bunx --no-install "],
  ] as const;

  describe.each(managers)("with %s (%s)", (_name, lock, run, build, local) => {
    beforeEach(() => {
      if (lock) write(lock);
    });

    it("runs the test script with its own options", () => {
      project({ test: "cross-env NODE_OPTIONS=--experimental-vm-modules jest", build: "tsc -b" });
      expect(commands()).toEqual({
        build,
        test: `${run}${jest}`,
        testResults: path.join(tmp, ...RESULTS.split("/"), "jest.json"),
      });
    });

    it("never downloads a tool", () => {
      project({ test: "eslint . && jest" });
      write("tsconfig.json", "{}");
      expect(commands()).toMatchObject({ build: `${local}tsc --noEmit`, test: `${local}jest ${jest}` });
    });
  });

  it("takes the nearest lock file up to the config root", () => {
    write("pnpm-lock.yaml");
    json("apps/web/package.json", { scripts: { build: "tsc" } });
    expect(commands("apps/web")?.build).toBe("pnpm run build");
    write("apps/web/package-lock.json");
    expect(commands("apps/web")?.build).toBe("npm run build");
  });

  it("writes results below the config's directory", () => {
    json("apps/web/package.json", { scripts: { test: "jest" } });
    expect(commands("apps/web")?.test).toContain(`--outputFile="../../${RESULTS}/jest.json"`);
  });

  it.each([
    ["vitest", `npm run test -- --run ${vitest}`],
    ["vitest run", `npm run test -- ${vitest}`],
    ["vitest --run --config vitest.unit.ts", `npm run test -- ${vitest}`],
    ["vitest --watch", `npm run test -- --run ${vitest}`],
    ["vitest watch", `npx --no -- vitest run ${vitest}`],
    ["vitest dev", `npx --no -- vitest run ${vitest}`],
    ["vitest --outputFile=a.xml", `npx --no -- vitest run ${vitest}`],
    ["CI=true vitest run", `npm run test -- ${vitest}`],
  ])("runs Vitest for `%s`", (script, command) => {
    project({ test: script });
    expect(test()).toBe(command);
    expect(results()).toBe(`${RESULTS}/junit.xml`);
  });

  it.each([
    ["jest", `npm run test -- ${jest}`],
    ["jest --config jest.api.json -t 'a && b'", `npm run test -- ${jest}`],
    ["NODE_ENV=test jest --runInBand", `npm run test -- ${jest}`],
    ["node --experimental-vm-modules node_modules/jest/bin/jest.js", `npm run test -- ${jest}`],
    ["jest --watch", `npm run test -- --watch=false --watchAll=false ${jest}`],
    ["jest --watchAll", `npm run test -- --watch=false --watchAll=false ${jest}`],
    ["jest --watch-all", `npm run test -- --watch=false --watchAll=false ${jest}`],
    ["jest --watch-all=true", `npm run test -- --watch=false --watchAll=false ${jest}`],
    ["jest --watch-All", `npm run test -- --watch=false --watchAll=false ${jest}`],
    ["jest --watch-all=false", `npm run test -- ${jest}`],
    ["jest --watchman=false", `npm run test -- ${jest}`],
    ["jest && echo done", `npx --no -- jest ${jest}`],
    ["tsc; jest", `npx --no -- jest ${jest}`],
    ["jest | tee out.log", `npx --no -- jest ${jest}`],
  ])("runs Jest for `%s`", (script, command) => {
    project({ test: script });
    expect(test()).toBe(command);
    expect(results()).toBe(`${RESULTS}/jest.json`);
  });

  it("never watches with react-scripts", () => {
    const flags = `--watchAll=false --json --outputFile="${RESULTS}/jest.json"`;
    project({ test: "react-scripts test --env=jsdom" });
    expect(test()).toBe(`npm run test -- ${flags}`);
    project({ test: "react-scripts test && echo" });
    expect(test()).toBe(`npx --no -- react-scripts test ${flags}`);
    project({}, { dependencies: { "react-scripts": "5.0.0" } });
    expect(test()).toBe(`npx --no -- react-scripts test ${flags}`);
  });

  it.each([
    "npx jest --config jest.api.json",
    "npx --no-install jest -c jest.api.json",
    "yarn jest --config jest.api.json",
    "pnpm exec jest --config jest.api.json",
    "dotenv -e .env.test -- jest",
    "nyc jest --config jest.api.json",
    "nyc --reporter=lcov jest",
    "c8 jest",
    "node_modules/.bin/jest --selectProjects api",
  ])("keeps the launcher and options of `%s`", (script) => {
    project({ test: script });
    expect(test()).toBe(`npm run test -- ${jest}`);
    expect(results()).toBe(`${RESULTS}/jest.json`);
  });

  it.each(["dotenv -e .env.test -- vitest", "c8 vitest --config x.ts", "pnpm exec vitest -c x.ts"])(
    "runs Vitest once behind `%s`",
    (script) => {
      project({ test: script });
      expect(test()).toBe(`npm run test -- --run ${vitest}`);
    },
  );

  it.each([
    ["eslint . && jest --config jest.api.json", `jest --config jest.api.json ${jest}`],
    ["jest -c 'a b.json' --watch && tsc", `jest -c 'a b.json' ${jest}`],
    ["tsc; npx jest --runInBand 2>&1 | tee out.log", `jest --runInBand ${jest}`],
    ["tsc && vitest run --config x.ts", `vitest run --config x.ts ${vitest}`],
    ["vitest watch --project api", `vitest run --project api ${vitest}`],
    ["vitest --outputFile a.xml -c x.ts", `vitest run -c x.ts ${vitest}`],
    ["rimraf coverage/jest && jest", `jest ${jest}`],
  ])("calls the runner of `%s` with its options", (script, command) => {
    project({ test: script });
    expect(test()).toBe(`npx --no -- ${command}`);
  });

  it.each([
    "tsc && dotenv -e .env.test -- jest",
    "eslint . && NODE_ENV=test jest --config jest.api.json",
    "tsc && nyc cross-env A=1 jest",
  ])("runs all of `%s`, which sets up the environment of its last command", (script) => {
    project({ test: script });
    expect(test()).toBe(`npm run test -- ${jest}`);
  });

  it.each([
    "env-cmd -f .env.test jest",
    "dotenv -e .env.test jest",
    "concurrently 'jest -c a.json' 'eslint .'",
    "cd web && jest",
    "export TZ=UTC && jest -c a.json",
    "dotenv -- jest && echo done",
    "jest -c a.json && jest -c b.json",
    "pnpm --filter api exec jest",
    "npx -p jest@29 jest",
    "vitest related src/a.ts && echo",
  ])("runs `%s` as it is, since it can't be read for certain", (script) => {
    project({ test: script });
    expect(commands()).toEqual({ test: "npm run test" });
  });

  it("doesn't take a package script for the runner of its name", () => {
    project({ test: "yarn jest", jest: "jest -c a.json" });
    expect(commands()).toEqual({ test: "npm run test" });
  });

  it("uses the runner of the project when there is no test script", () => {
    project({}, { devDependencies: { vitest: "^3.0.0" } });
    expect(test()).toBe(`npx --no -- vitest run ${vitest}`);
  });

  it("runs any other test script as it is, without results", () => {
    project({ test: "mocha" }, { devDependencies: { jest: "^29.0.0" } });
    expect(commands()).toEqual({ test: "npm run test" });
    // A workspace root whose runners live in its packages.
    write("pnpm-lock.yaml");
    project({ test: "pnpm -r test" });
    expect(commands()).toEqual({ test: "pnpm run test" });
    project({ test: "jest && vitest run" });
    expect(commands()).toEqual({ test: "pnpm run test" });
  });

  it("has no test command for npm's placeholder", () => {
    project({ test: 'echo "Error: no test specified" && exit 1' }, { devDependencies: { jest: "^29.0.0" } });
    expect(commands()).toEqual({});
  });

  it("has no build without a build script or tsconfig.json", () => {
    project({});
    expect(commands()).toEqual({});
  });

  it("has nothing without a package.json, apart from a type-check", () => {
    expect(commands()).toEqual({});
    write("tsconfig.json", "{}");
    expect(commands()).toEqual({ build: "npx --no -- tsc --noEmit" });
  });
});

describe("build gaps", () => {
  const gaps = (command: string | undefined, scripts: Record<string, string> = {}, tsconfig?: string) => {
    json("package.json", { scripts });
    write("tsconfig.json", tsconfig ?? '{ "compilerOptions": {} } // jsonc');
    return getAdapter("typescript").buildGaps?.(command, context()) ?? [];
  };
  const solution = '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }';

  it.each(["vite", "esbuild", "tsup", "swc", "babel"])("finds a %s build that never type-checks", (tool) => {
    const [gap, ...rest] = gaps("npm run build", { build: `${tool} build` });
    expect(rest).toEqual([]);
    expect(gap.message).toContain("set `build` to `npx tsc --noEmit && npm run build`");
    expect(["a.ts", "b.tsx", "c.mts", "d.cts"].every((f) => gap.changed?.test(f))).toBe(true);
    expect(gap.changed?.test("a.js")).toBe(false);
  });

  it("reads the command itself and the scripts it calls", () => {
    expect(gaps("vite build")).toHaveLength(1);
    expect(gaps("pnpm build", { build: "run-it && npm run bundle", bundle: "vite build" })).toHaveLength(1);
    expect(gaps("npm run build", { build: "vite build", prebuild: "tsc --noEmit" })).toEqual([]);
    expect(gaps("npm run typecheck && npm run build", { typecheck: "vue-tsc", build: "vite build" })).toEqual([]);
  });

  it("finds none when the build type-checks", () => {
    expect(gaps("npm run build", { build: "tsc -b && vite build" })).toEqual([]);
    expect(gaps("npm run build", { build: "next build" })).toEqual([]);
    expect(gaps("npm run build", { build: "vitest run" })).toEqual([]);
    expect(gaps(undefined, { build: "vite build" })).toEqual([]);
  });

  it("needs a tsconfig.json", () => {
    json("package.json", { scripts: { build: "vite build" } });
    expect(getAdapter("typescript").buildGaps?.("npm run build", context())).toEqual([]);
  });

  it("suggests `tsc -b` for a tsconfig.json that only references other projects", () => {
    expect(gaps("vite build", {}, solution)[0].message).toContain("`npx tsc -b && vite build`");
    expect(gaps("npx --no -- tsc --noEmit", {}, solution)[0].message).toContain("checks no file");
    expect(gaps("tsc -b", {}, solution)).toEqual([]);
    expect(gaps("tsc -p tsconfig.app.json --noEmit", {}, solution)).toEqual([]);
  });
});

describe("test results", () => {
  it("have their directory made before the command runs, which Jest doesn't do", async () => {
    const results = path.join(tmp, ".flagrm", "test-results", "web", "jest.json");
    const script = `require("fs").writeFileSync(${JSON.stringify(results)}, "{}")`;
    write("write.cjs", script);
    const run = await runCheck(context(), "test", "node write.cjs", path.join(tmp, "log"), undefined, results);
    expect(run.exitCode).toBe(0);
  });
});
