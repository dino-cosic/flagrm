/**
 * How a Python project runs its tools, read from the files in its directory:
 * the environment (uv, Poetry, Pipenv, a virtual environment or the system
 * Python), the type checker it configures and whether it tests with pytest.
 * The configuration files are read by their lines, which is enough for a
 * section header and the few keys asked about.
 */

import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { globSync } from "tinyglobby";
import { relativePath } from "../../core/util.js";

const read = (root: string, file: string): string | undefined => {
  try {
    return fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");
  } catch {
    return undefined;
  }
};
const has = (root: string, file: string) => fs.existsSync(path.join(root, file));

/** The environment of a project: the program and arguments a tool runs through. */
export interface PythonEnvironment {
  kind: "uv" | "poetry" | "pipenv" | "venv" | "system";
  /** `uv run --frozen`, `.venv/bin/python -m`, ... */
  prefix: string[];
}

export function pythonEnvironment(root: string, platform: NodeJS.Platform, stop = root): PythonEnvironment {
  const windows = platform === "win32";
  // The nearest lock file or virtual environment, up to `stop`: a uv workspace keeps both at its root.
  for (const dir of [root, ...above(root, stop)]) {
    if (dir !== root && anotherProject(dir, root)) continue;
    if (has(dir, "uv.lock")) return { kind: "uv", prefix: ["uv", "run", "--frozen"] };
    if (has(dir, "poetry.lock")) return { kind: "poetry", prefix: ["poetry", "run"] };
    if (has(dir, "Pipfile.lock")) return { kind: "pipenv", prefix: ["pipenv", "run"] };
    const up = path.relative(root, dir).split(path.sep);
    for (const venv of [".venv", "venv"]) {
      if (!has(dir, `${venv}/${windows ? "Scripts/python.exe" : "bin/python"}`)) continue;
      // `cmd.exe` only finds a program written with backslashes.
      const program = [...up, venv, ...(windows ? ["Scripts", "python"] : ["bin", "python"])].filter(Boolean);
      return { kind: "venv", prefix: [program.join(windows ? "\\" : "/"), "-m"] };
    }
  }
  return { kind: "system", prefix: [windows ? "python" : "python3", "-m"] };
}

/** The folders above `root` up to `stop`, nearest first; none when `root` isn't below `stop`. */
function above(root: string, stop: string): string[] {
  const rel = path.relative(stop, root);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return [];
  const out: string[] = [];
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    out.push(dir);
    if (!path.relative(stop, dir)) return out;
  }
}

/** Whether a manifest in `dir` makes it a project of its own, not part of the one above. */
const definesProject = (dir: string) =>
  ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile"].some(
    (file) => has(dir, file) && declaresPythonProject(dir, file),
  );

/**
 * Whether the locks and virtual environment in `dir` are another project's, not
 * `root`'s below it: both are projects of their own and `dir` isn't the uv
 * workspace that `root` is a member of.
 */
function anotherProject(dir: string, root: string): boolean {
  if (!definesProject(root) || uvMember(dir, relativePath(dir, root))) return false;
  return definesProject(dir) || ["uv.lock", "poetry.lock", "Pipfile.lock"].some((lock) => has(dir, lock));
}

/** Whether `[tool.uv.workspace]` of `dir` has `member` (relative to it) among its members. */
function uvMember(dir: string, member: string): boolean {
  const text = read(dir, "pyproject.toml");
  if (text === undefined) return false;
  const all = sections(text);
  const workspace = `${all.get("tool.uv.workspace") ?? ""}${all.get("tool.uv") ?? ""}`;
  const globs = (key: string) => {
    const list = new RegExp(`(?<![\\w-])${key}\\s*=\\s*\\[([^\\]]*)\\]`).exec(workspace)?.[1] ?? "";
    return [...list.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]).replace(/^\.\/|\/+$/g, ""));
  };
  const matches = (key: string) => {
    const patterns = globs(key);
    return patterns.length > 0 && picomatch(patterns)(member);
  };
  return matches("members") && !matches("exclude");
}

/** The lines of every section of a TOML or ini file, by header. */
function sections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let name = "";
  for (const line of text.split("\n")) {
    const header = /^\s*\[\[?([^\][]+)\]\]?\s*(?:[#;].*)?$/.exec(line);
    if (header) name = header[1].trim();
    if (/^\s*[#;]/.test(line)) continue;
    out.set(name, `${out.get(name) ?? ""}${line}\n`);
  }
  return out;
}

/** Whether `file` has the section `name` or one below it. */
function hasSection(root: string, file: string, name: string): boolean {
  const text = read(root, file);
  return text !== undefined && [...sections(text).keys()].some((s) => s === name || s.startsWith(`${name}.`));
}

/**
 * Whether the manifest describes a project of its own, not only tool settings:
 * `[project]`, `[build-system]`, `[dependency-groups]`, Poetry or PDM in
 * `pyproject.toml`, `[metadata]` or `[options]` in `setup.cfg`, a requirement in
 * `requirements.txt`, any `setup.py`, `Pipfile` or `manage.py`.
 */
export function declaresPythonProject(root: string, file: string): boolean {
  if (file === "setup.py" || file === "Pipfile" || file === "manage.py") return true;
  if (file === "requirements.txt") return /^[ \t]*[^#\s]/m.test(read(root, file) ?? "");
  const names =
    file === "setup.cfg"
      ? ["metadata", "options"]
      : ["project", "build-system", "dependency-groups", "tool.poetry", "tool.pdm"];
  return names.some((name) => hasSection(root, file, name));
}

/** The configuration mypy reads in `dir`, in its order of preference, and its settings. */
function mypyConfig(dir: string): { file: string; settings: string } | undefined {
  for (const file of ["mypy.ini", ".mypy.ini"]) {
    const text = read(dir, file);
    if (text !== undefined) return { file, settings: sections(text).get("mypy") ?? "" };
  }
  for (const [file, name] of [
    ["pyproject.toml", "tool.mypy"],
    ["setup.cfg", "mypy"],
  ]) {
    if (hasSection(dir, file, name)) return { file, settings: sections(read(dir, file) as string).get(name) ?? "" };
  }
  return undefined;
}

/** The uv workspace that has the project in `root` as a member, looked for up to `stop`. */
function uvWorkspace(root: string, stop: string): string | undefined {
  return above(root, stop).find((dir) => uvMember(dir, relativePath(dir, root)));
}

type Checker = "mypy" | "pyright" | "ty";

/** The type checker `dir` configures. */
function configuredChecker(dir: string): Checker | undefined {
  if (mypyConfig(dir)) return "mypy";
  if (has(dir, "pyrightconfig.json") || hasSection(dir, "pyproject.toml", "tool.pyright")) return "pyright";
  if (has(dir, "ty.toml") || hasSection(dir, "pyproject.toml", "tool.ty")) return "ty";
  return undefined;
}

/** Whether mypy's configuration has it check functions without annotations. */
export function mypyChecksUntyped(root: string, stop = root): boolean {
  const workspace = configuredChecker(root) ? undefined : uvWorkspace(root, stop);
  const settings = mypyConfig(workspace ?? root)?.settings ?? "";
  return /^[ \t]*(?:check_untyped_defs|strict)\s*[=:]\s*(?:true|1|yes|on)\b/im.test(settings);
}

/** Settings mypy resolves against the working folder, not the configuration file's. */
const CWD_RELATIVE = /^[ \t]*(?:mypy_path|custom_typeshed_dir|python_executable)[ \t]*[=:](?!.*MYPY_CONFIG_FILE_DIR)/m;

/**
 * The type check of the project in `root`: as it configures it, else, for a uv
 * workspace member, as the workspace root does. The root's configuration is
 * passed to the checker, and the paths to check are the member's folder.
 */
function typeChecker(root: string, workspace: string | undefined): string[] | undefined {
  const own = configuredChecker(root);
  if (own === "pyright") return ["pyright"];
  if (own === "ty") return ["ty", "check"];
  if (own === "mypy") {
    // `mypy .` would override the files the configuration names.
    const named = /^[ \t]*(?:files|packages|modules)[ \t]*[=:]/m.test(mypyConfig(root)?.settings ?? "");
    return named ? ["mypy"] : ["mypy", "."];
  }
  if (workspace === undefined) return undefined;
  const up = relativePath(root, workspace);
  const checker = configuredChecker(workspace);
  if (checker === "pyright") return ["pyright", "-p", up, "."];
  if (checker === "ty") return ["ty", "check", "--project", up, "."];
  const mypy = mypyConfig(workspace);
  if (!mypy || CWD_RELATIVE.test(mypy.settings)) return undefined;
  return ["mypy", "--config-file", `${up}/${mypy.file}`, "."];
}

/** `pytest` or a plugin of it, as a requirement or a dependency table's key. */
const PYTEST_DEPENDENCY = /(?:^|["'])[ \t]*pytest(?![\w.])/m;

const NOT_OWN = ["**/.venv/**", "**/venv/**", "**/node_modules/**"];

/** Whether `root` uses pytest; `conftests` is where a `conftest.py` counts. */
function usesPytest(root: string, conftests: string[]): boolean {
  if (["pytest.ini", ".pytest.ini"].some((file) => has(root, file))) return true;
  if (hasSection(root, "pyproject.toml", "tool.pytest") || hasSection(root, "setup.cfg", "tool:pytest")) return true;
  if (hasSection(root, "tox.ini", "pytest")) return true;
  const options = { cwd: root, expandDirectories: false, ignore: NOT_OWN };
  const manifests = [
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    ...globSync(["requirements*.txt", "requirements/*.txt"], options),
  ];
  if (manifests.some((file) => PYTEST_DEPENDENCY.test(read(root, file)?.replace(/^[ \t]*#.*$/gm, "") ?? "")))
    return true;
  return globSync(conftests, options).length > 0;
}

function hasTestFiles(root: string): boolean {
  return globSync(["**/test_*.py", "**/*_test.py"], { cwd: root, ignore: NOT_OWN }).length > 0;
}

/**
 * The type check and test commands of the project in `root`; the test command
 * without its results option. Its environment, and the uv workspace it is a
 * member of, are looked for up to `stop`.
 */
export function pythonCommands(
  root: string,
  platform: NodeJS.Platform,
  stop = root,
): { build?: string; test?: string } {
  const { prefix } = pythonEnvironment(root, platform, stop);
  const command = (tool: string[]) => [...prefix, ...tool].join(" ");
  const workspace = uvWorkspace(root, stop);
  const checker = typeChecker(root, workspace);
  // The root's `testpaths` and other members' `conftest.py` files say nothing about this one.
  const pytest =
    usesPytest(root, ["**/conftest.py"]) ||
    (workspace !== undefined && usesPytest(workspace, ["conftest.py", "tests/conftest.py"]) && hasTestFiles(root));
  return {
    ...(checker ? { build: command(checker) } : {}),
    ...(pytest ? { test: command(["pytest"]) } : {}),
  };
}
