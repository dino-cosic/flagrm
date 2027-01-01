/**
 * The Python adapter: flags read from the source, the project's own type
 * checker as the build and pytest's JUnit results.
 */

import path from "node:path";
import { globSync } from "tinyglobby";
import type { Adapter, BuildGap, DetectInput, FoundProject, ProjectContext } from "../../core/adapter.js";
import { ADAPTER_DEFAULTS } from "../../core/adapter-defaults.js";
import type { DetectedProject } from "../../core/detect.js";
import { topmost } from "../../core/detect-markers.js";
import { isTestPath, SOURCE_IGNORE_GLOBS } from "../../core/scan.js";
import { relativePath } from "../../core/util.js";
import { declaresPythonProject, mypyChecksUntyped, pythonCommands } from "./commands.js";
import { discoverPythonFlags } from "./discover.js";
import { pythonFlow } from "./flow.js";
import { pythonUnusedDiagnostics } from "./unused.js";

const GLOBS = ["**/*.py", "**/*.{html,jinja,jinja2,j2}", "**/*.{json,yaml,yml,toml,ini,cfg}", "**/.env", "**/.env.*"];

/** Virtual environments, caches, copies of the source and lock files. */
const IGNORE = [
  ...SOURCE_IGNORE_GLOBS,
  "**/venv/**",
  "**/site-packages/**",
  "**/__pycache__/**",
  "**/build/lib/**",
  "**/*.egg-info/**",
  "**/{poetry,uv,Pipfile}.lock",
];

const MANIFESTS = "**/{pyproject.toml,setup.py,setup.cfg,requirements.txt}";
const VENDORED = /(?:^|\/)(?:venv|site-packages|vendor)\//;

/** Python code beside the manifest, in `src/` or in a package one level below. */
function hasPythonCode(dir: string): boolean {
  const patterns = ["*.py", "src/*.py", "src/*/*.py", "*/__init__.py"];
  return globSync(patterns, { cwd: dir, expandDirectories: false, ignore: IGNORE }).length > 0;
}

/** Folders whose code alone doesn't make a project of the manifest above them. */
const NOT_AN_APP = new Set(
  "test tests doc docs example examples script scripts tool tools migration migrations alembic bin build ci env venv".split(
    " ",
  ),
);

/** A flat layout: code one folder below, in a folder that isn't a package, such as `app/main.py`. */
function hasFlatCode(dir: string): boolean {
  return globSync("*/*.py", { cwd: dir, expandDirectories: false, ignore: IGNORE }).some((file) => {
    const [folder, name] = file.split("/");
    return !NOT_AN_APP.has(folder) && name !== "conftest.py" && !isTestPath(file);
  });
}

/**
 * The topmost manifest of each tree that has code; one with only tool settings has none.
 * A flat layout counts only for a manifest that declares a project and has no
 * project with code at or below it, which it would otherwise swallow.
 */
function detect({ cwd, find }: DetectInput): FoundProject[] {
  const manifests = find(MANIFESTS).filter((file) => !VENDORED.test(file));
  const dirOf = (file: string) => path.posix.dirname(file);
  const found = manifests.filter((file) => hasPythonCode(path.join(cwd, dirOf(file))));
  const flat = manifests.filter((file) => {
    const dir = dirOf(file);
    const root = path.join(cwd, dir);
    return (
      !dir.split("/").some((folder) => NOT_AN_APP.has(folder)) &&
      !found.some((other) => dir === "." || `${dirOf(other)}/`.startsWith(`${dir}/`)) &&
      declaresPythonProject(root, path.posix.basename(file)) &&
      hasFlatCode(root)
    );
  });
  return topmost([...found, ...flat]).map((marker) => ({ path: dirOf(marker), marker }));
}

/** Where pytest writes its results, and the option that asks it to. */
function results(configRoot: string, projectRoot: string, name: string) {
  const file = path.join(configRoot, ".flagrm", "test-results", name, "junit.xml");
  return { file, option: `--junitxml="${relativePath(projectRoot, file)}"` };
}

function configLines(p: DetectedProject, cwd: string): string[] {
  const root = path.join(cwd, p.path);
  const { build, test } = pythonCommands(root, process.platform);
  const { file, option } = results(cwd, root, p.name);
  return [
    ...(build ? [`    # build: ${build}`] : []),
    ...(test ? [`    # test: ${test} ${option}`, `    # testResults: ./${relativePath(cwd, file)}`] : []),
    `    # methods: [${ADAPTER_DEFAULTS.python.methods.join(", ")}]`,
  ];
}

const NO_CHECKER =
  "no type checker: a call to deleted code only fails if a test runs it. Configure mypy, pyright or ty, or set build";
const UNTYPED =
  "mypy skips the bodies of functions without annotations, so a call to deleted code there passes: set `check_untyped_defs = true` (or `strict`) in mypy's configuration";

function buildGaps(command: string | undefined, ctx: ProjectContext): BuildGap[] {
  if (!command) return [{ message: NO_CHECKER }];
  if (!/\bmypy\b/.test(command) || /--(?:strict|check-untyped-defs)\b/.test(command)) return [];
  return mypyChecksUntyped(ctx.root) ? [] : [{ message: UNTYPED, changed: /\.py$/ }];
}

export const pythonAdapter: Adapter = {
  id: "python",
  defaultGlobs: GLOBS,
  ignoreGlobs: IGNORE,
  detect,
  configLines,
  buildGaps,
  resultsHint: (_ctx, { fromProject, fromConfig }) =>
    `add \`--junitxml="${fromProject}/junit.xml"\` to the pytest command and set testResults: ${fromConfig}/junit.xml`,
  discover: async (ctx) => discoverPythonFlags(ctx),
  flow: pythonFlow,
  defaultCommands: (ctx) => {
    const { build, test } = pythonCommands(ctx.root, process.platform);
    const { file, option } = results(ctx.config.root, ctx.root, ctx.name);
    return { build, ...(test ? { test: `${test} ${option}`, testResults: file } : {}) };
  },
  unusedDiagnostics: (ctx, input) => pythonUnusedDiagnostics(ctx, input),
};
