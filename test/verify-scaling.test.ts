/**
 * Test files and sources are read with regexes and hand-written scanners. Each
 * input here is large enough that exponential or quadratic work could not
 * finish within the limit, whatever the machine.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FlowLanguage, lexicalFlow } from "../src/adapters/shared/lexical-flow.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";
import { testsCheck } from "../src/core/verify/commands.js";
import type { VerifyContext } from "../src/core/verify/context.js";
import { classifyRemovedTests, declaredTests } from "../src/core/verify/removed-tests.js";

const LIMIT = 20_000;
const SIZE = 1_000_000;

/** `part` repeated to about {@link SIZE} characters. */
const big = (part: string, size = SIZE) => part.repeat(Math.ceil(size / part.length));

/** Run `run`, giving up after the limit: Vitest's own timeout can't stop synchronous code, `vm`'s can. */
function within<T>(run: () => T): T {
  return vm.runInNewContext("run()", { run }, { timeout: LIMIT }) as T;
}

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-scaling-"));
  fs.writeFileSync(path.join(tmp, "go.mod"), "module shop\n");
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** The tests of `names` that the edit of one test file deleted. */
function deleted(rel: string, names: string[], before: string, now: string): string[] {
  const ctx = { root: tmp, names: [], testConfigChanged: false };
  return within(() => classifyRemovedTests(names, [], [], ctx, [{ rel, before, now }])).deleted;
}

describe("declaredTests on JavaScript", () => {
  it("doesn't backtrack over `.each(` calls on other things", () => {
    const text = `it.each(rows)(name, fn);\n${'$(".a").each(fn);\n'.repeat(40)}it("kept", fn);\n`;
    expect(within(() => declaredTests(text, "a.cy.ts"))).toEqual(["kept"]);
  });

  it("reads past modifiers with tables, templates and nested conditions", () => {
    const text = [
      'it.each([[")"], ["("]])("rows %s", fn);',
      ["it.each`", "  a | b", "  $" + "{1} | $" + "{f(')')}", "`('template $a', fn);"].join("\n"),
      'it.concurrent . skipIf(a(b(c(d()))) || ")")("condition", fn);',
    ].join("\n");
    expect(declaredTests(text, "a.test.ts")).toEqual(["rows %s", "template $a", "condition"]);
  });

  it("finds no test behind an unbalanced list", () => {
    expect(declaredTests('it.each(rows("a", fn);\nit.skipIf(ci("b", fn);\n', "a.test.ts")).toEqual([]);
  });

  it.each([
    ["templates that don't close", big("it.each`\n"), []],
    ["holes that don't close", big(`it.each\`$\{`), []],
    [
      "deeply nested templates",
      `it.each${["`$", "{"].join("").repeat(200_000)}${"}`".repeat(200_000)}("kept", fn);`,
      ["kept"],
    ],
    ["many templates in one hole", `it.each\`$\{${big("it.each`a`;\n")}}\`("kept", fn);`, ["kept"]],
    ["quotes that don't close in a hole", `it.each\`$\{${big("\\'")}`, []],
  ])("stays linear on %s", (_, text, expected) => {
    expect(within(() => declaredTests(text, "a.ts"))).toEqual(expected);
  });

  it("stays linear on unfinished calls", () => {
    expect(within(() => declaredTests(big("it.each(\n"), "a.ts"))).toEqual([]);
  });
});

describe("classifyRemovedTests on large files", () => {
  it("reads strings that never close once", () => {
    const test = 'describe("d", () => { it("t"); });\n';
    expect(deleted("a.test.ts", ["d › t"], test + big("\\'"), 'it("x") // "t"')).toEqual(["d › t"]);
    const go = `func TestA(t *testing.T) { x := \`\n\` + ${big('\\"')}\n}\n`;
    expect(deleted("a_test.go", ["shop.TestA/x"], go, "func TestA(t *testing.T) {}\n")).toEqual([]);
  });

  it("stays linear on unfinished Go functions", () => {
    const text = big("func TestA(\n");
    expect(deleted("a_test.go", ["shop.TestA"], text, text)).toEqual([]);
  });

  it("stays linear on long runs inside a Python class's bases", () => {
    const text = `class C(${big(" ")}x):\n    def test_x(self): pass\n`;
    expect(deleted("test_a.py", ["test_a.C.test_x"], text, "")).toEqual(["test_a.C.test_x"]);
  });

  it.each([
    ["blank lines", `${big("\n")}package shop;\nclass CartTest { void a() {} }\n`, ["shop.CartTest › a()"]],
    ["unbalanced parentheses", `package shop;\nclass CartTest {\n${big(") {}\n")}void a() {} }\n`, []],
    [
      "a long word in an annotation",
      `package shop;\nclass CartTest { @X("${big("a")}") void a() {} }\n`,
      ["shop.CartTest › a()"],
    ],
    [
      "nested generics",
      `package shop;\nclass CartTest { void a(A${big("<", SIZE / 2)}${big(">", SIZE / 2)} x) {} }\n`,
      ["shop.CartTest › a(A)"],
    ],
  ])("stays linear on Java with %s", (_, before, gone) => {
    const names = ["shop.CartTest › a()", "shop.CartTest › a(A)"];
    expect(deleted("CartTest.java", names, before, "package shop;\nclass CartTest {}\n")).toEqual(gone);
  });

  it("stays linear on commented-out Java declarations that never close", () => {
    const before = "package shop;\nclass CartTest { void a() {} }\n";
    const now = `package shop;\nclass CartTest {}\n//${big(" x a(")}\n`;
    expect(deleted("CartTest.java", ["shop.CartTest › a()"], before, now)).toEqual(["shop.CartTest › a()"]);
  });

  it("answers for a row name pattern with many placeholders", () => {
    const pattern = "{0} ".repeat(12);
    const source = (rows: string) =>
      `package shop;\nclass CartTest {\n@ParameterizedTest(name = "${pattern}end")\n@ValueSource(ints = {${rows}})\nvoid a(int x) {}\n}\n`;
    const name = (row: string) => `shop.CartTest › ${row}`;
    const rows = [name(`${"x ".repeat(200)}!`), name(`${"x ".repeat(12)}end`)];
    expect(deleted("CartTest.java", rows, source("1, 2"), source("1"))).toEqual([rows[1]]);
  });

  it("reads a file once for all the names looked up in it", () => {
    const python = Array.from({ length: 20_000 }, (_, i) => `def test_a${i}(): pass\n`).join("");
    const names = Array.from({ length: 4_000 }, (_, i) => `test_a.test_a${i}`);
    expect(deleted("test_a.py", names, python, "")).toEqual(names);
    const js = Array.from({ length: 20_000 }, (_, i) => `it("t${i}", () => {});\n`).join("");
    expect(
      deleted(
        "a.test.ts",
        Array.from({ length: 2_000 }, (_, i) => `d › t${i}`),
        js,
        js,
      ),
    ).toEqual([]);
  });
});

const anyLanguage: FlowLanguage = {
  matches: () => true,
  statementStart: () => 0,
  target: () => undefined,
  wrapper: (_file, start) => ({ name: `w${start}`, line: 1 }),
};

describe("lexicalFlow on large files", () => {
  const found = (text: string) => {
    const file = path.join(tmp, "a.fake");
    const project = { name: "svc", adapter: "generic" as const, path: tmp, methods: ["isOn"], attributes: [] };
    const config = { root: tmp, projects: [project], exclude: [], include: [] };
    const ctx = { ...createProjectContext(project, config), files: [file], text: () => text };
    const flags = [{ flag: "f", aliases: ["Flags.F"] }];
    return within(() => lexicalFlow(ctx, flags, anyLanguage)).names.length;
  };

  it.each([
    ["unfinished calls", big("isOn(\n"), 0],
    ["closing parentheses before calls", big(').isOn("f");\n'), 1],
    ["nested calls", `${big("isOn(", SIZE / 2)}${big(")", SIZE / 10)}`, 0],
    ["one long chain of calls", `x${big('.isOn("f")')}`, 1],
    ["one long chain of calls on an alias", `x${big(".isOn()")}`, 0],
  ])("stays linear on %s", (_, text, names) => {
    expect(found(text)).toBe(names);
  });

  it("follows many wrappers", () => {
    expect(found(big('isOn("f");\n'))).toBeGreaterThan(50_000);
  });

  it("stays linear on declarations without a body", () => {
    expect(found(`isOn("f");\n${big("func w0() (int\n")}`)).toBe(1);
  });
});

describe("telling whether a changed file declares tests", () => {
  const project = () => ({ name: "api", adapter: "generic" as const, path: tmp, methods: [], attributes: [] });
  const warnings = (rel: string, text: string) => {
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
    const results = { total: 1, passed: 1, failed: 0, skipped: 0, names: ["x"], failedNames: [], files: [] };
    const v: VerifyContext = {
      root: tmp,
      flag: "f",
      projects: [
        {
          adapter: getAdapter("generic"),
          ctx: createProjectContext(project(), { root: tmp, projects: [project()], exclude: [], include: [] }),
        },
      ],
      baseline: {} as VerifyContext["baseline"],
      changedFiles: [rel],
      runs: [{ project: "api", check: "test", command: "t", exitCode: 0, durationMs: 1, results }],
      configChanges: [],
      originalConfigChanges: [],
    };
    return within(() => testsCheck(v, [])).findings.filter((f) => f.message.startsWith("changed, but none")).length;
  };

  it.each([
    ["tests/test_a.py", big("class A(Test\n"), 0],
    ["tests/test_b.py", `class ${big("Test")}`, 0],
    ["tests/test_c.py", `${big("class A(\n")}):`, 0],
    ["tests/test_d.py", `${big("class A(\n")}Test):`, 1],
    ["tests/test_e.py", big("\n"), 0],
    ["tests/a_test.go", big("func (\n"), 0],
    ["tests/ATest.java", big("class ATest "), 0],
    ["tests/BTest.java", `class ${big("Test")} extends`, 1],
    ["tests/CTest.java", `${big("\n")}@Test void a() {}`, 1],
    ["tests/DTest.java", `@${big("a.")}`, 0],
    ["tests/ETest.java", big("@ void test("), 0],
  ])("stays linear on %s", (rel, text, warned) => {
    expect(warnings(rel, text)).toBe(warned);
  });
});
