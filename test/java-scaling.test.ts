// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Spring placeholders, not templates
/**
 * The Java readers on 1 MB of unusual input. Exponential or quadratic work
 * can't finish within the limit, whatever the machine.
 */

import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { discoverJavaFlags } from "../src/adapters/java/discover.js";
import { javaFlow } from "../src/adapters/java/flow.js";
import { discoverSpring } from "../src/adapters/java/spring.js";
import { declaredTests } from "../src/core/verify/removed-tests.js";
import { projectContext } from "./support/projects.js";

const LIMIT = 20_000;
const SIZE = 1_000_000;

/** `part` repeated to about `size` characters. */
const big = (part: string, size = SIZE) => part.repeat(Math.ceil(size / part.length));

/** Run `run`, giving up after the limit: Vitest's own timeout can't stop synchronous code, `vm`'s can. */
function within<T>(run: () => T): T {
  return vm.runInNewContext("run()", { run }, { timeout: LIMIT }) as T;
}

const context = (text: string) => ({
  ...projectContext("java", import.meta.dirname, { methods: ["isOn"], globs: ["no-file"] }),
  files: ["/p/A.java"],
  text: () => text,
});

const EVAL = 'isOn("a.b")';

describe("Java sources", () => {
  it.each([
    ["evaluations in one long class", `class A {\n${big(`  boolean x = ${EVAL};\n`)}}`],
    ["evaluations without any semicolon", big(`x = ${EVAL}\n`)],
    ["returned values without a method", big(`return ${EVAL};\n`)],
    ["a long blank run before returns", `${big(" ")}{ return ${EVAL} };`],
    ["many `new` calls in a class header", `${big("new a(")}{ boolean x = ${EVAL}; }`],
    ["whitespace after throws", `void a() throws${big(" ")}! { return ${EVAL}; }`],
    ["many closing parentheses before a body", `${big(")")} x { return ${EVAL}; }`],
  ])("are followed in time with %s", (_, text) => {
    expect(() => within(() => javaFlow(context(text), [{ flag: "a.b", aliases: [] }]))).not.toThrow();
  });

  it.each([
    ["unclosed enums", big("enum Flag { A(\n")],
    ["nested enums", `${big("enum Flag { A; ", SIZE / 2)}${big("}", SIZE / 30)}`],
    ["unclosed annotations in an enum", `enum Flag { ${big("@a(")} }`],
    ["unclosed annotations", big("@Value(\n")],
    ["nested annotations", `${big("@Value(", SIZE / 2)}${big(")", SIZE / 14)}`],
    ["whitespace inside an annotation", `@ConditionalOnProperty(a${big(" ")}b)`],
    ["whitespace inside a name list", `@ConditionalOnProperty(name = {a,${big(" ")},})`],
    ["many annotations after each @Value", big('@Value("${a.b}") ')],
  ])("are searched in time with %s", (_, text) => {
    expect(() => within(() => discoverJavaFlags(context(text)))).not.toThrow();
  });

  it("finds the flags between other things, however many", () => {
    const found = within(() =>
      discoverJavaFlags(context(`${big("@A ", 20_000)}enum Flag { @B(x = "{") ONE, TWO(1) }`)),
    );
    expect(found.map((c) => c.flag)).toEqual(["ONE", "TWO"]);
  });

  it.each([
    ["a long word", `class A { void ${big("a")} }`],
    ["unclosed annotations", big("@Test(\n")],
    ["deeply nested classes", `${big("class A { ", SIZE / 2)}${big("@Test void a() {} ", SIZE / 2)}`],
  ])("declare their tests in time with %s", (_, text) => {
    expect(() => within(() => declaredTests(text, "ATest.java"))).not.toThrow();
  });
});

describe("Spring configuration files", () => {
  const found = (name: string, text: string) => within(() => discoverSpring(text, name, "api", []).length);

  it.each([
    [
      "many keys in one section",
      "application.yml",
      `features:\n${Array.from({ length: 60_000 }, (_, i) => `  k${i}: true\n`).join("")}`,
    ],
    ["errors on every line", "application.yml", big("a: b: c\n")],
    ["unclosed flow collections", "application.yml", big("a: [\n")],
    [
      "deep indentation",
      "application.yml",
      `v: @x\n${Array.from({ length: 1_400 }, (_, i) => `${" ".repeat(i)}a:\n`).join("")}`,
    ],
    ["a long key without a value", "application.properties", big("a")],
    ["long blank lines", "application.properties", `a${big(" ")}\n${big(" \n")}`],
  ])("are read in time with %s", (_, name, text) => {
    expect(() => found(name, text)).not.toThrow();
  });
});
