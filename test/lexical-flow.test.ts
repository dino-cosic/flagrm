import path from "node:path";
import { describe, expect, it } from "vitest";
import { type FlowLanguage, lexicalFlow } from "../src/adapters/shared/lexical-flow.js";
import type { FlagRef, ProjectContext } from "../src/core/adapter.js";
import { LEX_STRING } from "../src/core/scan.js";

/** A made-up brace language: `let x = …;`, `this.x = …;` and `fn name() { return …; }`. */
const fake: FlowLanguage = {
  matches: (file) => file.endsWith(".fake"),
  statementStart: (file, index) => {
    let i = index - 1;
    while (i >= 0 && !(";{}\n".includes(file.text[i]) && file.mask[i] !== LEX_STRING)) i--;
    return i + 1;
  },
  target: (before) => {
    const field = /\bthis\.(\w+)\s*=\s*$/.exec(before);
    if (field) return { name: field[1], kind: "field" };
    const local = /\b(?:let|const)\s+(\w+)\s*=\s*$/.exec(before);
    return local ? { name: local[1], kind: "local" } : undefined;
  },
  wrapper: (file, start, end) => {
    const head = /\bfn\s+(\w+)\s*\([^()]*\)\s*(?:async\s*)?\{\s*return\s*$/.exec(file.text.slice(0, start));
    if (!head || !/^\s*;?\s*\}/.test(file.text.slice(end))) return undefined;
    return { name: head[1], line: file.source.position(head.index).line };
  },
};

const ROOT = path.resolve("/repo");
const FLAGS: FlagRef[] = [
  { flag: "new-checkout", aliases: ["Flags.NEW_CHECKOUT"] },
  { flag: "dark-mode", aliases: ["DarkMode"] },
];

function flow(files: Record<string, string>, language: FlowLanguage = fake, methods = ["isOn", "isEnabled"]) {
  const texts = new Map(Object.entries(files).map(([rel, text]) => [path.join(ROOT, rel), text]));
  const ctx = {
    name: "svc",
    root: ROOT,
    project: { name: "svc", adapter: "generic", path: ROOT, methods, attributes: [] },
    config: { root: ROOT, projects: [], exclude: [], include: [] },
    files: [...texts.keys()],
    text: (file: string) => texts.get(file),
  } satisfies ProjectContext;
  return lexicalFlow(ctx, FLAGS, language);
}

const names = (files: Record<string, string>, language?: FlowLanguage, methods?: string[]) =>
  flow(files, language, methods).names.map((n) => `${n.kind} ${n.name} ${n.flag}${n.ambiguous ? " ambiguous" : ""}`);
const one = (code: string) => names({ "a.fake": code });

describe("lexicalFlow evaluations", () => {
  it("records what an evaluation is assigned to, with its place", () => {
    const result = flow({ "src/a.fake": '\nlet a = flags.isOn("new-checkout");\n' });
    expect(result).toEqual({
      names: [
        {
          flag: "new-checkout",
          name: "a",
          kind: "local",
          project: "svc",
          file: path.join(ROOT, "src/a.fake"),
          line: 2,
        },
      ],
      tests: [],
    });
  });

  it("sees through negation, await and parentheses", () => {
    expect(one('let a = !isOn("new-checkout");')).toEqual(["local a new-checkout"]);
    expect(one('let a = not isOn("new-checkout");')).toEqual(["local a new-checkout"]);
    expect(one('let a = await client.isOn("new-checkout");')).toEqual(["local a new-checkout"]);
    expect(one('this.a = !(await this.client().isOn("new-checkout"));')).toEqual(["field a new-checkout"]);
    expect(one('let a = ((isOn("new-checkout")));')).toEqual(["local a new-checkout"]);
  });

  it("finds the flag at any argument position, as a literal or an alias", () => {
    expect(one('let a = isOn(ctx, "new-checkout", false);')).toEqual(["local a new-checkout"]);
    expect(one("let a = isOn(ctx, Flags . NEW_CHECKOUT);")).toEqual(["local a new-checkout"]);
    expect(one("let a = isOn(flags.DarkMode, user);")).toEqual(["local a dark-mode"]);
    expect(one("let a = isOn('new-checkout' /* rollout */);")).toEqual(["local a new-checkout"]);
  });

  it("takes the first argument that is a flag", () => {
    expect(one('let a = isOn("dark-mode", "new-checkout");')).toEqual(["local a dark-mode"]);
  });

  it("ignores a name that only contains the flag", () => {
    expect(one('let a = isOn("new-checkout-v2");')).toEqual([]);
    expect(one('let a = isOn(key("new-checkout"));')).toEqual([]);
    expect(one("let a = isOn(Flags.NEW_CHECKOUT_V2);")).toEqual([]);
    expect(one('let a = thisIsOn("new-checkout");')).toEqual([]);
  });

  it("records nothing for a combined value", () => {
    for (const code of [
      'let a = isOn("new-checkout") && x;',
      'let a = x && isOn("new-checkout");',
      'let a = isOn("new-checkout") ? 1 : 2;',
      'let a = isOn("new-checkout") == false;',
      'let a = isOn("new-checkout").toString();',
      'let a = (isOn("new-checkout") || x);',
      'let a = wrap(isOn("new-checkout"));',
      'let a = isOn("new-checkout")\n  && x;',
      'let a = isOn("new-checkout")\n  .toString();',
    ]) {
      expect(one(code), code).toEqual([]);
    }
  });

  it("accepts the end of a line or of a block as the end of the statement", () => {
    expect(one('let a = isOn("new-checkout")\nrun()')).toEqual(["local a new-checkout"]);
    expect(one('{ let a = isOn("new-checkout") }')).toEqual(["local a new-checkout"]);
    expect(one('let a = isOn("new-checkout") // rollout\n')).toEqual(["local a new-checkout"]);
  });

  describe("a configured method without arguments on a flag's alias", () => {
    it("is an evaluation, whatever whitespace and comments it has", () => {
      expect(one("let a = Flags.NEW_CHECKOUT.isOn();")).toEqual(["local a new-checkout"]);
      expect(one("let a = !Flags . NEW_CHECKOUT\n  .isOn( /* none */ );")).toEqual(["local a new-checkout"]);
      expect(one("let a = DarkMode.isOn();")).toEqual(["local a dark-mode"]);
    });

    it("needs an empty argument list", () => {
      expect(one("let a = Flags.NEW_CHECKOUT.isOn(user);")).toEqual([]);
    });

    it("needs the alias itself as the receiver", () => {
      for (const receiver of [
        "other",
        "MyFlags.NEW_CHECKOUT",
        "other.Flags.NEW_CHECKOUT",
        "com.shop.Flags.NEW_CHECKOUT",
        "registry().Flags.NEW_CHECKOUT",
        "Flags.NEW_CHECKOUT.parent",
        "Flags.NEW_CHECKOUT_V2",
      ]) {
        expect(one(`let a = ${receiver}.isOn();`), receiver).toEqual([]);
      }
    });

    it("counts for the flag whose alias it is only", () => {
      const result = flow({ "a.fake": "let a = DarkMode.isOn();" });
      expect(result.names.filter((n) => n.flag === "new-checkout")).toEqual([]);
    });

    it("needs a configured method", () => {
      expect(one("let a = Flags.NEW_CHECKOUT.describe();")).toEqual([]);
    });

    it("follows the whole-value rule", () => {
      expect(one("let a = x && Flags.NEW_CHECKOUT.isOn();")).toEqual([]);
      expect(one("let a = Flags.NEW_CHECKOUT.isOn() && x;")).toEqual([]);
    });
  });

  it("never matches comments or strings", () => {
    expect(one('// let a = isOn("new-checkout");')).toEqual([]);
    expect(one('/* let a = isOn("new-checkout"); */')).toEqual([]);
    expect(one("log(\"let a = isOn('new-checkout');\");")).toEqual([]);
    expect(one('// fn w() { return isOn("new-checkout"); }')).toEqual([]);
    expect(one('fn w() { return isOn("new-checkout"); }\n// let a = w();\nlog("let b = w();");')).toEqual([
      "method w new-checkout",
    ]);
  });

  it("reads only the language's files, and doesn't follow tests", () => {
    const code = 'let a = isOn("new-checkout");';
    expect(names({ "a.other": code, "test/a.fake": code })).toEqual([]);
  });
});

describe("lexicalFlow wrappers", () => {
  const wrapper = 'fn useNewCheckout() { return isOn("new-checkout"); }';

  it("records a wrapper and follows its calls in other files", () => {
    expect(names({ "a.fake": wrapper, "b.fake": "let a = !svc.useNewCheckout();" })).toEqual([
      "method useNewCheckout new-checkout",
      "local a new-checkout",
    ]);
  });

  it("follows wrappers once more, then stops", () => {
    const code = [
      wrapper,
      "fn second() { return useNewCheckout(); }",
      "fn third() { return second(); }",
      "let a = second();",
    ].join("\n");
    expect(one(code)).toEqual(["method useNewCheckout new-checkout", "method second new-checkout"]);
  });

  it("marks a wrapper declared more than once as ambiguous, and doesn't follow it", () => {
    const files = {
      "a.fake": wrapper,
      "b.fake": "fn useNewCheckout() { return false; }\nlet a = other.useNewCheckout();",
    };
    expect(names(files)).toEqual(["method useNewCheckout new-checkout ambiguous"]);
  });

  it("doesn't count calls, declarations without a body or test doubles as declarations", () => {
    const files = {
      "a.fake": `${wrapper}\nif (useNewCheckout()) { run(); }\nif ready && useNewCheckout() { run(); }`,
      "b.fake": "interface I { boolean useNewCheckout(); }\nreturn useNewCheckout() ? { a: 1 } : {};",
      "test/c.fake": "fn useNewCheckout() { return true; }",
    };
    expect(names(files)).toEqual(["method useNewCheckout new-checkout"]);
  });

  it("doesn't record a wrapper named like a configured method", () => {
    expect(one('fn isOn(u) { return client.isEnabled("new-checkout"); }')).toEqual([]);
  });

  it("lets the language call a wrapper a property", () => {
    const property: FlowLanguage = {
      ...fake,
      wrapper: (file, start, end) => {
        const found = fake.wrapper(file, start, end);
        return found && { ...found, kind: "property" };
      },
    };
    expect(names({ "a.fake": wrapper }, property)).toEqual(["property useNewCheckout new-checkout"]);
  });

  it("strips what names an argument through the language's `argument` hook", () => {
    const named: FlowLanguage = { ...fake, argument: (argument) => argument.replace(/^\w+:\s*/, "") };
    const code = { "a.fake": 'let a = flags.isOn(key: "new-checkout");' };
    expect(names(code, named)).toEqual(["local a new-checkout"]);
    expect(names(code)).toEqual([]);
  });

  it("matches a configured method name literally", () => {
    const method = "GetValue<bool>";
    expect(names({ "a.fake": 'let a = GetValue<bool>("new-checkout");' }, fake, [method])).toEqual([
      "local a new-checkout",
    ]);
  });
});
