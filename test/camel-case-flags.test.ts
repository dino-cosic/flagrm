/** Flags read as properties of a flag object, resolved to the workspace's flags. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeBaseline } from "../src/core/baseline.js";
import { loadConfig } from "../src/core/config.js";
import { buildInventory } from "../src/core/inventory.js";
import { resolveProjects } from "../src/core/registry.js";
import { verifyFlag } from "../src/core/verify/index.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-camel-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (rel: string, text: string) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const workspace = () => resolveProjects(loadConfig({}, tmp));

function repository(files: Record<string, string>) {
  write(
    "flagrm.config.yaml",
    "projects:\n  - { name: api, adapter: typescript, path: api }\n  - { name: web, adapter: typescript, path: web }\n",
  );
  write(".gitignore", ".flagrm/\n");
  // Both project directories must exist, whichever has sources.
  for (const [rel, text] of Object.entries({ "api/package.json": "{}", "web/package.json": "{}", ...files })) {
    write(rel, text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
}

const API = 'export const checkout = () => (isEnabled("new-checkout") ? 2 : 1);\n';
const BANNER = "export function Banner() {\n  const { newCheckout } = useFlags();\n  return newCheckout;\n}\n";
const CART = "export function Cart() {\n  return useFlags().newCheckout ? 2 : 1;\n}\n";

const flags = async () => (await buildInventory(workspace())).flags.map((f) => [f.flag, f.projects.join(" ")] as const);

/** The `leftovers` findings after a baseline of `flag`, then `edits`. */
async function leftovers(flag: string, edits: Record<string, string>) {
  await takeBaseline(tmp, workspace(), flag, { checks: false });
  for (const [rel, text] of Object.entries(edits)) write(rel, text);
  const { report } = await verifyFlag(tmp, workspace(), flag, { skip: ["build", "tests"], reuse: false });
  const check = report.checks.find((c) => c.id === "leftovers");
  const found = check?.findings.map((f) => `${f.severity} ${path.relative(tmp, f.file ?? "").replace(/\\/g, "/")}`);
  return { status: check?.status, found };
}

describe("a flag spelled one way in the API and another in the web app", () => {
  it("is listed once, in both projects", async () => {
    repository({ "api/checkout.ts": API, "web/Banner.jsx": BANNER });
    expect(await flags()).toEqual([["new-checkout", "api web"]]);
  });

  it.each(["web/Cart.jsx", "web/New.jsx"])("fails leftovers while %s still reads it", async (file) => {
    repository({ "api/checkout.ts": API, "web/Cart.jsx": "export const Cart = () => 1;\n" });
    // Known only through the API at the baseline; the edit drops every literal.
    const result = await leftovers("new-checkout", {
      "api/checkout.ts": "export const checkout = () => 2;\n",
      [file]: CART,
    });
    expect(result).toEqual({ status: "fail", found: [`fail ${file}`] });
  });

  it("fails leftovers for a destructured read left after the literals are gone", async () => {
    repository({ "api/checkout.ts": API, "web/Banner.jsx": BANNER });
    const result = await leftovers("new-checkout", { "api/checkout.ts": "export const checkout = () => 2;\n" });
    expect(result.status).toBe("fail");
    expect(result.found).toContain("fail web/Banner.jsx");
  });

  it("passes when the read is gone too", async () => {
    repository({ "api/checkout.ts": API, "web/Cart.jsx": CART });
    const result = await leftovers("new-checkout", {
      "api/checkout.ts": "export const checkout = () => 2;\n",
      "web/Cart.jsx": "export function Cart() {\n  return 2;\n}\n",
    });
    expect(result.status).toBe("pass");
  });

  it("isn't counted in a test file's mock", async () => {
    repository({ "api/checkout.ts": API });
    const result = await leftovers("new-checkout", {
      "api/checkout.ts": "export const checkout = () => 2;\n",
      "web/Cart.test.jsx": CART,
    });
    expect(result.status).toBe("pass");
  });
});

describe("two flags with the same camelCase spelling", () => {
  const BOTH = `${API}export const old = () => isEnabled("new_checkout");\n`;

  it("leave the read a flag of its own name", async () => {
    repository({ "api/checkout.ts": BOTH, "web/Cart.jsx": CART });
    expect(await flags()).toEqual([
      ["new_checkout", "api"],
      ["new-checkout", "api"],
      ["newCheckout", "web"],
    ]);
  });

  it.each(["new-checkout", "new_checkout"])("don't fail the removal of %s by that read", async (flag) => {
    repository({ "api/checkout.ts": BOTH, "web/Cart.jsx": CART });
    const other = flag === "new-checkout" ? "new_checkout" : "new-checkout";
    const result = await leftovers(flag, { "api/checkout.ts": `export const kept = () => isEnabled("${other}");\n` });
    expect(result.status).toBe("pass");
  });
});

describe("a property no known flag is spelled like", () => {
  it("is a flag of its own name, and its removal is checked", async () => {
    repository({ "web/Cart.jsx": CART });
    expect(await flags()).toEqual([["newCheckout", "web"]]);
    const result = await leftovers("newCheckout", { "web/Other.jsx": CART, "web/Cart.jsx": "export const x = 1;\n" });
    expect(result).toEqual({ status: "fail", found: ["fail web/Other.jsx"] });
  });
});

describe("a flag object that isn't read straight from the configured method", () => {
  const GONE = { "api/checkout.ts": "export const checkout = () => 2;\n" };
  const component = (...lines: string[]) => `export function A() {\n  ${lines.join("\n  ")}\n}\n`;

  it.each([
    [
      "through a hook of the app's own",
      "const useAppFlags = () => useFlags();\nexport const A = () => useAppFlags().newCheckout;\n",
    ],
    [
      "through two hooks, destructured",
      "function useAll() { return useFlags() as Flags; }\nconst useApp = () => useAll();\nexport const A = () => { const { newCheckout } = useApp(); return newCheckout; };\n",
    ],
    ["assigned later", component("let flags;", "flags = useFlags();", "return flags.newCheckout;")],
    [
      "assigned to a field",
      "class A { load() { this.flags = useFlags(); } on() { return this.flags.newCheckout; } }\n",
    ],
    ["assigned to a parameter", "export function A(flags) { flags = useFlags(); return flags.newCheckout; }\n"],
    ["a field's initial value", "class A { flags = useFlags(); on() { return this.flags.newCheckout; } }\n"],
    [
      "destructured by assignment",
      component("let newCheckout;", "({ newCheckout } = useFlags());", "return newCheckout;"),
    ],
    ["a parameter's default", "export function A({ newCheckout } = useFlags()) { return newCheckout; }\n"],
    ["a parameter holding it", "export function A(flags = useFlags()) { return flags.newCheckout; }\n"],
    ["chosen by a condition", component("const flags = ready ? useFlags() : {};", "return flags.newCheckout;")],
    ["spread into another object", component("const all = { ...useFlags(), extra: 1 };", "return all.newCheckout;")],
  ])("still fails leftovers when it is %s", async (_name, code) => {
    repository({ "api/checkout.ts": API, "web/A.jsx": code });
    const result = await leftovers("new-checkout", GONE);
    expect(result.status).toBe("fail");
    expect(result.found).toContain("fail web/A.jsx");
  });

  it("follows the app's hook from another file", async () => {
    repository({
      "api/checkout.ts": API,
      "web/flags.js": "export const useAppFlags = () => useFlags();\n",
      "web/A.jsx": 'import { useAppFlags } from "./flags";\nexport const A = () => useAppFlags().newCheckout;\n',
    });
    expect(await flags()).toEqual([["new-checkout", "api web"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/A.jsx"]);
  });
});

describe("the app's hooks through list and verify", () => {
  const API = 'export const checkout = () => boolVariation("new-checkout");\n';
  const GONE = { "api/checkout.ts": "export const checkout = () => 2;\n" };
  const HOOK = "export const useAppFlags = () => useFlags();\n";

  it.each([
    ["a renamed import", HOOK, 'import { useAppFlags as useF } from "./a";\nuseF().newCheckout;\n'],
    [
      "a default export under another name",
      "export default function useAppFlags() { return useFlags(); }\n",
      'import useF from "./a";\nuseF().newCheckout;\n',
    ],
  ])("fails leftovers behind %s", async (_name, hook, code) => {
    repository({ "api/checkout.ts": API, "web/a.ts": hook, "web/b.ts": code });
    expect(await flags()).toEqual([["new-checkout", "api web"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/b.ts"]);
  });

  const LOAD = "export function load() { return useFlags(); }\n";
  it.each([
    [
      "a package's function of the same name",
      LOAD,
      'import { load } from "some-lib";\nload().newCheckout;\nload().customerName;\n',
    ],
    [
      "a function of the file's own",
      LOAD,
      "function load() { return { total: 1 }; }\nload().total;\nload().newCheckout;\n",
    ],
    ["a key set after a spread", "", "const all = { ...useFlags(), theme: 1 };\nall.theme;\n"],
    [
      "a comparison with the object",
      "export const same = () => useFlags() === other;\n",
      'import { same } from "./a";\nsame().total;\n',
    ],
  ])("takes nothing from %s for a flag", async (_name, hook, code) => {
    repository({ "api/checkout.ts": API, "web/a.ts": hook, "web/b.ts": code });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
    expect((await leftovers("new-checkout", GONE)).status).toBe("pass");
  });
});

describe("defaults beside a flag object", () => {
  const API = 'export const checkout = () => boolVariation("new-checkout");\n';
  const GONE = { "api/checkout.ts": "export const checkout = () => 2;\n" };

  it.each([
    ["before the spread", "const f = { newCheckout: false, ...useFlags() };"],
    ["in the other branch", "const f = ready ? useFlags() : { newCheckout: false };"],
    ["after `??`", "const f = useFlags() ?? { newCheckout: false };"],
    ["after `||`", "const f = useFlags() || { newCheckout: false };"],
  ])("don't hide the flag when %s", async (_name, line) => {
    repository({ "api/checkout.ts": API, "web/b.ts": `${line}\nf.newCheckout;\n` });
    expect(await flags()).toEqual([["new-checkout", "api web"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/b.ts"]);
  });

  it("replace the flag when set after the spread", async () => {
    repository({
      "api/checkout.ts": API,
      "web/b.ts": "const f = { ...useFlags(), newCheckout: true };\nf.newCheckout;\n",
    });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
    expect((await leftovers("new-checkout", GONE)).status).toBe("pass");
  });

  it.each([
    ["before the spread", "const f = { newCheckout: 'x', ...useFlags() };"],
    ["in the other branch", "const f = ready ? useFlags() : { newCheckout: 0 };"],
  ])("leave a name with another value unlisted, but failing, when %s", async (_name, line) => {
    repository({ "api/checkout.ts": API, "web/b.ts": `${line}\nf.newCheckout;\n` });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/b.ts"]);
  });

  it.each([
    ["on the right of `??`", "export const h = () => props.flags ?? useFlags();\n"],
    ["on the right of `||`", "export const h = () => cached() || useFlags();\n"],
    ["a branch", "export const h = () => (ready ? useFlags() : other);\n"],
  ])("a hook with the flag object %s fails leftovers without being listed", async (_name, hook) => {
    repository({
      "api/checkout.ts": API,
      "web/a.ts": hook,
      "web/b.ts": 'import { h } from "./a";\nh().newCheckout;\n',
    });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/b.ts"]);
  });

  it("don't make a flag of what a hook's comparison returns", async () => {
    const hook = "export const same = () => useFlags() === other;\n";
    repository({
      "api/checkout.ts": API,
      "web/a.ts": hook,
      "web/b.ts": 'import { same } from "./a";\nsame().length2;\n',
    });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
  });
});

describe("a hook that can't be traced to its declaration", () => {
  const API = 'export const checkout = () => boolVariation("new-checkout");\n';
  const GONE = { "api/checkout.ts": "export const checkout = () => 2;\n" };
  const HOOK = "export const useAppFlags = () => useFlags();\n";
  const DEFAULT = "export default function useAppFlags() { return useFlags(); }\n";
  const read = (line: string, hook = "useAppFlags") => `${line}\n${hook}().newCheckout;\n`;

  it.each([
    ["an auto-import", { "web/a.ts": HOOK, "web/b.ts": read("") }],
    ["a default import through an alias", { "web/a.ts": DEFAULT, "web/b.ts": read('import useF from "@/a";', "useF") }],
    [
      "an alias of a name two files export",
      {
        "web/a.ts": HOOK,
        "web/c.ts": "export const useAppFlags = () => 1;\n",
        "web/b.ts": read('import { useAppFlags } from "@/a";'),
      },
    ],
  ])("fails leftovers behind %s, without being listed or recorded", async (_name, files) => {
    repository({ "api/checkout.ts": API, ...files });
    expect(await flags()).toEqual([["new-checkout", "api"]]);
    expect((await leftovers("new-checkout", GONE)).found).toEqual(["fail web/b.ts"]);
    const baseline = fs.readFileSync(path.join(tmp, ".flagrm/new-checkout/baseline.json"), "utf8");
    expect(baseline).not.toContain("web/b.ts");
  });

  it.each([
    ["a package's import", { "web/a.ts": HOOK, "web/b.ts": read('import { useAppFlags } from "some-lib";') }],
    ["a package's default import", { "web/a.ts": DEFAULT, "web/b.ts": read('import useF from "some-lib";', "useF") }],
    ["a local declaration", { "web/a.ts": HOOK, "web/b.ts": read("const useAppFlags = () => ({});") }],
    [
      "a resolved function that is no hook",
      {
        "web/a.ts": HOOK,
        "web/c.ts": "export const useAppFlags = () => 1;\n",
        "web/b.ts": read('import { useAppFlags } from "./c";'),
      },
    ],
    [
      "an alias of a name only other functions export",
      { "web/c.ts": "export const useAppFlags = () => 1;\n", "web/b.ts": read('import { useAppFlags } from "@/c";') },
    ],
  ])("passes behind %s", async (_name, files) => {
    repository({ "api/checkout.ts": API, ...files });
    expect((await leftovers("new-checkout", GONE)).status).toBe("pass");
  });
});
