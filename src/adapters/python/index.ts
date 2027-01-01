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

const MANIFESTS = "**/{pyproject.toml,setup.py,setup.cfg,requirements.txt,Pipfile,manage.py}";
/** Manifests that only count in a folder without another one; `manage.py` only without a `Pipfile` too. */
const FALLBACKS = ["Pipfile", "manage.py"];
const VENDORED = /(?:^|\/)(?:venv|site-packages|vendor)\//;

/** Folders whose code alone doesn't make a project of the manifest above them. */
const NOT_AN_APP = new Set(
  [
    "test tests doc docs example examples script scripts tool tools migration migrations alembic",
    "benchmark benchmarks notebook notebooks deploy bin build ci env venv",
  ]
    .join(" ")
    .split(" "),
);

/** What the Python files in and below a manifest's folder say about it. */
interface Code {
  /** Code beside the manifest, in `src/` or in a package one level below. */
  here: boolean;
  /** Folders one level below with code an app may be made of, as `app/main.py`. */
  flat: string[];
}

function codeIn(dir: string): Code {
  const patterns = ["*.py", "*/*.py", "src/*/*.py"];
  const files = globSync(patterns, { cwd: dir, expandDirectories: false, ignore: IGNORE }).map((file) =>
    file.split("/"),
  );
  const here = files.some(([first, second, third]) => !second || third || first === "src" || second === "__init__.py");
  const flat = files
    .filter(([folder, name, deeper]) => name && !deeper && !NOT_AN_APP.has(folder))
    .filter(([folder, name]) => name !== "conftest.py" && !isTestPath(`${folder}/${name}`))
    .map(([folder]) => folder);
  return { here, flat };
}

const dirOf = (file: string) => path.posix.dirname(file);
const inExcluded = (dir: string) => dir.split("/").some((folder) => NOT_AN_APP.has(folder));
const isBelow = (dir: string, parent: string) => (parent === "." ? dir !== "." : dir.startsWith(`${parent}/`));

/** The manifests that count: in a folder with a usual one, a `Pipfile` or `manage.py` changes nothing. */
function manifestsIn(files: string[]): string[] {
  const rank = (file: string) => FALLBACKS.indexOf(path.posix.basename(file));
  const best = new Map<string, number>();
  for (const file of files) best.set(dirOf(file), Math.min(best.get(dirOf(file)) ?? FALLBACKS.length, rank(file)));
  return files.filter((file) => rank(file) === best.get(dirOf(file)));
}

/**
 * The topmost manifest of each tree that has code; one with only tool settings has none.
 *
 * A usual manifest (not a `Pipfile` or `manage.py`) with code beside it, in
 * `src/` or in a package takes in every project below it. Every other project
 * stands beside the ones found that way below it, unless they are in a folder
 * such as `docs`: otherwise their tests would no longer run. That is a project
 * marked by a `Pipfile` or `manage.py`, and one with a flat layout: a manifest
 * that declares a project, with a folder that isn't a project of its own.
 */
function detect({ cwd, find }: DetectInput): FoundProject[] {
  const manifests = manifestsIn(find(MANIFESTS).filter((file) => !VENDORED.test(file)));
  const isFallback = (file: string) => FALLBACKS.includes(path.posix.basename(file));
  // Each folder is read once, however many manifests it has.
  const code = new Map([...new Set(manifests.map(dirOf))].map((dir) => [dir, codeIn(path.join(cwd, dir))]));
  const here = (file: string) => (code.get(dirOf(file)) as Code).here;
  const usual = manifests.filter((file) => here(file) && !isFallback(file));
  const usualDirs = new Set(usual.map(dirOf));
  const isFlat = (file: string) => {
    const dir = dirOf(file);
    return (
      (code.get(dir) as Code).flat.some((folder) => !usualDirs.has(path.posix.join(dir, folder))) &&
      declaresPythonProject(path.join(cwd, dir), path.posix.basename(file))
    );
  };
  const own = topmost(usual);
  const others = manifests.filter(
    (file) =>
      !usualDirs.has(dirOf(file)) && !inExcluded(dirOf(file)) && ((isFallback(file) && here(file)) || isFlat(file)),
  );
  const added = topmost(others).filter((file) => !own.some((kept) => isBelow(dirOf(file), dirOf(kept))));
  const kept = own.filter(
    (file) => !(inExcluded(dirOf(file)) && added.some((root) => isBelow(dirOf(file), dirOf(root)))),
  );
  // Upper folders first, as `topmost` orders them.
  const depth = (file: string) => file.split("/").length;
  return [...kept, ...added]
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
    .map((marker) => ({ path: dirOf(marker), marker }));
}

/** Where pytest writes its results, and the option that asks it to. */
function results(configRoot: string, projectRoot: string, name: string) {
  const file = path.join(configRoot, ".flagrm", "test-results", name, "junit.xml");
  return { file, option: `--junitxml="${relativePath(projectRoot, file)}"` };
}

function configLines(p: DetectedProject, cwd: string): string[] {
  const root = path.join(cwd, p.path);
  const { build, test } = pythonCommands(root, process.platform, cwd);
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
  return mypyChecksUntyped(ctx.root, ctx.config.root) ? [] : [{ message: UNTYPED, changed: /\.py$/ }];
}

export const pythonAdapter: Adapter = {
  id: "python",
  searchesJson: true,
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
    const { build, test } = pythonCommands(ctx.root, process.platform, ctx.config.root);
    const { file, option } = results(ctx.config.root, ctx.root, ctx.name);
    return { build, ...(test ? { test: `${test} ${option}`, testResults: file } : {}) };
  },
  unusedDiagnostics: (ctx, input) => pythonUnusedDiagnostics(ctx, input),
};
