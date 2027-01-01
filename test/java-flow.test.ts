// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Spring placeholders, not templates
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAdapter } from "../src/core/registry.js";
import { projectContext } from "./support/projects.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-java-flow-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const FLAG = "features.new-checkout";
const REFS = [{ flag: FLAG, aliases: ["FeatureKeys.NEW_CHECKOUT", "Features.NEW_CHECKOUT"] }];
const EVAL = "flags.isEnabled(FeatureKeys.NEW_CHECKOUT)";

function flow(files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const ctx = projectContext("java", tmp, { methods: ["isEnabled", "isActive"] });
  return getAdapter("java").flow?.(ctx, REFS).names ?? [];
}

const found = (...lines: string[]) =>
  flow({ "A.java": lines.join("\n") }).map((n) => `${n.kind} ${n.name}${n.ambiguous ? " ambiguous" : ""}`);
const inMethod = (...statements: string[]) => found("class A {", "  void run() {", ...statements, "  }", "}");

describe("assignment targets", () => {
  it.each(["boolean x", "var x", "final Boolean x", "final var x", '@SuppressWarnings("unused") boolean x'])(
    "takes %s in a method as a local",
    (declaration) => {
      expect(inMethod(`    ${declaration} = ${EVAL};`)).toEqual(["local x"]);
    },
  );

  it.each(["boolean x", "private final Boolean x", "static boolean x"])("takes %s in a class body as a field", (d) => {
    expect(found("class A {", "  void first() {}", `  ${d} = ${EVAL};`, "}")).toEqual(["field x"]);
  });

  it("takes this.x as a field, and a field of an anonymous class", () => {
    expect(inMethod(`    this.x = !${EVAL};`)).toEqual(["field x"]);
    expect(inMethod("    Object o = new Object() {", `      boolean y = ${EVAL};`, "    };")).toEqual(["field y"]);
  });

  it("takes a local inside a block of a method", () => {
    expect(inMethod("    if (ready) {", `      boolean x = (${EVAL});`, "    }")).toEqual(["local x"]);
  });

  it.each([
    `boolean x = ready && ${EVAL};`,
    `boolean x = ${EVAL} || ready;`,
    `String x = ${EVAL} ? "a" : "b";`,
    `this.x.y = ${EVAL};`,
    `log(${EVAL});`,
    `// boolean x = ${EVAL};`,
  ])("records nothing for %s", (statement) => {
    expect(inMethod(`    ${statement}`)).toEqual([]);
  });
});

describe("wrappers", () => {
  const service = (body: string) => `class Flags {\n  public boolean isNewCheckout() ${body}\n}\n`;
  const returns = service(`{\n    return ${EVAL};\n  }`);

  it("takes a method that only returns the value, and follows its calls", () => {
    const names = flow({
      "Flags.java": returns,
      "Cart.java": "class Cart {\n  void run(Flags f) {\n    boolean on = f.isNewCheckout();\n  }\n}\n",
    });
    expect(names.map((n) => `${n.kind} ${n.name}`)).toEqual(["method isNewCheckout", "local on"]);
    expect(names[0]).toMatchObject({ flag: FLAG, line: 2, project: "backend" });
  });

  it("isn't made ambiguous by the interface that declares it", () => {
    const names = flow({
      "Checkout.java": "interface Checkout {\n  boolean isNewCheckout();\n}\n",
      "Flags.java": returns.replace("class Flags {", "class Flags implements Checkout {\n  @Override"),
      "Cart.java": "class Cart {\n  void run(Checkout c) {\n    if (c.isNewCheckout()) {}\n  }\n}\n",
    });
    expect(names).toHaveLength(1);
    expect(names[0]).toMatchObject({ name: "isNewCheckout", kind: "method" });
    expect(names[0].ambiguous).toBeUndefined();
  });

  it("is ambiguous with two bodies of the name", () => {
    const names = flow({
      "Flags.java": returns,
      "Other.java": "class Other {\n  boolean isNewCheckout() {\n    return false;\n  }\n}\n",
    });
    expect(names).toMatchObject([{ name: "isNewCheckout", ambiguous: true }]);
  });

  it.each([
    `{\n    log();\n    return ${EVAL};\n  }`,
    `{\n    if (ready) {\n      return ${EVAL};\n    }\n    return false;\n  }`,
    `{\n    return ${EVAL} && ready;\n  }`,
    `{\n    Supplier<Boolean> s = () -> {\n      return ${EVAL};\n    };\n    return false;\n  }`,
  ])("isn't a method with the body %s", (body) => {
    expect(flow({ "Flags.java": service(body) })).toEqual([]);
  });

  it("takes a throws clause and an annotation in stride", () => {
    expect(
      found("class A {", '  @Cacheable("x") Boolean on() throws Exception {', `    return ${EVAL};`, "  }", "}"),
    ).toEqual(["method on"]);
  });
});

describe("evaluations", () => {
  it("counts a call on an enum flag member", () => {
    expect(inMethod("    boolean x = Features.NEW_CHECKOUT.isActive();")).toEqual(["local x"]);
    expect(inMethod("    boolean x = Features.DARK_MODE.isActive();")).toEqual([]);
  });

  it("doesn't follow test files", () => {
    expect(flow({ "src/test/java/ATest.java": `class ATest {\n  boolean x = ${EVAL};\n}\n` })).toEqual([]);
  });
});

describe("@Value", () => {
  it("takes the annotated field and constructor parameter", () => {
    const names = flow({
      "A.java": [
        "class A {",
        '  @Value("${features.new-checkout:false}")',
        "  private boolean newCheckout;",
        '  @Value("${features.dark-mode:false}") private boolean darkMode;',
        '  A(@Value("${features.new-checkout}") final boolean useNewCheckout) {}',
        "}",
      ].join("\n"),
    });
    expect(names.map((n) => [n.kind, n.name, n.line])).toEqual([
      ["field", "newCheckout", 2],
      ["field", "useNewCheckout", 5],
    ]);
  });
});
