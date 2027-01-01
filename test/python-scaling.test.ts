/**
 * Python is read by its statements. Each input here is large enough that
 * quadratic work could not finish within the limit, whatever the machine.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverPythonFlags } from "../src/adapters/python/discover.js";
import { pythonFlow } from "../src/adapters/python/flow.js";
import { nameReads } from "../src/core/name-owner.js";
import { pythonLines } from "../src/core/python-lines.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";
import { computeLexicalMask } from "../src/core/scan.js";
import { declaredTests } from "../src/core/verify/removed-tests.js";

const LIMIT = 10_000;
const SIZE = 1_000_000;

const big = (part: string, size = SIZE) => part.repeat(Math.ceil(size / part.length));

/** Vitest's own timeout can't stop synchronous code, `vm`'s can. */
function within<T>(run: () => T): T {
  return vm.runInNewContext("run()", { run }, { timeout: LIMIT }) as T;
}

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-pyscaling-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function context(text: string) {
  const file = path.join(tmp, "a.py");
  const project = { name: "api", adapter: "python" as const, path: tmp, methods: ["is_on"], attributes: [] };
  const config = { root: tmp, projects: [project], exclude: [], include: [] };
  return { ...createProjectContext(project, config), files: [file], text: () => text };
}

const FLAGS = [{ flag: "f", aliases: ["Flags.F"] }];
const flow = (text: string) => within(() => pythonFlow(context(text), FLAGS)).names.length;

describe("pythonLines on large files", () => {
  it.each([
    ["continued lines", big("a = \\\n"), 1],
    ["lines inside one bracket", `x = [\n${big("    1,  # one\n")}]\n`, 1],
    ["blank lines", `${big("\n")}a = 1\n`, 1],
  ])("stays linear on %s", (_, text, statements) => {
    expect(within(() => pythonLines(text, computeLexicalMask(text, "hash"))).length).toBe(statements);
  });
});

describe("python value flow on large files", () => {
  it.each([
    ["evaluations inside one statement", `x = [\n${big('    is_on("f"),\n')}]\n`, 0],
    ["evaluations in one line", `x = [${big('is_on("f"), ')}]\n`, 0],
    ["a one-line def with many evaluations", `def a(x=[${big('is_on("f"), ')}]): pass\n`, 0],
    ["a long header", `def a(${big("x=()->y, ")}):\n    return is_on("f")\n`, 1],
    ["a long space after a colon", `x:${big(" ")}y is_on("f")\n`, 0],
  ])("stays linear on %s", (_, text, names) => {
    expect(flow(text)).toBe(names);
  });

  it.each([
    ["assignments in one function", `def a():\n${big('    x = is_on("f")\n')}`, 1],
    ["returns in one function", `def a():\n${big('    return is_on("f")\n')}`, 0],
  ])("stays linear on many %s", (_, text, names) => {
    expect(flow(text)).toBe(names);
  });
});

describe("python discovery on large files", () => {
  it.each([
    ["a long space after a colon", `class Flags:\n    X:${big(" ")}y\n`],
    ["a long flags class", `class Flags:\n${big("    pass\n")}`],
    ["a long class name", `class ${big("flag")}-:\n    pass\n`],
  ])("stays linear on %s", (_, text) => {
    expect(within(() => discoverPythonFlags(context(text)))).toEqual([]);
  });
});

describe("python names on large files", () => {
  it.each([
    ["keyword arguments in one statement", `f(\n${big("    x=1,\n")})\n`, 0],
    ["uses in one line", `f(${big("x, ")})\n`, 0],
    ["spaces before a use", `f(${big(" ")}x, ${big("x, ", 1000)})\n`, 0],
  ])("stays linear on %s", (_, text, sites) => {
    const workspace = [{ adapter: getAdapter("python"), ctx: context(text) }];
    expect(within(() => nameReads(workspace, "x", undefined, FLAGS)).length).toBe(sites);
  });
});

describe("declaredTests on Python", () => {
  it("stays linear on blank lines", () => {
    expect(within(() => declaredTests(`${big("\n")}async def test_a(): pass\n`, "test_a.py"))).toEqual(["test_a"]);
  });
});
