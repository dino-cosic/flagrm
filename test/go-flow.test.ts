import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { goAdapter } from "../src/adapters/go/index.js";
import { goUnusedDiagnostics } from "../src/adapters/go/unused.js";
import { loadConfig } from "../src/core/config.js";
import { resolveProjects } from "../src/core/registry.js";

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function context(files: Record<string, string>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-goflow-")));
  created.push(dir);
  const config = "projects:\n  - name: svc\n    adapter: go\n    path: .\n";
  for (const [rel, text] of Object.entries({ "flagrm.config.yaml": config, ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return resolveProjects(loadConfig({}, dir))[0].ctx;
}

const FLAGS = [{ flag: "new-checkout", aliases: ["NewCheckout"] }];
const names = (body: string, extra: Record<string, string> = {}) => {
  const ctx = context({ "cart/cart.go": `package cart\n\n${body}\n`, ...extra });
  return (goAdapter.flow?.(ctx, FLAGS).names ?? []).map((n) => `${n.kind} ${n.name}${n.ambiguous ? " ambiguous" : ""}`);
};
const inFunc = (statement: string) => names(`func f(ctx context.Context) {\n\t${statement}\n}`);
const EVAL = "client.IsEnabled(flags.NewCheckout)";

describe("Go value flow", () => {
  it.each([
    ["a short declaration", `enabled := ${EVAL}`],
    [
      "the first name of a value and error",
      "enabled, err := client.BooleanValue(ctx, flags.NewCheckout, false, evalCtx)",
    ],
    ["a var declaration", `var enabled = ${EVAL}`],
    ["a typed var declaration", `var enabled bool = ${EVAL}`],
    ["an assignment", `enabled = ${EVAL}`],
    ["an assignment of value and error", `enabled, _ = ${EVAL}`],
    ["an if statement", `if enabled := ${EVAL}; enabled {\n\t}`],
    ["an else if statement", `if a {\n\t} else if enabled := ${EVAL}; enabled {\n\t}`],
    ["a switch statement", `switch enabled := ${EVAL}; enabled {\n\t}`],
    ["a negation", `enabled := !${EVAL}`],
    ["a call on the next line", `enabled :=\n\t\t${EVAL}`],
    ["a comment in between", `enabled := /* gate */ ${EVAL} // gate`],
    ["the body of a case clause", `switch x {\n\tcase 1:\n\t\tenabled := ${EVAL}\n\t}`],
    ["a statement after an increment", `n++\n\tenabled := ${EVAL}`],
  ])("follows %s into a local", (_name, statement) => {
    expect(inFunc(statement)).toEqual(["local enabled"]);
  });

  it.each([
    ["a struct field", `s.enabled = ${EVAL}`],
    ["a nested struct field", `s.cfg.enabled = ${EVAL}`],
    ["a composite literal", `cfg := Config{enabled: ${EVAL}}`],
    ["a later key of a composite literal", `cfg := &Config{Name: name, enabled: ${EVAL}}`],
    ["a literal over several lines", `return Config{\n\t\tName:    "x",\n\t\tenabled: ${EVAL},\n\t}`],
  ])("follows %s into a field", (_name, statement) => {
    expect(inFunc(statement)).toEqual(["field enabled"]);
  });

  it.each([
    ["a combined condition", `enabled := a && ${EVAL}`],
    ["a longer expression", `enabled := ${EVAL} && a`],
    ["another call's argument", `enabled := wrap(${EVAL}, 1)`],
    ["a compound assignment", `enabled += ${EVAL}`],
    ["a comparison", `ok := enabled == ${EVAL}`],
    ["a discarded value", `_ = ${EVAL}`],
    ["an index", `m["x"] = ${EVAL}`],
    ["a map literal's key", `m := map[string]bool{enabled: ${EVAL}}`],
    ["a case clause", `switch {\n\tcase ok: ${EVAL}\n\t}`],
    ["a plain condition", `if ${EVAL} {\n\t}`],
    ["a comment", `// enabled := ${EVAL}`],
    ["a string", `s := "enabled := ${EVAL.replace(/\(.*/, "")}"`],
  ])("records nothing for %s", (_name, statement) => {
    expect(inFunc(statement)).toEqual([]);
  });

  it.each([
    ["a function", `func NewFlow() bool {\n\treturn ${EVAL}\n}`],
    ["a method on one line", `func (s *Service) NewFlow() bool { return ${EVAL} }`],
    [
      "a value and error",
      "func NewFlow(ctx context.Context) (bool, error) {\n\treturn client.BooleanValue(ctx, NewCheckout, false, evalCtx)\n}",
    ],
    ["a generic function", `func NewFlow[T any](t T) bool {\n\treturn ${EVAL}\n}`],
    ["a function after a type of functions", `type Check func() bool\n\nfunc NewFlow() bool {\n\treturn ${EVAL}\n}`],
  ])("records %s that only returns the flag as a wrapper", (_name, body) => {
    expect(names(body)).toEqual(["method NewFlow"]);
  });

  it("reads the statement around a comma as Go does", () => {
    expect(inFunc(`a, b := 1, ${EVAL}`)).toEqual([]);
    expect(inFunc('on, err := client.BoolVariation("new-checkout", ctx, false)')).toEqual(["local on"]);
    expect(inFunc(`enabled := wrap(1, ${EVAL})`)).toEqual([]);
    expect(inFunc(`cfg := Config{Retries: 3, enabled: ${EVAL}}`)).toEqual(["field enabled"]);
  });

  it.each([
    ["on the line before the return", `{\n\t// why\n\treturn ${EVAL}\n}`],
    ["after the brace", `{ // why\n\treturn ${EVAL}\n}`],
    ["of a block before the return", `{\n\t/* why { */\n\treturn ${EVAL}\n}`],
    ["after the value", `{\n\treturn ${EVAL} // why\n}`],
    ["on the line after the return", `{\n\treturn ${EVAL}\n\t// why\n}`],
  ])("records a wrapper with a comment %s", (_name, body) => {
    expect(names(`func NewFlow() bool ${body}`)).toEqual(["method NewFlow"]);
  });

  it("follows a wrapper once more", () => {
    const body = `func (s *Service) NewFlow() bool { return ${EVAL} }\n\nfunc f(s *Service) {\n\tfast := s.NewFlow()\n}`;
    expect(names(body)).toEqual(["method NewFlow", "local fast"]);
  });

  it("doesn't take a function that does more for a wrapper", () => {
    expect(names(`func NewFlow() bool {\n\tlog()\n\treturn ${EVAL}\n}`)).toEqual([]);
    expect(names(`func NewFlow() bool {\n\treturn ${EVAL} && ready\n}`)).toEqual([]);
    expect(names(`func f() {\n\tcheck := func() bool { return ${EVAL} }\n}`)).toEqual([]);
  });

  it("marks a wrapper that two types declare as ambiguous", () => {
    const body = `func (a *A) NewFlow() bool { return ${EVAL} }\n\nfunc (b *B) NewFlow() bool { return false }`;
    expect(names(body)).toEqual(["method NewFlow ambiguous"]);
  });

  it("isn't made ambiguous by an interface that declares the wrapper", () => {
    const body = `type C interface {\n\tNewFlow() bool\n}\n\nfunc (a *A) NewFlow() bool { return ${EVAL} }`;
    expect(names(body)).toEqual(["method NewFlow"]);
  });

  it("follows no test file", () => {
    expect(names("", { "cart/cart_test.go": `package cart\n\nfunc f() {\n\tenabled := ${EVAL}\n}\n` })).toEqual([]);
  });
});

describe("Go unused code", () => {
  const ctx = context({ "cart/a.go": "package cart\n", "cart/a_test.go": "package cart\n" });
  const file = path.join(ctx.root, "cart", "a.go");
  const input = (buildLog?: string, baselineBuildLog: string | undefined = "") => ({
    changedFiles: [file],
    baselineText: () => undefined,
    buildLog,
    baselineBuildLog,
  });
  const diagnose = (line: string) =>
    goUnusedDiagnostics(ctx, input(`$ go build ./...\n# shop/cart\n${line}\n`))?.diagnostics.map(
      (d) => `${path.relative(ctx.root, d.file).split(path.sep).join("/")}:${d.line} ${d.code} ${d.message}`,
    );

  it.each([
    ["x declared but not used", "unused-variable"],
    ["x declared and not used", "unused-variable"],
    ["declared and not used: x", "unused-variable"],
    ['imported and not used: "fmt"', "unused-import"],
    ['"fmt" imported and not used', "unused-import"],
    ['imported and not used: "fmt" as f', "unused-import"],
    ['"fmt" imported as f and not used', "unused-import"],
    ['"fmt" imported and not used as f', "unused-import"],
    ['"fmt" imported but not used', "unused-import"],
  ])("reads `%s`", (message, code) => {
    expect(diagnose(`cart/a.go:9:2: ${message}`)).toEqual([`cart/a.go:9 ${code} ${message}`]);
  });

  it("reads paths written from the module's directory, and vet's prefix", () => {
    expect(diagnose("./cart/a.go:9:2: declared and not used: x")).toHaveLength(1);
    expect(diagnose(`${file}:9:2: declared and not used: x`)).toHaveLength(1);
    expect(diagnose("vet: cart/a.go:9:2: declared and not used: x")).toHaveLength(1);
  });

  it("ignores other errors and files the removal didn't change", () => {
    expect(diagnose("cart/a.go:9:2: undefined: x")).toEqual([]);
    expect(diagnose('cart/b.go:9:2: "fmt" imported and not used')).toEqual([]);
  });

  it("reads the build events of `go build -json`", () => {
    const event = JSON.stringify({
      ImportPath: "shop/cart",
      Action: "build-output",
      Output: "cart/a.go:9:2: declared and not used: x\n",
    });
    expect(diagnose(event)).toHaveLength(1);
  });

  it("subtracts what the baseline's build had", () => {
    const line = "cart/a.go:9:2: declared and not used: x\n";
    expect(goUnusedDiagnostics(ctx, input(line, "cart/a.go:3:2: declared and not used: x\n"))).toEqual({
      diagnostics: [],
      compared: true,
    });
    expect(goUnusedDiagnostics(ctx, { ...input(line), baselineBuildLog: undefined })?.compared).toBe(false);
  });

  it("has nothing to go on without a build log, and is what the adapter reports", () => {
    expect(goUnusedDiagnostics(ctx, input(undefined))).toBeUndefined();
    expect(goAdapter.unusedDiagnostics?.(ctx, input(""))).toEqual({ diagnostics: [], compared: true });
  });
});

describe("a var block", () => {
  const block = (lines: string) => names(`var (\n${lines}\n)`);

  it.each([
    ["its first entry", `\tfirst = ${EVAL}\n\tsecond = ${EVAL}`],
    ["a typed entry", `\tfirst bool = ${EVAL}\n\tsecond = ${EVAL}`],
    ["an entry after a comment", `\t// gates\n\tfirst = ${EVAL}\n\n\tsecond = ${EVAL}`],
  ])("follows %s", (_name, lines) => {
    expect(block(lines)).toEqual(["local first", "local second"]);
  });

  it("follows the first entry of a block in a function", () => {
    expect(inFunc(`var (\n\t\tfirst, err = ${EVAL}\n\t)`)).toEqual(["local first"]);
  });
});
