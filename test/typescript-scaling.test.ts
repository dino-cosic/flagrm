/**
 * The TypeScript analysis on large and unusual sources. Each input is large
 * enough that quadratic work could not finish within the limit, whatever the
 * machine; linear work takes about as long as parsing it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diagnoseUnusedTs } from "../src/adapters/typescript/unused.js";
import { loadConfig } from "../src/core/config.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";

const LIMIT = 20_000;
const SIZE = 1_000_000;

/** `part(0)`, `part(1)`, … up to about {@link SIZE} characters. */
function big(part: (i: number) => string, size = SIZE): string {
  const out: string[] = [];
  for (let i = 0, length = 0; length < size; i++) {
    out.push(part(i));
    length += out[i].length;
  }
  return out.join("");
}

/** Run `run`, giving up after the limit: Vitest's own timeout can't stop synchronous code, `vm`'s can. */
function within<T>(run: () => T): T {
  return vm.runInNewContext("run()", { run }, { timeout: LIMIT }) as T;
}

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ts-scaling-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function flow(files: Record<string, string>) {
  const all = { "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n", ...files };
  for (const [rel, text] of Object.entries(all)) fs.writeFileSync(path.join(tmp, rel), text);
  const config = loadConfig({}, tmp);
  const ctx = createProjectContext(config.projects[0], config);
  // Read the files first: only the analysis is timed.
  for (const file of ctx.files) ctx.text(file);
  return within(() => getAdapter("typescript").flow?.(ctx, [{ flag: "new-checkout", aliases: [] }]))?.names ?? [];
}

const COUNT = 2_000;
const HOOK = 'const on = isEnabled("new-checkout");';

describe("typescript flow on large sources", { timeout: 120_000 }, () => {
  it("reads 2,000 components with many uses", () => {
    const children = Array.from({ length: COUNT }, (_, i) => `export function C${i}({ on${i} }) { return on${i}; }\n`);
    const uses = Array.from({ length: COUNT }, (_, i) => `<C${i} on${i}={on}/>`.repeat(20)).join("\n");
    const names = flow({ "c.jsx": children.join(""), "p.jsx": `export function P() { ${HOOK} return <>${uses}</>; }` });
    expect(names).toHaveLength(COUNT + 1);
  });

  it("reads a component passed thousands of props", () => {
    const props = Array.from({ length: 20_000 }, (_, i) => `p${i}`);
    const child = `export function C(props) { return [${props.map((p) => `props.${p}`).join()}]; }`;
    const use = `<C ${props.map((p) => `${p}={on}`).join(" ")}/>`;
    expect(flow({ "c.jsx": child, "p.jsx": `export function P() { ${HOOK} return ${use}; }` })).toHaveLength(20_001);
  });

  it("reads many holders of one function", () => {
    const code = `export function f() {\n${big((i) => `const v${i} = isEnabled("new-checkout");\n`)}}`;
    expect(flow({ "a.ts": code }).length).toBeGreaterThan(10_000);
  });

  it("reads many flag objects of one module", () => {
    const code = big((i) => `const f${i} = useFlags(); f${i}.newCheckout;\n`);
    expect(flow({ "a.ts": code }).length).toBeGreaterThan(10_000);
  });

  it("reads many flag objects assigned in one block", () => {
    const code = `export function f() {\n${big((i) => `let f${i}; f${i} = useFlags(); f${i}.newCheckout;\n`)}}`;
    expect(flow({ "a.ts": code }).length).toBeGreaterThan(5_000);
  });

  it("reads a test file of imports that never close once", () => {
    expect(within(() => flow({ "a.test.ts": big(() => "import {\n") }))).toEqual([]);
  });
});

describe("unused parameters in a large file", { timeout: 120_000 }, () => {
  it("are filtered in one pass", () => {
    const text = big((i) => `export function f${i}(a, b) { return b; }\n`);
    expect(within(() => diagnoseUnusedTs([{ file: path.join(tmp, "a.js"), text }], true))).toEqual([]);
  });
});

describe("flag object discovery on large sources", { timeout: 120_000 }, () => {
  it("reads thousands of hooks that wrap each other", async () => {
    const hooks = big((i) => `export const h${i + 1} = () => h${i}();\nh${i + 1}().newCheckout;\n`, SIZE / 2);
    const calls = big((i) => `export const C${i} = () => useApp().newCheckout + h1().newCheckout;\n`, SIZE / 2);
    const files = {
      "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n",
      "a.ts": `export const h0 = () => useFlags();\n${hooks}`,
      "b.ts": 'export const useApp = () => useFlags();\nexport * from "./a";\n',
      "c.ts": `import { useApp, h1 } from "./b";\n${calls}`,
    };
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(tmp, rel), text);
    const config = loadConfig({}, tmp);
    const ctx = createProjectContext(config.projects[0], config);
    const started = performance.now();
    const found = await getAdapter("typescript").discover(ctx);
    expect(found.length).toBeGreaterThan(5_000);
    expect(performance.now() - started).toBeLessThan(LIMIT);
  });
});

describe("one hook imported by many files", { timeout: 120_000 }, () => {
  it.each(["./hooks", "@/hooks"])("is looked up once for all of them, through %s", async (from) => {
    const files: Record<string, string> = {
      "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n",
      "hooks.ts": `${big((i) => `export const k${i} = ${i};\n`, SIZE / 2)}export const useApp = () => useFlags();\n`,
    };
    for (let i = 0; i < COUNT; i++) files[`f${i}.ts`] = `import { useApp } from "${from}";\nuseApp().newCheckout;\n`;
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(tmp, rel), text);
    const config = loadConfig({}, tmp);
    const ctx = createProjectContext(config.projects[0], config);
    for (const file of ctx.files) ctx.text(file);
    const started = performance.now();
    const found = await getAdapter("typescript").discover(ctx);
    expect(found).toHaveLength(COUNT);
    expect(performance.now() - started).toBeLessThan(LIMIT);
  });
});

describe("many hooks imported through an alias", { timeout: 300_000 }, () => {
  it("finds the file of each without going through every file again", async () => {
    const files: Record<string, string> = {
      "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n",
      "tsconfig.json": '{ "compilerOptions": { "paths": { "@app/*": ["./*"] } } }\n',
    };
    for (let i = 0; i < 4_000; i++) {
      files[`h${i}.ts`] = `export const useApp${i} = () => useFlags();\n`;
      // A barrel that isn't there, so the name is what finds the file.
      files[`c${i}.ts`] = `import { useApp${i} } from "@app/hooks";\nuseApp${i}().newCheckout;\n`;
    }
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(tmp, rel), text);
    const config = loadConfig({}, tmp);
    const ctx = createProjectContext(config.projects[0], config);
    for (const file of ctx.files) ctx.text(file);
    const started = performance.now();
    const found = await getAdapter("typescript").discover(ctx);
    expect(found).toHaveLength(4_000);
    expect(performance.now() - started).toBeLessThan(LIMIT);
  });
});

describe("many flags read from flag objects", { timeout: 120_000 }, () => {
  it("are matched without going through every flag for each read", () => {
    const flags = Array.from({ length: 20_000 }, (_, i) => ({ flag: `flag-${i}`, aliases: [] }));
    const text = flags.map((_, i) => `const f${i} = useFlags(); f${i}.flag${i};\n`).join("");
    fs.writeFileSync(
      path.join(tmp, "flagrm.config.yaml"),
      "projects:\n  - { name: web, adapter: typescript, path: . }\n",
    );
    fs.writeFileSync(path.join(tmp, "a.ts"), text);
    const config = loadConfig({}, tmp);
    const ctx = createProjectContext(config.projects[0], config);
    const found = within(() => getAdapter("typescript").flow?.(ctx, flags));
    expect(found?.names.length).toBeGreaterThanOrEqual(20_000);
  });
});
