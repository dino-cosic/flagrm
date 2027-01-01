/** Core asks adapters through their hooks; the generic adapter, which has none, stands in for a new one. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Adapter, DetectInput } from "../src/core/adapter.js";
import { ADAPTER_DEFAULTS } from "../src/core/adapter-defaults.js";
import { ADAPTER_IDS, loadConfig } from "../src/core/config.js";
import { detectProjects } from "../src/core/detect.js";
import { commonDir, topmost } from "../src/core/detect-markers.js";
import { runDoctor } from "../src/core/doctor.js";
import { configTemplate } from "../src/core/install.js";
import { getAdapter } from "../src/core/registry.js";
import type { CheckId, VerifyReport } from "../src/core/types.js";
import { removal } from "./support/removal.js";

const generic = getAdapter("generic");
const original = { ...generic };
let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-contract-")));
});

afterEach(() => {
  for (const key of Object.keys(generic)) delete generic[key as keyof Adapter];
  Object.assign(generic, original);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

describe("adapter defaults", () => {
  it("are what a project of every adapter gets without its own", () => {
    for (const id of ADAPTER_IDS) {
      write("flagrm.config.yaml", `projects:\n  - { name: p, adapter: ${id}, path: . }\n`);
      const [project] = loadConfig({}, tmp).projects;
      expect({ methods: project.methods, attributes: project.attributes }).toEqual(ADAPTER_DEFAULTS[id]);
    }
  });
});

describe("detection markers", () => {
  it("keeps the topmost marker of each directory tree", () => {
    expect(topmost(["a/b/go.mod", "a/go.mod", "c/go.mod", "a/x.mod"])).toEqual(["a/go.mod", "c/go.mod"]);
    expect(topmost(["go.mod", "a/go.mod"])).toEqual(["go.mod"]);
  });

  it("takes the deepest directory containing every file", () => {
    expect(commonDir(["src/a/a.csproj", "src/b/b.csproj"])).toBe("src");
    expect(commonDir(["a.csproj", "src/b.csproj"])).toBe(".");
  });
});

describe("the detect hook", () => {
  it("is asked in adapter order, with the projects found before", () => {
    write("web/angular.json", "{}");
    write("svc/tool.marker", "module x\n");
    write("one/two/three/four/tool.marker", "module y\n");
    let seen: DetectInput | undefined;
    generic.detect = (input) => {
      seen = { ...input, claimed: [...input.claimed] };
      return input.find("**/tool.marker").map((marker) => ({ path: path.posix.dirname(marker), marker }));
    };
    const found = detectProjects(tmp);
    expect(found.map((p) => [p.name, p.adapter, p.path])).toEqual([
      ["web", "angular", "web"],
      ["svc", "generic", "svc"],
    ]);
    expect(seen?.cwd).toBe(tmp);
    expect(seen?.claimed).toMatchObject([{ adapter: "angular", path: "web" }]);
  });
});

describe("the configLines hook", () => {
  const project = { name: "svc", adapter: "generic" as const, path: "svc", marker: "svc/go.mod" };

  it("adds an adapter's lines below its project", () => {
    generic.configLines = (p, cwd) => [`    # build: ${p.name} in ${path.basename(cwd)}`];
    expect(configTemplate([project], undefined, tmp)).toContain(
      `  - name: svc\n    adapter: generic\n    path: ./svc\n    # build: svc in ${path.basename(tmp)}\n  # Any other stack`,
    );
  });

  it("isn't needed", () => {
    expect(configTemplate([project], undefined, tmp)).toContain("    path: ./svc\n  # Any other stack");
  });
});

describe("doctor", () => {
  const config = (...lines: string[]) => {
    write(
      "flagrm.config.yaml",
      ["projects:", "  - name: svc", "    adapter: generic", "    path: .", ...lines].join("\n"),
    );
  };
  const messages = async () => (await runDoctor(tmp)).checks.map((c) => [c.message, ...(c.details ?? [])].join(" "));

  it("asks for build gaps when there is no build command too", async () => {
    config();
    generic.buildGaps = (command, ctx) => [{ message: `gap ${command} ${ctx.name}` }];
    expect(await messages()).toContain("svc: gap undefined svc");
  });

  it("asks for the gaps of a configured build command", async () => {
    config("    build: node -v");
    generic.buildGaps = (command) => [{ message: `gap ${command}`, changed: /x/ }];
    expect(await messages()).toContain("svc: gap node -v");
  });

  it("uses the adapter's hint for getting test results", async () => {
    config("    test: node -v");
    generic.resultsHint = (ctx, dirs) => `${ctx.name} ${dirs.fromProject} ${dirs.fromConfig} ${dirs.root === tmp}`;
    expect((await messages()).join("\n")).toContain(
      "fix: svc .flagrm/test-results/svc ./.flagrm/test-results/svc true",
    );
  });

  it("doesn't ask for testResults when the log names every test", async () => {
    config("    test: node -v");
    const warned = async () => (await messages()).some((m) => m.includes("no testResults"));
    generic.logNamesTests = (command) => command === "go test -json";
    expect(await warned()).toBe(true);
    generic.logNamesTests = (command) => command === "node -v";
    expect(await warned()).toBe(false);
  });
});

describe("verify", () => {
  const find = (report: VerifyReport, id: CheckId) => report.checks.find((c) => c.id === id);
  async function removed(skip: CheckId[] = ["build", "tests"], extra: Record<string, string> = {}) {
    const run = removal("generic-go", "new-checkout", (config) => {
      for (const project of config.projects) Object.assign(project, { build: "node -v", test: false });
    });
    await run.baseline({ checks: false });
    run.applyAfter();
    for (const [rel, text] of Object.entries(extra)) run.write(rel, text);
    return run.verify(skip);
  }

  it("repeats a build gap when a changed file matches it, and only then", async () => {
    generic.buildGaps = () => [
      { message: "go gap", changed: /\.go$/ },
      { message: "python gap", changed: /\.py$/ },
      { message: "doctor only" },
    ];
    const build = find(await removed(["tests"]), "build");
    expect(build?.findings.map((f) => `${f.severity} ${f.message}`)).toEqual(["warn go gap"]);
  });

  it("reports dead code as skipped with the adapter's reason", async () => {
    generic.unusedDiagnostics = () => ({ skipped: "javac reports no unused code" });
    const check = find(await removed(), "dead-code");
    expect(check?.status).toBe("skipped");
    expect(check?.summary).toBe("compiler diagnostics skipped for svc: javac reports no unused code");
    expect(check?.findings).toEqual([
      { severity: "info", message: "compiler diagnostics skipped: javac reports no unused code", project: "svc" },
    ]);
  });

  it("looks for the adapter's configuration keys, ignoring case", async () => {
    generic.configKeys = (flag) => (flag === "new-checkout" ? ["FEATURES_NEWCHECKOUT"] : []);
    const leftovers = find(
      await removed(undefined, { "svc/config/env.yaml": "# x\nFeatures_NewCheckout: 1\n" }),
      "leftovers",
    );
    expect(leftovers?.findings.map((f) => `${f.severity} ${f.message}`)).toContain(
      "fail still references Features_NewCheckout",
    );
  });
});
