import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GO_GLOBS, goAdapter } from "../src/adapters/go/index.js";
import { ADAPTER_IDS, loadConfig } from "../src/core/config.js";
import { detectProjects } from "../src/core/detect.js";
import { runDoctor } from "../src/core/doctor.js";
import { writeConfigTemplate } from "../src/core/install.js";
import { buildInventory } from "../src/core/inventory.js";
import { resolveProjects } from "../src/core/registry.js";
import { removal } from "./support/removal.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "generic-go", "before");

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-go-")));
  created.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const project = (dir: string, extra = "") => {
  const config = `projects:\n  - name: svc\n    adapter: go\n    path: .\n${extra}`;
  fs.writeFileSync(path.join(dir, "flagrm.config.yaml"), config);
  return resolveProjects(loadConfig({}, dir));
};

describe("go adapter", () => {
  it("is registered between typescript and generic", () => {
    expect(ADAPTER_IDS.indexOf("go")).toBeGreaterThan(ADAPTER_IDS.indexOf("dotnet"));
    expect(ADAPTER_IDS.indexOf("go")).toBeLessThan(ADAPTER_IDS.indexOf("generic"));
    expect(goAdapter.id).toBe("go");
  });

  it("has Go's methods, no attributes, and builds and tests with the go command", () => {
    const [{ ctx }] = project(tree({ "go.mod": "module shop\n" }));
    expect(ctx.project.methods).toEqual([
      "IsEnabled",
      "IsFeatureEnabled",
      "BoolVariation",
      "BoolVariationCtx",
      "BooleanValue",
      "IsOn",
    ]);
    expect(ctx.project.attributes).toEqual([]);
    expect(goAdapter.defaultCommands?.(ctx)).toEqual({ build: "go build ./...", test: "go test -json ./..." });
  });

  it("scans bin folders, templates and configuration, but not vendored code", () => {
    const dir = tree({
      "go.mod": "module shop\n",
      "cmd/bin/main.go": "package main\n",
      "web/cart.html": "<p></p>",
      "web/mail.tmpl": "x",
      "web/page.gohtml": "x",
      "config/flags.toml": "",
      ".env.local": "",
      "vendor/x/x.go": "package x\n",
      "node_modules/x/x.go": "package x\n",
    });
    expect(goAdapter.defaultGlobs).toBe(GO_GLOBS);
    const [{ ctx }] = project(dir);
    const files = ctx.files.map((f) => path.relative(dir, f).split(path.sep).join("/")).sort();
    expect(files).toEqual([
      ".env.local",
      "cmd/bin/main.go",
      "config/flags.toml",
      "flagrm.config.yaml",
      "web/cart.html",
      "web/mail.tmpl",
      "web/page.gohtml",
    ]);
  });

  it("detects every module, but none under vendor or testdata", () => {
    const dir = tree({
      "go.mod": "module shop\n",
      "tools/go.mod": "module tools\n",
      "vendor/x/go.mod": "module x\n",
      "testdata/m/go.mod": "module m\n",
      "svc/testdata/go.mod": "module n\n",
    });
    expect(detectProjects(dir).map((p) => `${p.adapter} ${p.path}`)).toEqual(["go .", "go tools"]);
  });

  it("writes the commented-out defaults into the config `init` creates", () => {
    const dir = tree({ "svc/go.mod": "module shop\n" });
    writeConfigTemplate(dir);
    const text = fs.readFileSync(path.join(dir, "flagrm.config.yaml"), "utf8");
    expect(text).toContain(
      "    adapter: go\n    path: ./svc\n    # build: go build ./...\n    # test: go test -json ./...\n",
    );
    expect(text).toContain("# methods: [IsEnabled, ");
  });

  it("knows which test commands name every test", () => {
    const named = (command: string) => goAdapter.logNamesTests?.(command);
    expect(named("go test -json ./...")).toBe(true);
    expect(named("go test ./... -race -json")).toBe(true);
    expect(named("go test --json ./...")).toBe(true);
    expect(named("go test ./...")).toBe(false);
    expect(named("make test")).toBe(false);
  });

  it("is asked by `doctor` for testResults only when `go test` has no -json", async () => {
    // A stand-in `go` on PATH: doctor only looks the program up.
    const bin = tree({ go: "", "go.cmd": "" });
    fs.chmodSync(path.join(bin, "go"), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    const warnings = async (extra: string) => {
      const dir = tree({ "go.mod": "module shop\n" });
      project(dir, extra);
      const report = await runDoctor(dir, { env: {} });
      expect(report.checks.filter((c) => c.status === "fail" && c.message.includes("PATH"))).toEqual([]);
      return report.checks.filter((c) => c.message.includes("testResults"));
    };
    try {
      expect(await warnings("")).toEqual([]);
      const plain = await warnings("    test: go test ./...\n");
      expect(plain).toHaveLength(1);
      expect(plain[0].details?.join()).toContain("go test -json");
    } finally {
      process.env.PATH = before;
    }
  });

  it("lists both flags of the generic-go fixture", async () => {
    const dir = tree({});
    fs.cpSync(FIXTURE, dir, { recursive: true });
    const file = path.join(dir, "flagrm.config.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("adapter: generic", "adapter: go"));
    const report = await buildInventory(resolveProjects(loadConfig({}, dir)));
    expect(report.flags.map((f) => f.flag)).toEqual(["dark-mode", "new-checkout"]);
  });
});

// A test command that prints a `go test -json` log written from Go's documentation; no Go runs here.
describe("verify on `go test -json` output", () => {
  const CART = "example.com/shop/cart";
  const ORDER = "example.com/shop/order";
  const event = (Action: string, fields: Record<string, unknown>) => JSON.stringify({ Action, ...fields });
  const test = (Package: string, Test: string, outcome: string) => [
    event("run", { Package, Test }),
    event(outcome, { Package, Test }),
  ];
  const cart = [...test(CART, "TestKnown", "fail"), event("fail", { Package: CART })];
  const order = [...test(ORDER, "TestOrder", "pass"), event("pass", { Package: ORDER })];
  const failedPackage = (FailedBuild?: string) => [
    event("start", { Package: ORDER }),
    event("output", { Package: ORDER, Output: `FAIL\t${ORDER} [build failed]\n` }),
    event("fail", { Package: ORDER, FailedBuild }),
  ];
  const broken = {
    "since Go 1.24": [
      JSON.stringify({ ImportPath: ORDER, Action: "build-output", Output: "order/order.go:3:2: undefined: X\n" }),
      JSON.stringify({ ImportPath: ORDER, Action: "build-fail" }),
      ...failedPackage(ORDER),
    ],
    "before Go 1.24": [`# ${ORDER}`, "order/order.go:3:2: undefined: X", ...failedPackage()],
  };

  async function verifyWith(now: string[], before = [...cart, ...order]) {
    const run = removal("generic-go", "new-checkout", (config) => {
      config.projects[0].adapter = "go";
      config.projects[0].build = "node -v";
      config.projects[0].test = `node -e "process.stdout.write(process.env.GO_LOG);process.exit(1)"`;
    });
    try {
      process.env.GO_LOG = `${before.join("\n")}\n`;
      await run.baseline();
      run.applyAfter();
      process.env.GO_LOG = `${now.join("\n")}\n`;
      const report = await run.verify();
      const tests = report.checks.find((c) => c.id === "tests");
      return { status: tests?.status, messages: tests?.findings.map((f) => f.message).join("\n") ?? "" };
    } finally {
      delete process.env.GO_LOG;
    }
  }

  it("only warns while nothing but the known failure fails", async () => {
    expect((await verifyWith([...cart, ...order])).status).toBe("warn");
  });

  it.each(Object.entries(broken))("fails when another package stops compiling (%s)", async (_version, lines) => {
    const { status, messages } = await verifyWith([...cart, ...lines]);
    expect(status).toBe("fail");
    expect(messages).toContain("new failure: example.com/shop/order");
    expect(messages).toContain("no longer runs: example.com/shop/order › TestOrder");
  });

  it("warns about a test that vanished, by name", async () => {
    const { status, messages } = await verifyWith([...cart, event("pass", { Package: ORDER })], [...cart, ...order]);
    expect(status).toBe("warn");
    expect(messages).toContain("no longer runs: example.com/shop/order › TestOrder");
  });
});
