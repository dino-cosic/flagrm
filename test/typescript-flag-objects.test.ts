/** Flag objects that reach their reader through the app's own hooks, imports and expressions. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { buildInventory, discoverCandidates } from "../src/core/inventory.js";
import { createProjectContext, resolveProjects } from "../src/core/registry.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-objects-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function workspace(files: Record<string, string>) {
  const all = { "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n", ...files };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  }
  const config = loadConfig({}, tmp);
  expect(createProjectContext(config.projects[0], config).files.length).toBeGreaterThan(1);
  return resolveProjects(config);
}

/** What `list` shows, and what `leftovers` sees on top of it. */
async function read(files: Record<string, string>) {
  const projects = workspace(files);
  const listed = (await buildInventory(projects)).flags.map((f) => f.flag);
  const seen = [...new Set((await discoverCandidates(projects)).filter((c) => c.camelCased).map((c) => c.flag))].sort();
  return { listed, unsure: seen.filter((flag) => !listed.includes(flag)) };
}
const found = (...listed: string[]) => ({ listed, unsure: [] });
const unsure = (...flags: string[]) => ({ listed: [], unsure: flags });
const NOTHING = found();

const HOOK = "export const useAppFlags = () => useFlags();\n";
const use = (from: string, name = "useAppFlags", local = name) =>
  `import { ${name === local ? name : `${name} as ${local}`} } from "${from}";\nexport const A = () => ${local}().newCheckout;\n`;

describe("a hook that returns the flag object", () => {
  it.each([
    ["one return", "export function useAppFlags() { return useFlags(); }\n"],
    ["a variable it returns", "export function useAppFlags() { const flags = useFlags(); return flags; }\n"],
    ["a function expression", "export const useAppFlags = function () { return useFlags() ?? {}; };\n"],
    ["an export list", "const useAppFlags = () => useFlags();\nexport { useAppFlags };\n"],
  ])("is followed when written with %s", async (_name, hook) => {
    expect(await read({ "src/flags.ts": hook, "src/A.tsx": use("./flags") })).toEqual(found("newCheckout"));
  });

  it.each([
    ["a renamed import", { "src/A.tsx": use("./flags", "useAppFlags", "useF") }],
    ["a .js specifier", { "src/A.tsx": use("./flags.js") }],
    ["a re-export", { "src/index.ts": 'export { useAppFlags } from "./flags";\n', "src/A.tsx": use(".") }],
    [
      "a renamed re-export",
      { "src/b.ts": 'export { useAppFlags as useB } from "./flags";\n', "src/A.tsx": use("./b", "useB") },
    ],
    ["a barrel", { "src/index.ts": 'export * from "./flags";\n', "src/A.tsx": use(".") }],
    [
      "a namespace import",
      { "src/A.tsx": 'import * as hooks from "./flags";\nexport const A = () => hooks.useAppFlags().newCheckout;\n' },
    ],
    [
      "a require",
      {
        "src/A.js": 'const { useAppFlags } = require("./flags");\nmodule.exports = () => useAppFlags().newCheckout;\n',
      },
    ],
  ])("is followed through %s", async (_name, files) => {
    expect(await read({ "src/flags.ts": HOOK, ...files })).toEqual(found("newCheckout"));
  });

  it("is followed through a default export under any name", async () => {
    const files = {
      "src/flags.ts": "export default function useAppFlags() { return useFlags(); }\n",
      "src/A.tsx": 'import useF from "./flags";\nexport const A = () => useF().newCheckout;\n',
    };
    expect(await read(files)).toEqual(found("newCheckout"));
  });

  it("is followed through wrappers of wrappers, up to a bound", async () => {
    const chain = (length: number) =>
      `const h0 = () => useFlags();\n${Array.from({ length }, (_, i) => `const h${i + 1} = () => h${i}();\n`).join("")}`;
    expect(await read({ "src/a.ts": `${chain(3)}h3().newCheckout;\n`, "src/b.ts": "" })).toEqual(found("newCheckout"));
    expect(await read({ "src/a.ts": `${chain(30)}h30().newCheckout;\n`, "src/b.ts": "" })).toEqual(NOTHING);
  });

  it("isn't made up by hooks that call each other", async () => {
    const files = {
      "src/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n// useFlags\na().newCheckout;\n',
      "src/b.ts": 'import { a } from "./a";\nexport const b = () => a();\nexport * from "./a";\n',
    };
    expect(await read(files)).toEqual(NOTHING);
  });

  it.each([
    ["from another module", { "src/other.ts": "export const useAppFlags = () => useQuery();\n" }, use("./other")],
    ["declared here", {}, "const useAppFlags = () => useQuery();\nuseAppFlags().newCheckout;\n"],
    ["passed in", {}, "export const A = (useAppFlags) => useAppFlags().newCheckout;\n"],
    ["a method of an object", {}, "export const A = () => api.useAppFlags().newCheckout;\n"],
  ])("isn't mistaken for an unrelated one %s", async (_name, files, code) => {
    expect(await read({ "src/flags.ts": HOOK, "src/A.tsx": code, ...files })).toEqual(NOTHING);
  });

  it.each([
    [
      "a path alias of tsconfig.json",
      { "tsconfig.json": '{"compilerOptions":{"paths":{"app/*":["./src/*"]}}}' },
      "app/flags",
    ],
    [
      "a path alias of an app tsconfig",
      { "tsconfig.app.json": '{"compilerOptions":{"paths":{"$lib/*":["./src/*"]}}}' },
      "$lib/flags",
    ],
    ["a workspace package", { "packages/flags/package.json": '{"name":"@shop/flags"}' }, "@shop/flags"],
    ["an `@/` alias of the bundler", {}, "@/flags"],
  ])("is matched by its exported name through %s, when one file exports it", async (_name, config, from) => {
    const files = { ...config, "src/flags.ts": HOOK, "src/A.tsx": use(from) };
    expect(await read(files)).toEqual(found("newCheckout"));
    const other = { "src/other.ts": "export const useAppFlags = () => 1;\n" };
    expect(await read({ ...files, ...other })).toEqual(unsure("newCheckout"));
  });

  it("is found under a base URL, whoever else exports its name", async () => {
    const files = { "tsconfig.json": '{"compilerOptions":{"baseUrl":"src"}}', "src/flags.ts": HOOK };
    const other = { "src/other.ts": "export const useAppFlags = () => 1;\n" };
    expect(await read({ ...files, ...other, "src/A.tsx": use("flags") })).toEqual(found("newCheckout"));
  });

  it.each([
    ["a package", use("some-lib")],
    ["a scoped package", use("@vendor/flags")],
  ])("isn't matched by name with %s", async (_name, code) => {
    const files = { "tsconfig.json": '{"compilerOptions":{"paths":{"*":["./types/*"]}}}', "src/flags.ts": HOOK };
    expect(await read({ ...files, "src/A.tsx": code })).toEqual(NOTHING);
  });

  it("is left out of list, but not of leftovers, when nothing binds its name", async () => {
    const code = "export const A = () => useAppFlags().newCheckout;\n";
    expect(await read({ "src/flags.ts": HOOK, "src/A.tsx": code })).toEqual(unsure("newCheckout"));
  });

  it("isn't one when it only compares the object", async () => {
    const hook = "export const useAppFlags = () => useFlags() === other;\n";
    expect(await read({ "src/flags.ts": hook, "src/A.tsx": use("./flags") })).toEqual(NOTHING);
  });

  it("isn't one when it calls with an argument", async () => {
    const files = { "src/flags.ts": 'export const useAppFlags = () => useFlags("x");\n', "src/A.tsx": use("./flags") };
    // The argument is a flag of its own; nothing is read from the object.
    expect(await read(files)).toEqual(found("x"));
  });
});

describe("an expression that hands the object on", () => {
  const one = async (code: string) => read({ "src/a.tsx": code, "src/b.ts": "" });

  it.each([
    ["a fallback to defaults", "const f = useFlags() || defaults; f.newCheckout;"],
    ["a condition with nothing else", "const f = ready ? useFlags() : undefined; f.newCheckout;"],
  ])("is read with certainty through %s", async (_name, code) => {
    expect(await one(code)).toEqual(found("newCheckout"));
  });

  it.each([
    ["the right side of ??", "const f = props.flags ?? useFlags(); f.newCheckout;"],
    ["a condition with another object", "const f = ready ? useFlags() : other; f.newCheckout;"],
    ["a spread beside another", "const f = { ...useFlags(), ...props }; f.newCheckout;"],
  ])("leaves a read through %s out of list", async (_name, code) => {
    expect(await one(code)).toEqual(unsure("newCheckout"));
  });

  it("doesn't take the other properties of a literal for flags", async () => {
    const code = "const f = { ...useFlags(), title: 'x' }; f.title;";
    expect(await one(code)).toEqual(NOTHING);
  });

  it("is unsure of a key another object brings along", async () => {
    expect(await one("const g = ok ? useFlags() : { count: 0 }; g.count;")).toEqual(unsure("count"));
  });

  it("doesn't take an object that only has a property of that name", async () => {
    const code =
      "useFlags; const o = { newCheckout: true }; o.newCheckout; props.flags.newCheckout; load().newCheckout;";
    expect(await one(code)).toEqual(NOTHING);
  });
});

describe("withLDConsumer", () => {
  const one = async (code: string) => read({ "src/a.jsx": code, "src/b.ts": "" });

  it.each([
    ["destructured flags", "withLDConsumer()(({ flags }) => flags.newCheckout);"],
    ["renamed flags", "withLDConsumer()(({ flags: f }) => f.newCheckout);"],
    ["a nested pattern", "withLDConsumer()(({ flags: { newCheckout } }) => newCheckout);"],
    ["props.flags", "withLDConsumer({ clientOnly: true })((props) => props.flags.newCheckout);"],
    ["a component of the file", "function C({ flags }) { return flags.newCheckout; }\nwithLDConsumer()(C);"],
  ])("gives the component %s", async (_name, code) => {
    expect(await one(code)).toEqual(found("newCheckout"));
  });

  it("gives nothing to other components", async () => {
    expect(await one("function C({ flags }) { return flags.newCheckout; }\nwithRouter()(C);")).toEqual(NOTHING);
  });
});

describe("a flag read by its original key", () => {
  const component = (body: string) => ({
    "src/flags.ts": HOOK,
    "src/A.tsx": `import { useAppFlags } from "./flags";\nexport const A = () => {\n  ${body}\n};\n`,
  });

  it.each([
    ["an element access", 'return useFlags()["new-checkout"];'],
    ["a template literal", "return useFlags()[`new-checkout`];"],
    ["a variable", 'const flags = useFlags();\n  return flags["new-checkout"];'],
    ["a hook", 'return useAppFlags()["new-checkout"];'],
    ["a destructuring", 'const { "new-checkout": on } = useFlags();\n  return on;'],
    ["a computed destructuring", 'const { ["new-checkout"]: on } = useFlags();\n  return on;'],
    ["an assignment", 'let on;\n  ({ "new-checkout": on } = useFlags());\n  return on;'],
  ])("is listed from %s", async (_name, body) => {
    const projects = workspace(component(body));
    expect((await buildInventory(projects)).flags.map((f) => f.flag)).toEqual(["new-checkout"]);
    expect((await discoverCandidates(projects)).filter((c) => c.camelCased)).toEqual([]);
  });

  it("is the exact name, and a property beside it resolves to it", async () => {
    const body = 'const flags = useFlags();\n  return flags["new_checkout"] && flags.newCheckout;';
    expect(await read(component(body))).toEqual({ listed: ["new_checkout"], unsure: [] });
  });

  it.each([
    ["a computed key", 'const key = "new-checkout";\n  return useFlags()[key];'],
    ["a computed destructuring", "const { [key]: on } = useFlags();\n  return on;"],
    ["a template with a placeholder", ["return useFlags()[`new-$", "{name}`];"].join("")],
    ["a text with spaces", 'return useFlags()["new checkout"];'],
    ["a promise member", 'const { "then": then } = useFlags();'],
  ])("is not guessed from %s", async (_name, body) => {
    expect(await read(component(body))).toEqual(NOTHING);
  });

  it("is followed into the local that takes it", () => {
    const [{ adapter, ctx }] = workspace(component('const { "new-checkout": on } = useFlags();\n  return on;'));
    const names = adapter.flow?.(ctx, [{ flag: "new-checkout", aliases: [] }]).names ?? [];
    expect(names.map((n) => `${n.kind} ${n.name}`)).toEqual(["local on"]);
  });

  it("records no dotted name for a member read", () => {
    const [{ adapter, ctx }] = workspace(component('const flags = useFlags();\n  return flags["new-checkout"];'));
    const names = adapter.flow?.(ctx, [{ flag: "new-checkout", aliases: [] }]).names ?? [];
    expect(names.map((n) => n.name)).not.toContain("flags.new-checkout");
  });
});
