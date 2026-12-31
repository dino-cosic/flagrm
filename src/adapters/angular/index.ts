import path from "node:path";
import type { Adapter, ProjectContext } from "../../core/adapter.js";
import { DEFAULT_FRONTEND_METHODS } from "../../core/adapter-defaults.js";
import type { DetectedProject } from "../../core/detect.js";
import { topmost } from "../../core/detect-markers.js";
import { discoverInText } from "../../core/discover.js";
import { FRONTEND_GLOBS } from "../../core/scan.js";
import { detectTestRunner, runnerTestCommands, type TestRunner, testResultsHint } from "../../core/test-runner.js";
import type { FlagCandidate } from "../../core/types.js";
import { relativePath } from "../../core/util.js";
import { typescriptUnusedDiagnostics } from "../typescript/unused.js";
import { componentScopeFiles } from "./component-files.js";
import { discoverTypeScript } from "./discover.js";
import { angularFlow } from "./flow.js";

/**
 * Discover candidate flag names: string literals passed to configured eval
 * methods (`.ts`/`.html`), flag registries (flags objects, enums) and
 * `environment*.ts` feature flags.
 */
export function discoverAngularFlags(ctx: ProjectContext): FlagCandidate[] {
  const out: FlagCandidate[] = [];
  const classify = { evalMethods: ctx.project.methods, attributes: [] };
  for (const file of ctx.files) {
    const text = ctx.text(file);
    if (text === undefined) continue;
    out.push(...discoverInText(text, file, ctx.name, classify));
    if (file.endsWith(".ts")) out.push(...discoverTypeScript(text, file, ctx.name));
  }
  return out;
}

/** The runner per project directory: projectCommands asks for the default commands many times per command. */
const runners = new Map<string, TestRunner>();

function testRunner(root: string): TestRunner {
  let runner = runners.get(root);
  if (!runner) runners.set(root, (runner = detectTestRunner(root)));
  return runner;
}

/** The commented-out commands `init` writes for a workspace, with the ones its test runner can use. */
function configLines(p: DetectedProject, cwd: string): string[] {
  const results = path.join(cwd, ".flagrm", "test-results", p.name);
  const runner = p.testRunner ?? { kind: "unknown" as const };
  const tests = runnerTestCommands(runner, path.join(cwd, p.path), results);
  const inProject = p.path === "." ? "./" : `./${p.path}/`;
  return [
    "    # build: npx ng build",
    `    # test: ${tests?.test ?? "npx ng test --watch=false"}`,
    tests
      ? `    # testResults: ./${relativePath(cwd, tests.testResults)}   # the default test command writes these`
      : `    # testResults: ${inProject}test-results/junit.xml   # JUnit XML, TRX or Jest JSON, so verify can compare tests`,
    ...(tests
      ? []
      : [
          `    # to get test results: ${testResultsHint(runner, relativePath(path.join(cwd, p.path), results) || ".", `./${relativePath(cwd, results)}`, true, cwd)}`,
        ]),
    `    # methods: [${DEFAULT_FRONTEND_METHODS.join(", ")}]   # flag evaluation methods (defaults shown)`,
  ];
}

export const angularAdapter: Adapter = {
  id: "angular",
  defaultGlobs: FRONTEND_GLOBS,
  detect: ({ cwd, find }) =>
    topmost(find("**/angular.json")).map((marker) => {
      const dir = path.posix.dirname(marker);
      return { path: dir, marker, testRunner: detectTestRunner(path.join(cwd, dir)) };
    }),
  configLines,
  // `tsc` never reads templates, so a member removed or renamed in a component but still used in
  // its `.html` passes the build. `ngc` and `ng build` check them.
  buildGaps: (command) => {
    if (!command || !/\btsc\b/.test(command) || /\bngc\b|\bng\s+build\b|\bnx\b/.test(command)) return [];
    const message =
      "`tsc` doesn't type-check Angular templates: add `npx ngc -p <app>/tsconfig.json --noEmit` to `build` so a member removed from a component but still used in its template fails the build";
    return [{ message, changed: /\.html$/ }];
  },
  resultsHint: (ctx, { fromProject, fromConfig, root }) =>
    testResultsHint(detectTestRunner(ctx.root), fromProject, fromConfig, true, root),
  discover: async (ctx) => discoverAngularFlags(ctx),
  flow: (ctx, flags) => angularFlow(ctx, flags, ctx.project.methods),
  scopeFiles: (ctx, file) => componentScopeFiles(file, ctx.text),
  // Like the .NET adapter: when the runner can write results without setup, the default test command does, under .flagrm/.
  defaultCommands: (ctx) => {
    const dir = path.join(ctx.config.root, ".flagrm", "test-results", ctx.name);
    const tests = runnerTestCommands(testRunner(ctx.root), ctx.root, dir);
    return { build: "npx ng build", ...(tests ?? { test: "npx ng test --watch=false" }) };
  },
  unusedDiagnostics: (_ctx, input) => typescriptUnusedDiagnostics(input),
};
