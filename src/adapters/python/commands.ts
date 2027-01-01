/**
 * How a Python project runs its tools, read from the files in its directory:
 * the environment (uv, Poetry, Pipenv, a virtual environment or the system
 * Python), the type checker it configures and whether it tests with pytest.
 * The configuration files are read by their lines, which is enough for a
 * section header and the few keys asked about.
 */

import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";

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

export function pythonEnvironment(root: string, platform: NodeJS.Platform): PythonEnvironment {
  if (has(root, "uv.lock")) return { kind: "uv", prefix: ["uv", "run", "--frozen"] };
  if (has(root, "poetry.lock")) return { kind: "poetry", prefix: ["poetry", "run"] };
  if (has(root, "Pipfile.lock")) return { kind: "pipenv", prefix: ["pipenv", "run"] };
  const windows = platform === "win32";
  for (const dir of [".venv", "venv"]) {
    if (!has(root, `${dir}/${windows ? "Scripts/python.exe" : "bin/python"}`)) continue;
    // `cmd.exe` only finds a program written with backslashes.
    return { kind: "venv", prefix: [windows ? `${dir}\\Scripts\\python` : `${dir}/bin/python`, "-m"] };
  }
  return { kind: "system", prefix: [windows ? "python" : "python3", "-m"] };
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

/** The settings of the configuration mypy reads, in its order of preference; undefined without one. */
function mypySettings(root: string): string | undefined {
  for (const file of ["mypy.ini", ".mypy.ini"]) {
    const text = read(root, file);
    if (text !== undefined) return sections(text).get("mypy") ?? "";
  }
  for (const [file, name] of [
    ["pyproject.toml", "tool.mypy"],
    ["setup.cfg", "mypy"],
  ]) {
    if (hasSection(root, file, name)) return sections(read(root, file) as string).get(name) ?? "";
  }
  return undefined;
}

/** Whether mypy's configuration has it check functions without annotations. */
export function mypyChecksUntyped(root: string): boolean {
  return /^[ \t]*(?:check_untyped_defs|strict)\s*[=:]\s*(?:true|1|yes|on)\b/im.test(mypySettings(root) ?? "");
}

function typeChecker(root: string): string[] | undefined {
  const mypy = mypySettings(root);
  // `mypy .` would override the files the configuration names.
  if (mypy !== undefined) return /^[ \t]*(?:files|packages|modules)[ \t]*[=:]/m.test(mypy) ? ["mypy"] : ["mypy", "."];
  if (has(root, "pyrightconfig.json") || hasSection(root, "pyproject.toml", "tool.pyright")) return ["pyright"];
  if (has(root, "ty.toml") || hasSection(root, "pyproject.toml", "tool.ty")) return ["ty", "check"];
  return undefined;
}

/** `pytest` or a plugin of it, as a requirement or a dependency table's key. */
const PYTEST_DEPENDENCY = /(?:^|["'])[ \t]*pytest(?![\w.])/m;

function usesPytest(root: string): boolean {
  if (["pytest.ini", ".pytest.ini"].some((file) => has(root, file))) return true;
  if (hasSection(root, "pyproject.toml", "tool.pytest") || hasSection(root, "setup.cfg", "tool:pytest")) return true;
  if (hasSection(root, "tox.ini", "pytest")) return true;
  const options = { cwd: root, expandDirectories: false, ignore: ["**/venv/**", "**/node_modules/**"] };
  const manifests = [
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "Pipfile",
    ...globSync(["requirements*.txt", "requirements/*.txt"], options),
  ];
  if (manifests.some((file) => PYTEST_DEPENDENCY.test(read(root, file)?.replace(/^[ \t]*#.*$/gm, "") ?? "")))
    return true;
  return globSync("**/conftest.py", options).length > 0;
}

/** The type check and test commands of the project in `root`; the test command without its results option. */
export function pythonCommands(root: string, platform: NodeJS.Platform): { build?: string; test?: string } {
  const { prefix } = pythonEnvironment(root, platform);
  const command = (tool: string[]) => [...prefix, ...tool].join(" ");
  const checker = typeChecker(root);
  return {
    ...(checker ? { build: command(checker) } : {}),
    ...(usesPytest(root) ? { test: command(["pytest"]) } : {}),
  };
}
