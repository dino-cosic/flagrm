import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ADAPTER_DEFAULTS } from "../src/core/adapter-defaults.js";
import { buildInventory } from "../src/core/inventory.js";
import { getAdapter } from "../src/core/registry.js";
import { projectContext } from "./support/projects.js";

const created: string[] = [];

afterAll(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

function context(files: Record<string, string>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-pyflow-")));
  created.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return projectContext("python", dir, { methods: ADAPTER_DEFAULTS.python.methods, attributes: [] });
}

const FLAGS = [
  { flag: "new-checkout", aliases: ["Flags.NEW_CHECKOUT"] },
  { flag: "dark-mode", aliases: ["Flags.DARK_MODE"] },
];

function flow(files: Record<string, string>) {
  return (getAdapter("python").flow?.(context(files), FLAGS).names ?? []).map(
    (n) => `${n.kind} ${n.name} ${n.flag}${n.ambiguous ? " ambiguous" : ""}`,
  );
}
const one = (...lines: string[]) => flow({ "shop/a.py": `${lines.join("\n")}\n` });
const call = 'client.is_enabled("new-checkout")';

async function list(files: Record<string, string>) {
  const report = await buildInventory([{ adapter: getAdapter("python"), ctx: context(files) }]);
  return report.flags.map((f) => ({ flag: f.flag, definitions: f.definitions.map((d) => d.name) }));
}

describe("python discovery", () => {
  it("finds a flag passed by position or keyword, also over several lines", async () => {
    const found = await list({
      "a.py": [
        'client.variation(key="new-checkout", default=False)',
        "client.get_boolean_value(",
        '    "dark-mode",',
        "    False,",
        ")",
        'flag_is_active(request, "beta")',
        '# is_enabled("commented")',
        "",
      ].join("\n"),
    });
    expect(found.map((f) => f.flag)).toEqual(["beta", "dark-mode", "new-checkout"]);
  });

  it("lists the string members of a flags class under the class's name", async () => {
    const found = await list({
      "flags.py": [
        "from enum import StrEnum",
        "",
        "class Flags(StrEnum):",
        '    """The flags."""',
        '    NEW_CHECKOUT = "new-checkout"',
        "    DARK_MODE: str = 'dark-mode'",
        "",
        "    def label(self):",
        '        prefix = "flag"',
        "        return prefix",
        "",
        "class FeatureToggles:",
        "    __tablename__ = 'toggles'",
        '    BETA = "beta"',
        "",
        "class Cart:",
        '    NAME = "cart"',
        "",
      ].join("\n"),
      "use.py": "is_enabled(Flags.NEW_CHECKOUT)\n",
    });
    expect(found).toEqual([
      { flag: "beta", definitions: ["FeatureToggles.BETA"] },
      { flag: "dark-mode", definitions: ["Flags.DARK_MODE"] },
      { flag: "new-checkout", definitions: ["Flags.NEW_CHECKOUT"] },
    ]);
  });

  it("keeps a module constant passed to an evaluation", async () => {
    const found = await list({ "a.py": 'NEW_CHECKOUT = "new-checkout"\nis_enabled(NEW_CHECKOUT)\n' });
    expect(found).toEqual([{ flag: "new-checkout", definitions: ["NEW_CHECKOUT"] }]);
  });
});

describe("python value flow: targets", () => {
  it("takes a variable in a function for a local", () => {
    expect(one("def f():", `    express = ${call}`)).toEqual(["local express new-checkout"]);
    expect(one("async def f():", "    if x:", `        express: bool = await ${call}`)).toEqual([
      "local express new-checkout",
    ]);
  });

  it("takes a module variable for a property", () => {
    expect(one(`EXPRESS = ${call}`)).toEqual(["property EXPRESS new-checkout"]);
    expect(one("if PROD:", `    express = not ${call}`)).toEqual(["property express new-checkout"]);
  });

  it("takes a class body variable and a self attribute for a field", () => {
    expect(one("class Cart:", `    express: bool = ${call}`)).toEqual(["field express new-checkout"]);
    expect(one("class Cart:", "    def __init__(self):", `        self.express = ${call}`)).toEqual([
      "field express new-checkout",
    ]);
  });

  it("takes an assignment expression for a local", () => {
    expect(one(`if express := ${call}:`, "    pass")).toEqual(["local express new-checkout"]);
    expect(one("def f():", `    while express := ${call}:`, "        pass")).toEqual(["local express new-checkout"]);
  });

  it("starts a statement at the line that opened its bracket", () => {
    expect(
      one(
        "def f():",
        "    express = (",
        "        client.variation(",
        '            key="new-checkout",',
        "            default=False,",
        "        )",
        "    )",
      ),
    ).toEqual(["local express new-checkout"]);
  });

  it("follows keyword and positional arguments, literals, class members and their value", () => {
    expect(one("a = client.variation(user, flag_key=Flags.NEW_CHECKOUT)")).toEqual(["property a new-checkout"]);
    expect(one("a = client.is_enabled(flags.Flags.DARK_MODE.value)")).toEqual(["property a dark-mode"]);
    expect(one("a = Flags.DARK_MODE.is_on()")).toEqual(["property a dark-mode"]);
  });

  it("records nothing when the evaluation is only part of a value", () => {
    expect(one(`a = ${call} and user.beta`)).toEqual([]);
    expect(one(`a = user.beta and ${call}`)).toEqual([]);
    expect(one(`a = 1 if ${call} else 2`)).toEqual([]);
    expect(one("a = (", "    user.beta", `    and ${call}`, ")")).toEqual([]);
    expect(one(`run(express=${call})`)).toEqual([]);
    expect(one("run(user,", `    express=${call},`, ")")).toEqual([]);
    expect(one(`a == ${call}`)).toEqual([]);
  });

  it("records nothing for one element of a tuple", () => {
    expect(one(`a = ${call}, 1`)).toEqual([]);
    expect(one(`a = ${call},`)).toEqual([]);
    expect(one("def f():", `    a = ${call}, user.beta`)).toEqual([]);
    expect(one(`a = ${call}; run(1, 2)`)).toEqual(["property a new-checkout"]);
    expect(one(`if a := ${call}: run(1, 2)`)).toEqual(["local a new-checkout"]);
  });

  it("ignores comments, strings and test files", () => {
    expect(one(`# a = ${call}`, `doc = """`, `a = ${call}`, `"""`)).toEqual([]);
    expect(flow({ "tests/test_a.py": `a = ${call}\n` })).toEqual([]);
  });
});

describe("python value flow: wrappers", () => {
  it("takes a def that only returns the evaluation for a method, and follows its calls", () => {
    expect(one("def new_checkout_on() -> bool:", `    return ${call}`, "", "express = new_checkout_on()")).toEqual([
      "method new_checkout_on new-checkout",
      "property express new-checkout",
    ]);
    expect(
      one("class C:", "    async def on(self):", "        # why", `        return not await ${call}  # on`),
    ).toEqual(["method on new-checkout"]);
    expect(one(`def on(): return ${call}`)).toEqual(["method on new-checkout"]);
    expect(one("def on(", "    user: str,", ") -> bool:", "    return (", `        ${call}`, "    )")).toEqual([
      "method on new-checkout",
    ]);
  });

  it("takes a generic def for a wrapper, follows its calls and counts its declarations", () => {
    expect(one("def on[T]() -> bool:", `    return ${call}`, "", "express = on()")).toEqual([
      "method on new-checkout",
      "property express new-checkout",
    ]);
    expect(one(`def on[T: (int, str)](): return ${call}`)).toEqual(["method on new-checkout"]);
    expect(
      one("class A:", "    def on[T](self):", `        return ${call}`, "class B:", "    def on[T](self): pass"),
    ).toEqual(["method on new-checkout ambiguous"]);
    expect(one("def on():", `    return ${call}`, "class B:", "    def on[T](self): pass")).toEqual([
      "method on new-checkout ambiguous",
    ]);
  });

  it("does not count a docstring as part of the body", () => {
    expect(
      one(
        "class CheckoutFeatures:",
        "    @property",
        "    def new_checkout_enabled(self) -> bool:",
        '        """Whether it is on.',
        "",
        '        return nothing else."""',
        `        return ${call}`,
        "",
        "    other = 1",
      ),
    ).toEqual(["property new_checkout_enabled new-checkout"]);
    expect(one("def on():", "    '''Docs.'''", `    return ${call}`)).toEqual(["method on new-checkout"]);
  });

  it.each(["@property", "@cached_property", "@functools.cached_property"])("takes %s for a property", (decorator) => {
    expect(one("class C:", `    ${decorator}`, "    def on(self):", `        return ${call}`)).toEqual([
      "property on new-checkout",
    ]);
  });

  it("indents by tabs as Python does", () => {
    expect(one("class C:", "\tdef on(self):", `\t\treturn ${call}`, "\tother = 1")).toEqual(["method on new-checkout"]);
  });

  it("reads CRLF files", () => {
    expect(flow({ "a.py": `def on():\r\n    return ${call}\r\n` })).toEqual(["method on new-checkout"]);
  });

  it("records no wrapper for a body that does more", () => {
    expect(one("def on():", "    log()", `    return ${call}`)).toEqual([]);
    expect(one("def on():", `    return ${call}`, "    log()")).toEqual([]);
    expect(one("def on():", "    if x:", `        return ${call}`)).toEqual([]);
    expect(one("def on():", `    return ${call} or x`)).toEqual([]);
    expect(one("def on():", `    return ${call}, 1`)).toEqual([]);
    expect(one("def on():", `    return bool(${call})`)).toEqual([]);
    expect(one("def on():", "    x = 1", '    "not a docstring"', `    return ${call}`)).toEqual([]);
  });

  it("is ambiguous when two declarations share the name", () => {
    expect(
      one(
        "class Cart:",
        "    def is_express(self):",
        `        return ${call}`,
        "",
        "class Order:",
        "    def is_express(self) -> bool:",
        "        return self.kind == 1",
      ),
    ).toEqual(["method is_express new-checkout ambiguous"]);
  });
});
