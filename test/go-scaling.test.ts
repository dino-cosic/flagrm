/**
 * The Go adapter's own text reading. Each input is large enough that quadratic
 * work could not finish within the limit.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { discoverGeneric } from "../src/adapters/generic/discover.js";
import { goAdapter } from "../src/adapters/go/index.js";
import { goUnusedDiagnostics } from "../src/adapters/go/unused.js";
import { loadConfig } from "../src/core/config.js";
import { goLogText } from "../src/core/go-test-json.js";
import { resolveProjects } from "../src/core/registry.js";
import { parseTestLog } from "../src/core/verify/log-results.js";

const LIMIT = 10_000;
const SIZE = 1_000_000;
const big = (part: string) => part.repeat(Math.ceil(SIZE / part.length));

/** Run `run`, giving up after the limit: Vitest's own timeout can't stop synchronous code, `vm`'s can. */
function within<T>(run: () => T): T {
  return vm.runInNewContext("run()", { run }, { timeout: LIMIT }) as T;
}

const created: string[] = [];
afterAll(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function context(source: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-goscale-")));
  created.push(dir);
  fs.writeFileSync(path.join(dir, "flagrm.config.yaml"), "projects:\n  - name: svc\n    adapter: go\n    path: .\n");
  fs.writeFileSync(path.join(dir, "a.go"), `package a\n\n${source}\n`);
  return resolveProjects(loadConfig({}, dir))[0].ctx;
}

const FLAGS = [{ flag: "new-checkout", aliases: ["NewCheckout"] }];
const EVAL = 'c.IsEnabled("new-checkout")';
const flow = (source: string) => {
  const ctx = context(source);
  return within(() => goAdapter.flow?.(ctx, FLAGS).names ?? []).map((n) => n.name);
};

describe("Go value flow on large sources", () => {
  it.each([
    ["a literal with a key per line", `var v = T{\n${big(`\tA: ${EVAL},\n`)}}`],
    ["a literal with its keys on one line", `var v = T{${big(`A: ${EVAL}, `)}}`],
    ["a literal of values without keys", `var v = []bool{${big(`${EVAL}, `)}}`],
    ["evaluations as arguments", `func f() {\n\tg(${big(`${EVAL}, `)})\n}`],
  ])("reads %s once", (_kind, source) => {
    expect(() => flow(source)).not.toThrow();
  });

  it("still takes the first name of a list with a comment in it", () => {
    expect(flow(`func f() {\n\ta, /* ok */ b := ${EVAL}\n}`)).toEqual(["a"]);
    expect(flow(`func f() {\n\ta, // ok\n\t\tb := ${EVAL}\n}`)).toEqual(["a"]);
  });

  it("still records the keys of a large literal", () => {
    expect(flow(`var v = T{\n${big("\tB: 1,\n")}\tA: ${EVAL},\n}`)).toEqual(["A"]);
  });

  it("finds each wrapper's function once", () => {
    const source = Array.from({ length: 15_000 }, (_, i) => `func f${i}() bool {\n\treturn ${EVAL}\n}\n`).join("");
    expect(flow(source)).toHaveLength(15_000);
  });

  it("reads past blank lines and comments once", () => {
    expect(flow(`func f() {\n\tx :=${big("\n")}\t${EVAL}\n}`)).toEqual(["x"]);
    expect(flow(`func f() {\n\tx :=${big("\n// c")}\n\t${EVAL}\n}`)).toEqual(["x"]);
  });

  it("reads a long run of `map[` before a literal once", () => {
    const source = `var v = ${big("map[")}T{\n${`\tA: ${EVAL},\n`.repeat(2000)}}`;
    expect(() => flow(source)).not.toThrow();
  });

  it("reads a function header with many parentheses once", () => {
    expect(flow(`func f(${big(")")} {\n\treturn ${EVAL}\n}`)).toEqual(["f"]);
  });
});

describe("go test -json on large logs", () => {
  const output = (Output: string) => JSON.stringify({ Action: "output", Package: "shop", Test: "TestA", Output });

  it("joins output split into many events once", () => {
    const log = `${output("x".repeat(20))}\n`.repeat(40_000);
    expect(within(() => goLogText(log))).toHaveLength(800_001);
  });

  it("takes an output of very many lines", () => {
    const log = output("x\n".repeat(500_000));
    expect(within(() => goLogText(log))).toHaveLength(999_999);
  });

  it("reads very many tests and packages", () => {
    const event = (Action: string, i: number) => JSON.stringify({ Action, Package: `p${i}`, Test: "T" });
    const log = Array.from({ length: 10_000 }, (_, i) => `${event("run", i)}\n${event("pass", i)}`).join("\n");
    expect(within(() => parseTestLog(log))?.total).toBeGreaterThan(0);
  });

  it("reads a long run of spaces in a build error once", () => {
    const ctx = context("");
    const input = {
      changedFiles: [path.join(ctx.root, "a.go")],
      buildLog: `a.go:1:1: x${big(" ")}y`,
      baselineText: () => undefined,
    };
    expect(within(() => goUnusedDiagnostics(ctx, input))?.diagnostics).toEqual([]);
  });
});

describe("discovery in large Go sources", () => {
  it("still reads the flag after an apostrophe in a comment", () => {
    const ctx = context("func f() {\n\tc.IsEnabled(/* it's */ \"new-checkout\") || x == '1'\n}");
    expect(discoverGeneric(ctx).map((c) => c.flag)).toEqual(["new-checkout"]);
  });

  it.each([
    ["unfinished calls", big("c.IsEnabled(\n")],
    ["nested calls", `${big("c.IsEnabled(")}${")".repeat(SIZE / 12)}`],
    ["declarations on one line", big('x = "a"; ')],
    ["quotes and escapes in a call", `c.IsEnabled(${big('"\\\\')})`],
  ])("reads %s once", (_kind, source) => {
    const ctx = context(source);
    expect(() => within(() => discoverGeneric(ctx))).not.toThrow();
  });
});
