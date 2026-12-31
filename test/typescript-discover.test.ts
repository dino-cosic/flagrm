import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { camelKey, flagObjectReads } from "../src/adapters/typescript/flag-objects.js";
import { loadConfig } from "../src/core/config.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";

const METHODS = ["useFlags", "allFlags", "useFlag"];

const reads = (code: string) =>
  flagObjectReads(ts.createSourceFile("a.tsx", code, ts.ScriptTarget.Latest, true), METHODS);

describe("camelKey", () => {
  it.each(["new-checkout", "new_checkout", "new.checkout", "NewCheckout", "newCheckout", "NEW_CHECKOUT"])(
    "spells %s as LaunchDarkly's React SDK does",
    (flag) => {
      expect(camelKey(flag)).toBe("newCheckout");
    },
  );

  it("splits like lodash at acronyms and digits", () => {
    expect(camelKey("new-XMLParser")).toBe("newXmlParser");
    expect(camelKey("checkout-v2")).toBe("checkoutV2");
    expect(camelKey("checkoutV2")).toBe("checkoutV2");
  });
});

describe("flagObjectReads", () => {
  it("reads destructuring, renamed or not", () => {
    expect(reads("const { newCheckout, darkMode: dark, ...rest } = useFlags();")).toEqual([
      { property: "newCheckout", binding: "newCheckout", line: 1 },
      { property: "darkMode", binding: "dark", line: 1 },
    ]);
  });

  it("reads members of the variable that holds the object", () => {
    const code = [
      "function Cart() {",
      "  const flags = useFlags();",
      "  if (flags.newCheckout) {}",
      '  const on = flags?.darkMode && flags["fastPay"];',
      "  const { express } = flags;",
      "}",
      "function other(flags) { return flags.unrelated; }",
    ].join("\n");
    expect(reads(code)).toEqual([
      { property: "newCheckout", access: "flags.newCheckout", line: 3 },
      { property: "darkMode", access: "flags.darkMode", line: 4 },
      { property: "fastPay", access: "flags.fastPay", line: 4 },
      { property: "express", binding: "express", line: 5 },
    ]);
  });

  it("reads members of the call itself", () => {
    expect(reads("if (useFlags().newCheckout) {}")).toEqual([{ property: "newCheckout", line: 1 }]);
    expect(reads("const x = (await client.allFlags())?.newCheckout;")).toEqual([{ property: "newCheckout", line: 1 }]);
    expect(reads("const { newCheckout } = useFlags() ?? {};")).toEqual([
      { property: "newCheckout", binding: "newCheckout", line: 1 },
    ]);
  });

  it("gives nothing for a call with an argument", () => {
    expect(reads('const { data } = useFlags("x");\nconst y = useFlags("x").data;')).toEqual([]);
  });

  it("doesn't take a method of the result, or a promise, for a flag", () => {
    expect(reads("allFlags().then((f) => f);\nconst f = useFlags();\nf.toString();")).toEqual([]);
  });
});

describe("discovery", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ts-discover-")));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("gives literals, registries and flag object reads", async () => {
    const write = (rel: string, text: string) => fs.writeFileSync(path.join(tmp, rel), text);
    write("flagrm.config.yaml", "projects:\n  - { name: web, adapter: typescript, path: . }\n");
    write("a.jsx", "export function A() {\n  const { newCheckout } = useFlags();\n  return <b>{newCheckout}</b>;\n}\n");
    write("b.ts", 'export const FLAGS = { darkMode: "dark-mode" };\nisEnabled("fast-pay");\n');
    const config = loadConfig({}, tmp);
    const found = await getAdapter("typescript").discover(createProjectContext(config.projects[0], config));
    expect(found.map((c) => [c.flag, c.source, c.line, c.camelCased ?? false]).sort()).toEqual([
      ["dark-mode", "object-key", 1, false],
      ["fast-pay", "eval", 2, false],
      ["newCheckout", "eval", 2, true],
    ]);
  });
});
