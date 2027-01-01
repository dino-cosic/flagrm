/** Where a flag's value goes in React and Node code. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { createProjectContext, getAdapter } from "../src/core/registry.js";
import { relativePath } from "../src/core/util.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ts-flow-")));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const FLAGS = [{ flag: "new-checkout", aliases: [] }];

/** `name kind file flag`, `?` when ambiguous. */
function flow(files: Record<string, string>, flags: Array<{ flag: string; aliases: string[] }> = FLAGS) {
  const all = { "flagrm.config.yaml": "projects:\n  - { name: web, adapter: typescript, path: . }\n", ...files };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  }
  const config = loadConfig({}, tmp);
  const found = getAdapter("typescript").flow?.(createProjectContext(config.projects[0], config), flags);
  return (found?.names ?? [])
    .map((n) => `${n.name} ${n.kind} ${relativePath(tmp, n.file)} ${n.flag}${n.ambiguous ? " ?" : ""}`)
    .sort();
}

describe("functions, hooks and constants", () => {
  it.each([
    ["an arrow", 'const useNewCheckout = () => useFlag("new-checkout");'],
    ["a function", 'export function useNewCheckout() { return useFlag("new-checkout"); }'],
    ["a function expression", 'const useNewCheckout = function () { return !isEnabled("new-checkout"); };'],
    ["an async one", 'const useNewCheckout = async () => await isEnabled("new-checkout");'],
  ])("takes %s that only returns the evaluation for a method", (_name, code) => {
    expect(flow({ "a.ts": code })).toEqual(["useNewCheckout method a.ts new-checkout"]);
  });

  it("doesn't take a function with parameters or more statements", () => {
    const code = [
      'const a = (user) => isEnabled("new-checkout", user);',
      'function b() { log(); return isEnabled("new-checkout"); }',
    ].join("\n");
    expect(flow({ "a.ts": code })).toEqual([]);
  });

  it("takes a module constant for a property and a variable in a function for a local", () => {
    const code = [
      'export const newCheckoutOn = isEnabled("new-checkout");',
      'export function price() { const express = !isEnabled("new-checkout"); return express; }',
    ].join("\n");
    expect(flow({ "a.ts": code })).toEqual([
      "express local a.ts new-checkout",
      "newCheckoutOn property a.ts new-checkout",
    ]);
  });

  it("follows the calls of a hook in other files", () => {
    const files = {
      "hooks.ts": 'export const useNewCheckout = () => useFlag("new-checkout");',
      "Cart.tsx": "export function Cart() { const express = useNewCheckout(); return express; }",
    };
    expect(flow(files)).toEqual(["express local Cart.tsx new-checkout", "useNewCheckout method hooks.ts new-checkout"]);
  });

  it("marks a name declared twice as ambiguous, and doesn't follow it", () => {
    const files = {
      "a.ts": 'export const isExpress = () => isEnabled("new-checkout");',
      "b.ts": "export const isExpress = () => false;",
      "c.ts": "export function c() { const v = isExpress(); return v; }",
    };
    expect(flow(files)).toEqual(["isExpress method a.ts new-checkout ?"]);
  });

  it("follows a getter and a field of a class", () => {
    const code = 'export class S { get on() { return isEnabled("new-checkout"); } f = this.on; }';
    expect(flow({ "a.ts": code })).toEqual(["f field a.ts new-checkout", "on property a.ts new-checkout"]);
  });

  it("records nothing for a combined condition", () => {
    const code = 'export function f() { const v = isEnabled("new-checkout") && other; return v; }';
    expect(flow({ "a.ts": code })).toEqual([]);
  });

  it("doesn't follow test files", () => {
    expect(flow({ "a.test.ts": 'const useNewCheckout = () => useFlag("new-checkout");' })).toEqual([]);
  });
});

describe("flag objects and OpenFeature", () => {
  it("has a destructured flag as a local and a member read as an alias", () => {
    const code = [
      "export function A() { const { newCheckout: showNew } = useFlags(); return showNew; }",
      "export function B() { const flags = useFlags(); const x = flags.newCheckout; return x; }",
    ].join("\n");
    expect(flow({ "a.jsx": code })).toEqual([
      "flags.newCheckout alias a.jsx new-checkout",
      "showNew local a.jsx new-checkout",
      "x local a.jsx new-checkout",
    ]);
  });

  it("takes a hook over a direct read", () => {
    expect(flow({ "a.ts": "export const useNewCheckout = () => useFlags().newCheckout;" })).toEqual([
      "useNewCheckout method a.ts new-checkout",
    ]);
  });

  it("leaves a property two flags are spelled like to neither", () => {
    const flags = [...FLAGS, { flag: "new_checkout", aliases: [] }];
    const code = "export function A() { const { newCheckout } = useFlags(); return newCheckout; }";
    expect(flow({ "a.jsx": code }, flags)).toEqual([]);
  });

  it.each([
    ["destructured", 'const { value: showNew } = useFlag("new-checkout", false);'],
    ["read as .value", 'const showNew = useFlag("new-checkout", false).value;'],
    ["awaited", 'const showNew = (await client.getBooleanDetails("new-checkout", false)).value;'],
  ])("follows the value of OpenFeature %s", (_name, line) => {
    const code = `export async function A() { ${line} return showNew; }`;
    expect(flow({ "a.ts": code.replace("getBooleanDetails", "getBooleanValue") })).toEqual([
      "showNew local a.ts new-checkout",
    ]);
  });
});

describe("props", () => {
  const PARENT = [
    "export function Page() {",
    "  const { newCheckout } = useFlags();",
    "  return <Checkout express={newCheckout}/>;",
    "}",
  ].join("\n");
  const local = "newCheckout local Page.jsx new-checkout";

  it.each([
    ["destructured", "export function Checkout({ express }) { return express; }"],
    ["renamed", "export const Checkout = ({ express: fast }) => fast;"],
    ["through props", "export default function Checkout(props) { return props.express; }"],
    ["memoized", "export const Checkout = memo(({ express }) => express);"],
  ])("lists a prop %s as a parameter of the component's file", (_name, child) => {
    expect(flow({ "Page.jsx": PARENT, "Checkout.jsx": child })).toEqual([
      "express parameter Checkout.jsx new-checkout",
      local,
    ]);
  });

  it("finds the component behind a lazy import, and a direct evaluation as the value", () => {
    const files = {
      "Page.jsx": [
        'const Checkout = lazy(() => import("./Checkout"));',
        'export const Page = () => <Checkout express={!useFlag("new-checkout")}/>;',
      ].join("\n"),
      "Checkout.jsx": "export default function Checkout({ express }) { return express; }",
    };
    expect(flow(files)).toEqual(["express parameter Checkout.jsx new-checkout"]);
  });

  it.each([
    ["another value", "<Checkout express={true}/>"],
    ["a bare attribute", "<Checkout express/>"],
    ["no value", "<Checkout/>"],
  ])("marks a prop another use gives %s as ambiguous", (_name, use) => {
    const files = {
      "Page.jsx": PARENT,
      "Other.jsx": `export const Other = () => ${use};`,
      "Checkout.jsx": "export function Checkout({ express }) { return express; }",
    };
    expect(flow(files)).toContain("express parameter Checkout.jsx new-checkout ?");
  });

  it("marks the prop of a component name two files declare as ambiguous", () => {
    const child = "export function Checkout({ express }) { return express; }";
    const files = { "Page.jsx": PARENT, "a/Checkout.jsx": child, "b/Checkout.jsx": child };
    expect(flow(files)).toEqual([
      "express parameter a/Checkout.jsx new-checkout ?",
      "express parameter b/Checkout.jsx new-checkout ?",
      local,
    ]);
  });

  it("ignores uses in tests, and a prop the component doesn't read", () => {
    const files = {
      "Page.jsx": PARENT,
      "Page.test.jsx": "const x = <Checkout express={false}/>;",
      "Checkout.jsx": "export function Checkout({ other }) { return other; }",
    };
    expect(flow(files)).toEqual([local]);
  });
});
