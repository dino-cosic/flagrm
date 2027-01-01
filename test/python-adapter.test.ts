import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pythonCommands, pythonEnvironment } from "../src/adapters/python/commands.js";
import { pythonUnusedDiagnostics } from "../src/adapters/python/unused.js";
import { ADAPTER_DEFAULTS } from "../src/core/adapter-defaults.js";
import { loadConfig } from "../src/core/config.js";
import { detectProjects } from "../src/core/detect.js";
import { runDoctor } from "../src/core/doctor.js";
import { configTemplate } from "../src/core/install.js";
import { getAdapter } from "../src/core/registry.js";
import { relativePath } from "../src/core/util.js";
import { projectContext } from "./support/projects.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-python-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel: string, text = "") => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const python = getAdapter("python");
const detected = () => detectProjects(tmp).map((p) => `${p.adapter} ${p.path}`);
const commands = (platform: NodeJS.Platform = "linux") => pythonCommands(tmp, platform);
const context = () => projectContext("python", tmp, { name: "api" });

describe("the python adapter", () => {
  it("is a config adapter with the Python evaluation methods", () => {
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: python, path: . }\n");
    expect(loadConfig({}, tmp).projects[0].methods).toEqual(ADAPTER_DEFAULTS.python.methods);
    expect(ADAPTER_DEFAULTS.python).toEqual({
      methods: [
        "is_enabled",
        "is_feature_enabled",
        "feature_enabled",
        "variation",
        "bool_variation",
        "get_boolean_value",
        "flag_is_active",
        "switch_is_active",
        "is_on",
      ],
      attributes: [],
    });
  });

  it("scans bin and obj, but no virtual environment, cache or build copy", () => {
    for (const rel of [
      "bin/migrate.py",
      "obj/model.py",
      "shop/flags.py",
      "templates/cart.jinja",
      "config/flags.yaml",
      ".env",
      "venv/x.py",
      "lib/site-packages/x.py",
      "shop/__pycache__/flags.py",
      "build/lib/shop/flags.py",
      "shop.egg-info/x.json",
      "poetry.lock",
    ])
      write(rel);
    expect(
      context()
        .files.map((f) => relativePath(tmp, f))
        .sort(),
    ).toEqual([".env", "bin/migrate.py", "config/flags.yaml", "obj/model.py", "shop/flags.py", "templates/cart.jinja"]);
  });

  it("keeps the folders out under the project's own globs too", () => {
    write("venv/x.py");
    write("a.py");
    const ctx = projectContext("python", tmp, { globs: ["**/*.py"] });
    expect(ctx.files.map((f) => relativePath(tmp, f))).toEqual(["a.py"]);
  });
});

describe("python detection", () => {
  it.each(["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"])("takes %s with code beside it", (marker) => {
    write(marker);
    write("app.py");
    expect(detected()).toEqual(["python ."]);
  });

  it("finds a src layout and a package below the file", () => {
    write("a/pyproject.toml");
    write("a/src/shop/cart.py");
    write("b/pyproject.toml");
    write("b/shop/__init__.py");
    write("c/requirements.txt");
    write("c/src/cart.py");
    expect(detected()).toEqual(["python a", "python b", "python c"]);
  });

  it("skips a manifest without Python code of its own, and looks below it", () => {
    write("pyproject.toml", "[tool.ruff]\nline-length = 100\n");
    write("web/index.ts");
    write("services/api/pyproject.toml");
    write("services/api/main.py");
    expect(detected()).toEqual(["python services/api"]);
  });

  it.each([
    ["pyproject.toml", '[project]\nname = "shop"\n'],
    ["pyproject.toml", '[tool.poetry]\nname = "shop"\n'],
    ["pyproject.toml", '[tool.poetry.dependencies]\npython = "^3.12"\n'],
    ["pyproject.toml", '[build-system]\nrequires = ["setuptools"]\n'],
    ["setup.py", "from setuptools import setup\nsetup()\n"],
    ["setup.cfg", "[metadata]\nname = shop\n"],
    ["setup.cfg", "[options]\npackages = find_namespace:\n"],
    ["requirements.txt", "# web\nfastapi==0.115\n"],
  ])("takes %s with code one folder below, without __init__.py (%j)", (marker, text) => {
    write(marker, text);
    write("app/main.py");
    expect(detected()).toEqual(["python ."]);
  });

  it.each([
    ["pyproject.toml", "[tool.ruff]\nline-length = 100\n[tool.mypy]\n"],
    ["pyproject.toml", "# [project]\n[tool.black]\n"],
    ["setup.cfg", "[flake8]\nmax-line-length = 100\n"],
    ["requirements.txt", "# nothing yet\n\n"],
  ])("takes no folder below %s that declares no project (%j)", (marker, text) => {
    write(marker, text);
    write("app/main.py");
    expect(detected()).toEqual([]);
  });

  it.each(
    "test tests integration_tests doc docs example examples script scripts tool tools migration migrations alembic bin build ci env venv .venv"
      .split(" ")
      .map((folder) => [folder]),
  )("takes no project from code in %s/ alone", (folder) => {
    write("pyproject.toml", "[project]\n");
    write(`${folder}/main.py`);
    expect(detected()).toEqual([]);
  });

  it.each(["test_cart.py", "cart_test.py", "conftest.py"])("takes no project from a folder with only %s", (file) => {
    write("pyproject.toml", "[project]\n");
    write(`checks/${file}`);
    expect(detected()).toEqual([]);
  });

  it("takes no project from code two folders below", () => {
    write("pyproject.toml", "[project]\n");
    write("services/api/main.py");
    expect(detected()).toEqual([]);
  });

  it.each(["docs", "examples", "tests", "tools"])("leaves a manifest of its own in %s/ alone", (folder) => {
    write(`${folder}/requirements.txt`, "sphinx\n");
    write(`${folder}/_ext/links.py`);
    expect(detected()).toEqual([]);
  });

  it("finds a flat app next to a React project", () => {
    write("web/package.json", '{ "dependencies": { "react": "^19.0.0" } }');
    write("web/tsconfig.json", "{}");
    write("api/requirements.txt", "flask\n");
    write("api/app/main.py");
    expect(detected()).toEqual(["typescript web", "python api"]);
  });

  it.each([
    ["docs", "conf.py"],
    ["tools", "x.py"],
  ])("takes the flat app at the root, not only the project in %s/", (folder, file) => {
    write("pyproject.toml", "[project]\n");
    write("app/main.py");
    write(`${folder}/requirements.txt`, "sphinx\n");
    write(`${folder}/${file}`);
    expect(detected()).toEqual(["python ."]);
  });

  const service = (dir: string) => {
    write(`${dir}/pyproject.toml`, "[project]\n");
    write(`${dir}/main.py`);
    write(`${dir}/tests/test_main.py`);
  };

  it.each(["common/util.py", "app/main.py"])("keeps the services beside a root that counts only through %s", (file) => {
    write("pyproject.toml", "[project]\n");
    write(file);
    service("api");
    service("services/jobs");
    expect(detected()).toEqual(["python .", "python api", "python services/jobs"]);
  });

  it.each(["app.py", "src/shop/cart.py", "shop/__init__.py"])(
    "takes every service into a root with %s, as before",
    (file) => {
      write("pyproject.toml", "[project]\n");
      write(file);
      write("common/util.py");
      service("api");
      expect(detected()).toEqual(["python ."]);
    },
  );

  it.each(["benchmarks/bench.py", "benchmark/b.py", "notebooks/explore.py", "notebook/n.py", "deploy/release.py"])(
    "takes no root project from %s",
    (file) => {
      write("pyproject.toml", "[project]\n");
      write(file);
      service("api");
      service("jobs");
      expect(detected()).toEqual(["python api", "python jobs"]);
    },
  );

  it.each([
    ["Pipfile", "[packages]\n"],
    ["pyproject.toml", '[dependency-groups]\ndev = ["pytest"]\n'],
    ["pyproject.toml", "[tool.pdm]\n"],
    ["pyproject.toml", "[tool.pdm.dev-dependencies]\n"],
  ])("takes the flat app below %s (%j)", (marker, text) => {
    write(marker, text);
    write("app/main.py");
    expect(detected()).toEqual(["python ."]);
  });

  it("takes a Pipfile with code beside it", () => {
    write("Pipfile");
    write("app.py");
    expect(detectProjects(tmp).map((p) => p.marker)).toEqual(["Pipfile"]);
  });

  it("takes a Django project marked only by manage.py", () => {
    write("requirements/base.txt", "django\n");
    write("manage.py");
    write("shop/views.py");
    expect(detectProjects(tmp).map((p) => `${p.path} ${p.marker}`)).toEqual([". manage.py"]);
  });

  it.each(["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"])(
    "names %s, not Pipfile or manage.py, as the marker beside them",
    (marker) => {
      write(marker);
      write("Pipfile");
      write("manage.py");
      expect(detectProjects(tmp).map((p) => p.marker)).toEqual([marker]);
    },
  );

  it("changes nothing for a manifest of only tool settings beside manage.py or a Pipfile", () => {
    write("pyproject.toml", "[tool.ruff]\n");
    write("Pipfile");
    write("app/main.py");
    expect(detected()).toEqual([]);
  });

  it.each(["Pipfile", "manage.py"])("keeps a service beside a root marked only by %s", (marker) => {
    write(marker);
    write("app.py");
    service("api");
    expect(detected()).toEqual(["python .", "python api"]);
  });

  it.each(["tools", "examples"])("takes no project marked only by manage.py in %s/", (folder) => {
    write(`${folder}/demo/manage.py`);
    expect(detected()).toEqual([]);
  });

  it("doesn't count a folder that is a project of its own", () => {
    write("pyproject.toml", "[project]\n");
    write("api/pyproject.toml");
    write("api/main.py");
    expect(detected()).toEqual(["python api"]);
  });

  it.each(["", "services/"])("keeps two services under %s apart below a root that declares a project", (parent) => {
    write("pyproject.toml", "[project]\n");
    for (const name of ["api", "jobs"]) {
      write(`${parent}${name}/pyproject.toml`);
      write(`${parent}${name}/main.py`);
    }
    expect(detected()).toEqual([`python ${parent}api`, `python ${parent}jobs`]);
  });

  it("keeps the topmost project and ignores vendored ones", () => {
    write("requirements.txt");
    write("app.py");
    write("tools/requirements.txt");
    write("tools/x.py");
    write("venv/lib/setup.py");
    expect(detected()).toEqual(["python ."]);
  });

  it("writes the commands that fit the project, commented out", () => {
    write("api/uv.lock");
    write("api/pyproject.toml", '[project]\ndependencies = ["pytest"]\n[tool.mypy]\n');
    write("api/main.py");
    const template = configTemplate(detectProjects(tmp), undefined, tmp);
    expect(template).toContain(
      [
        "  - name: api",
        "    adapter: python",
        "    path: ./api",
        "    # build: uv run --frozen mypy .",
        '    # test: uv run --frozen pytest --junitxml="../.flagrm/test-results/api/junit.xml"',
        "    # testResults: ./.flagrm/test-results/api/junit.xml",
        `    # methods: [${ADAPTER_DEFAULTS.python.methods.join(", ")}]`,
      ].join("\n"),
    );
  });
});

describe("python commands", () => {
  beforeEach(() => write("pyproject.toml", '[project]\ndependencies = ["pytest>=8"]\n[tool.mypy]\n'));

  it.each([
    ["uv.lock", "uv run --frozen"],
    ["poetry.lock", "poetry run"],
    ["Pipfile.lock", "pipenv run"],
  ])("runs through %s", (lock, prefix) => {
    write(lock);
    expect(commands()).toEqual({ build: `${prefix} mypy .`, test: `${prefix} pytest` });
  });

  it.each([".venv", "venv"])("else through the %s Python", (venv) => {
    write(`${venv}/bin/python`);
    write(`${venv}/Scripts/python.exe`);
    expect(commands()).toEqual({ build: `${venv}/bin/python -m mypy .`, test: `${venv}/bin/python -m pytest` });
    expect(commands("win32").test).toBe(`${venv}\\Scripts\\python -m pytest`);
  });

  it("else through the system Python", () => {
    expect(commands()).toEqual({ build: "python3 -m mypy .", test: "python3 -m pytest" });
    expect(commands("win32")).toEqual({ build: "python -m mypy .", test: "python -m pytest" });
  });

  it.each([
    ["files", "pyproject.toml", '[tool.mypy]\nfiles = ["shop"]\n'],
    ["packages", "mypy.ini", "[mypy]\npackages = shop\n"],
    ["modules", ".mypy.ini", "[mypy]\nmodules: shop\n"],
    ["files", "setup.cfg", "[mypy]\nfiles = shop\n"],
  ])("gives mypy no path when %s is set in %s", (_key, file, text) => {
    write("pyproject.toml", "");
    write(file, text);
    expect(commands().build).toBe("python3 -m mypy");
  });

  it("gives mypy a path when another section sets files", () => {
    write("pyproject.toml", "[tool.mypy]\nstrict = true\n[tool.other]\nfiles = []\n");
    expect(commands().build).toBe("python3 -m mypy .");
  });

  it.each([
    ["mypy.ini", "", "mypy ."],
    ["pyproject.toml", "[[tool.mypy.overrides]]\nmodule = 'x'\n", "mypy ."],
    ["pyproject.toml", "[tool.pyright]\n", "pyright"],
    ["pyrightconfig.json", "{}", "pyright"],
    ["pyproject.toml", "[tool.ty.rules]\n", "ty check"],
    ["ty.toml", "", "ty check"],
  ])("builds with the type checker %s configures (%s)", (file, text, tool) => {
    write("pyproject.toml", "");
    write(file, text);
    expect(commands().build).toBe(`python3 -m ${tool}`);
  });

  it("prefers mypy, then pyright, then ty", () => {
    write("pyproject.toml", "[tool.ty]\n[tool.pyright]\n");
    expect(commands().build).toBe("python3 -m pyright");
    write("mypy.ini", "[mypy]\n");
    expect(commands().build).toBe("python3 -m mypy .");
  });

  it("has no build without a configured type checker, and no test without pytest", () => {
    write("pyproject.toml", '[project]\nname = "shop"\n# pytest\n');
    write("requirements.txt", "django\n");
    expect(commands()).toEqual({});
  });

  it.each([
    ["requirements-dev.txt", "pytest==8.3.0\n"],
    ["requirements/test.txt", "pytest-django\n"],
    ["pyproject.toml", '[tool.poetry.group.dev.dependencies]\npytest = "^8"\n'],
    ["pyproject.toml", "[tool.pytest.ini_options]\n"],
    ["pytest.ini", "[pytest]\n"],
    ["setup.cfg", "[tool:pytest]\n"],
    ["tox.ini", "[pytest]\n"],
    ["Pipfile", '[dev-packages]\npytest = "*"\n'],
    ["tests/conftest.py", ""],
  ])("tests with pytest when %s says so", (file, text) => {
    write("pyproject.toml", "");
    write(file, text);
    expect(commands().test).toBe("python3 -m pytest");
  });

  it("asks pytest for results in .flagrm/, relative to the project", () => {
    write("api/pyproject.toml", "");
    write("api/conftest.py");
    const ctx = projectContext("python", path.join(tmp, "api"), { name: "api" }, { root: tmp });
    const prefix = process.platform === "win32" ? "python -m" : "python3 -m";
    expect(python.defaultCommands?.(ctx)).toEqual({
      build: undefined,
      test: `${prefix} pytest --junitxml="../.flagrm/test-results/api/junit.xml"`,
      testResults: path.join(tmp, ".flagrm", "test-results", "api", "junit.xml"),
    });
  });
});

describe("python build gaps", () => {
  const gaps = (command: string | undefined) => python.buildGaps?.(command, context()) ?? [];

  it("says without a build command what only a test run would catch", () => {
    expect(gaps(undefined)).toEqual([
      {
        message:
          "no type checker: a call to deleted code only fails if a test runs it. Configure mypy, pyright or ty, or set build",
      },
    ]);
  });

  it("warns when mypy skips unannotated functions", () => {
    write("pyproject.toml", "[tool.mypy]\n");
    const [gap] = gaps("python3 -m mypy .");
    expect(gap.message).toContain("without annotations");
    expect(gap.message).toContain("check_untyped_defs");
    expect(gap.changed?.test("shop/cart.py")).toBe(true);
  });

  it.each([
    ["pyproject.toml", "[tool.mypy]\ncheck_untyped_defs = true\n"],
    ["pyproject.toml", "[tool.mypy]\nstrict = true\n"],
    ["mypy.ini", "[mypy]\nstrict = True\n"],
  ])("is quiet when %s checks them", (file, text) => {
    write(file, text);
    expect(gaps("mypy .")).toEqual([]);
  });

  it("is quiet with the option in the command, and for other checkers", () => {
    expect(gaps("mypy --check-untyped-defs .")).toEqual([]);
    expect(gaps("mypy --strict .")).toEqual([]);
    expect(gaps("pyright")).toEqual([]);
  });

  it("reaches doctor", async () => {
    write("flagrm.config.yaml", "projects:\n  - { name: api, adapter: python, path: . }\n");
    write("pyproject.toml", "");
    const messages = (await runDoctor(tmp)).checks.map((c) => c.message);
    expect(messages).toContain(
      "api: no type checker: a call to deleted code only fails if a test runs it. Configure mypy, pyright or ty, or set build",
    );
  });
});

describe("the environment of a project below its workspace", () => {
  const ROOT = '[tool.uv.workspace]\nmembers = [\n  "packages/*",\n]\nexclude = ["packages/old"]\n';
  const OWN = '[project]\nname = "api"\n';
  const prefix = (project: string, platform: NodeJS.Platform = "linux", stop = tmp) =>
    pythonEnvironment(path.join(tmp, project), platform, stop).prefix.join(" ");

  it("runs a uv workspace member through the root's lock file", () => {
    write("pyproject.toml", ROOT);
    write("uv.lock");
    write("packages/api/pyproject.toml", OWN);
    expect(prefix("packages/api")).toBe("uv run --frozen");
  });

  it.each(["tools/api", "packages/old"])("leaves the workspace's lock alone for %s, not a member", (project) => {
    write("pyproject.toml", ROOT);
    write("uv.lock");
    write(".venv/bin/python");
    write(`${project}/pyproject.toml`, OWN);
    expect(prefix(project)).toBe("python3 -m");
  });

  it.each(["uv.lock", "poetry.lock", "Pipfile.lock"])("leaves the %s of another project above alone", (lock) => {
    write("pyproject.toml", '[project]\nname = "other"\n');
    write(lock);
    write("services/api/pyproject.toml", OWN);
    expect(prefix("services/api")).toBe("python3 -m");
  });

  it.each([
    ["uv.lock", "uv run --frozen"],
    ["poetry.lock", "poetry run"],
    ["Pipfile.lock", "pipenv run"],
  ])("takes the %s above a folder that declares no project of its own", (lock, expected) => {
    write("pyproject.toml", OWN);
    write(lock);
    write("services/api/requirements.txt", "flask\n");
    expect(prefix("services/api")).toBe(expected);
  });

  it("uses the virtual environment above, by a path from the project", () => {
    write(".venv/bin/python");
    write(".venv/Scripts/python.exe");
    write("services/api/pyproject.toml", OWN);
    expect(prefix("services/api")).toBe("../../.venv/bin/python -m");
    expect(prefix("services/api", "win32")).toBe("..\\..\\.venv\\Scripts\\python -m");
  });

  it("takes the nearest one", () => {
    write("pyproject.toml", ROOT);
    write("uv.lock");
    write("packages/api/pyproject.toml", OWN);
    write("packages/api/.venv/bin/python");
    expect(prefix("packages/api")).toBe(".venv/bin/python -m");
  });

  it("looks nowhere above the config's folder, nor above a project outside it", () => {
    write("uv.lock");
    write("repo/services/api/requirements.txt");
    write("elsewhere/requirements.txt");
    expect(prefix("repo/services/api", "linux", path.join(tmp, "repo"))).toBe("python3 -m");
    expect(prefix("elsewhere", "linux", path.join(tmp, "repo"))).toBe("python3 -m");
  });

  it("gives the default commands and Ruff the workspace's environment", () => {
    write("pyproject.toml", ROOT);
    write("uv.lock");
    write("packages/api/pyproject.toml", `${OWN}dependencies = ["pytest"]\n`);
    write("packages/api/a.py", "x = 1\n");
    const ctx = projectContext("python", path.join(tmp, "packages", "api"), { name: "api" }, { root: tmp });
    expect(python.defaultCommands?.(ctx)?.test).toContain("uv run --frozen pytest");
    const calls: string[][] = [];
    pythonUnusedDiagnostics(
      ctx,
      { changedFiles: [path.join(ctx.root, "a.py")], baselineText: () => undefined },
      (args) => {
        calls.push(args);
        return "[]";
      },
    );
    expect(calls[0].slice(0, 4)).toEqual(["uv", "run", "--no-sync", "ruff"]);
    expect(configTemplate(detectProjects(tmp), undefined, tmp)).toContain("# test: uv run --frozen pytest");
  });
});

describe("the tools of a uv workspace member, configured at the workspace root", () => {
  const ROOT = '[project]\nname = "ws"\n\n[tool.uv.workspace]\nmembers = ["packages/*"]\nexclude = ["packages/old"]\n';
  const member = (name = "api", test = "tests/test_app.py") => {
    write("uv.lock");
    write(`packages/${name}/pyproject.toml`, `[project]\nname = "${name}"\n`);
    write(`packages/${name}/${test}`, "def test_a():\n    pass\n");
    return path.join(tmp, "packages", name);
  };
  const of = (dir: string) => pythonCommands(dir, "linux", tmp);

  it.each([
    [
      "pyproject.toml",
      '[tool.mypy]\nfiles = ["packages"]\n',
      "uv run --frozen mypy --config-file ../../pyproject.toml .",
    ],
    ["mypy.ini", "[mypy]\npackages = api\n", "uv run --frozen mypy --config-file ../../mypy.ini ."],
    ["setup.cfg", "[mypy]\nstrict = true\n", "uv run --frozen mypy --config-file ../../setup.cfg ."],
    [
      "mypy.ini",
      "[mypy]\nmypy_path = $MYPY_CONFIG_FILE_DIR/src\n",
      "uv run --frozen mypy --config-file ../../mypy.ini .",
    ],
    ["pyrightconfig.json", '{ "include": ["packages"] }\n', "uv run --frozen pyright -p ../.. ."],
    ["pyproject.toml", "[tool.pyright]\n", "uv run --frozen pyright -p ../.. ."],
    ["ty.toml", "", "uv run --frozen ty check --project ../.. ."],
    ["pyproject.toml", "[tool.ty.rules]\n", "uv run --frozen ty check --project ../.. ."],
  ])("takes the type checker from the root's %s", (file, text, build) => {
    write("pyproject.toml", ROOT);
    write(file, file === "pyproject.toml" ? `${ROOT}\n${text}` : text);
    expect(of(member()).build).toBe(build);
  });

  it("leaves mypy out when the root's settings name paths relative to the root", () => {
    write("pyproject.toml", `${ROOT}\n[tool.mypy]\nmypy_path = "src"\n\n[tool.ty]\n`);
    expect(of(member()).build).toBeUndefined();
  });

  it("prefers the member's own configuration", () => {
    write("pyproject.toml", `${ROOT}\n[tool.mypy]\n`);
    const dir = member();
    write("packages/api/pyrightconfig.json", "{}");
    expect(of(dir).build).toBe("uv run --frozen pyright");
  });

  it.each([
    ["pytest.ini", "[pytest]\n"],
    ["pyproject.toml", '\n[dependency-groups]\ndev = ["pytest>=8"]\n'],
    ["conftest.py", ""],
  ])("runs pytest the root's %s names, in a member with test files", (file, text) => {
    write("pyproject.toml", ROOT);
    write(file, file === "pyproject.toml" ? `${ROOT}${text}` : text);
    expect(of(member()).test).toBe("uv run --frozen pytest");
    expect(of(member("web", "web/app_test.py")).test).toBe("uv run --frozen pytest");
    expect(of(member("lib", "lib.py")).test).toBeUndefined();
  });

  it("takes no pytest from another member's conftest.py", () => {
    write("pyproject.toml", ROOT);
    member("web", "conftest.py");
    expect(of(member()).test).toBeUndefined();
  });

  it("takes nothing from a folder the project is no workspace member of", () => {
    write("pyproject.toml", `${ROOT}\n[tool.mypy]\n`);
    write("pytest.ini", "[pytest]\n");
    expect(of(member("old"))).toEqual({});
    write("pyproject.toml", '[project]\nname = "ws"\n\n[tool.mypy]\n');
    expect(of(member())).toEqual({});
  });

  it("reads whether mypy checks functions without annotations from the root", () => {
    write("pyproject.toml", `${ROOT}\n[tool.mypy]\nstrict = true\n`);
    member();
    const ctx = projectContext("python", path.join(tmp, "packages", "api"), { name: "api" }, { root: tmp });
    const command = "uv run --frozen mypy --config-file ../../pyproject.toml .";
    expect(python.buildGaps?.(command, ctx)).toEqual([]);
  });
});
