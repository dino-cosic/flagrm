import path from "node:path";
import { describe, expect, it } from "vitest";
import { type FlowLanguage, lexicalFlow } from "../src/adapters/shared/lexical-flow.js";
import type { FlagRef, ProjectContext } from "../src/core/adapter.js";
import { LEX_STRING } from "../src/core/scan.js";

// Rules of lexical-flow.ts that test/lexical-flow.test.ts leaves open, found by breaking them one at a time.
// The fake language and helpers are copies of that file's.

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

function flow(
  files: Record<string, string>,
  language: FlowLanguage = fake,
  methods = ["isOn", "isEnabled"],
  root = ROOT,
) {
  const texts = new Map(Object.entries(files).map(([rel, text]) => [path.join(root, rel), text]));
  const ctx = {
    name: "svc",
    root,
    project: { name: "svc", adapter: "generic", path: ROOT, methods, attributes: [] },
    config: { root: ROOT, projects: [], exclude: [], include: [] },
    files: [...texts.keys()],
    text: (file: string) => texts.get(file),
  } satisfies ProjectContext;
  return lexicalFlow(ctx, FLAGS, language);
}

const names = (files: Record<string, string>, language?: FlowLanguage, methods?: string[]) =>
  flow(files, language, methods).names.map((n) => `${n.kind} ${n.name} ${n.flag}${n.ambiguous ? " ambiguous" : ""}`);
const one = (code: string, methods?: string[]) => names({ "a.fake": code }, undefined, methods);

const CALL = 'isOn("new-checkout")';
const A = ["local a new-checkout"];
const W = "method useNewCheckout new-checkout";
const wrapper = `fn useNewCheckout() { return ${CALL}; }`;
const property: FlowLanguage = {
  ...fake,
  wrapper: (file, start, end) => {
    const found = fake.wrapper(file, start, end);
    return found && { ...found, kind: "property" };
  },
};

describe("lexicalFlow whole values", () => {
  it("takes parentheses after return, not and await as grouping", () => {
    for (const word of ["not", "await"]) {
      const seen: string[] = [];
      const spy: FlowLanguage = { ...fake, target: (before) => void seen.push(before.trim()) };
      names({ "a.fake": `x = ${word} (${CALL});` }, spy);
      expect(seen, word).toEqual(["x ="]);
    }
    expect(one(`fn useNewCheckout() { return (${CALL}); }`)).toEqual([W]);
  });

  it("doesn't take a call's parentheses as grouping", () => {
    for (const callee of ["wrap", "wrap()", "wraps[0]"]) {
      const seen: string[] = [];
      const spy: FlowLanguage = { ...fake, target: (before) => void seen.push(before) };
      names({ "a.fake": `x = ${callee}(${CALL});` }, spy);
      expect(seen, callee).toEqual([]);
    }
  });

  it("needs the parentheses it opened to close around the evaluation", () => {
    expect(one(`let a = (${CALL}, x);`)).toEqual([]);
  });

  it("records nothing when an operator on the next line continues the statement", () => {
    for (const operator of ["||", "==", "!=", "?"]) {
      expect(one(`let a = ${CALL}\n  ${operator} x;`), operator).toEqual([]);
    }
  });

  it("records nothing when something else follows on the same line", () => {
    expect(one(`let a = ${CALL} as string;`)).toEqual([]);
  });

  it("ends a value at the file's end, a comma, a brace or a colon", () => {
    for (const rest of ["", ", b = 1;", " {", " }", ": x"]) expect(one(`let a = ${CALL}${rest}`), rest).toEqual(A);
  });

  it("looks through comments before the evaluation and in its receiver", () => {
    expect(one(`let a = /* off */ ${CALL};`)).toEqual(A);
    expect(one(`let a = !/* off */${CALL};`)).toEqual(A);
    expect(one(`let a = client /* c */ .${CALL};`)).toEqual(A);
  });

  it("follows optional chaining, indexes and string arguments in a receiver", () => {
    expect(one(`let a = !client?.${CALL};`)).toEqual(A);
    expect(one(`let a = !clients[0].${CALL};`)).toEqual(A);
    expect(one(`let a = !get(")").${CALL};`)).toEqual(A);
  });
});

describe("lexicalFlow arguments and methods", () => {
  /** What the language is asked to read as an assignment. */
  const asked = (files: Record<string, string>) => {
    const seen: string[] = [];
    const spy: FlowLanguage = { ...fake, target: (before) => void seen.push(before) };
    names(files, spy);
    return seen;
  };

  it("never matches a call that starts in a string or a comment", () => {
    expect(asked({ "a.fake": 'x = "isOn(", "new-checkout", (y);' })).toEqual([]);
    expect(asked({ "a.fake": '// isOn(\n"new-checkout", (y);' })).toEqual([]);
  });

  it("doesn't match a longer name ending in a method or a wrapper", () => {
    expect(asked({ "a.fake": 'x = myisOn("new-checkout");' })).toEqual([]);
    // The wrapper's own declaration is all the second pass finds.
    expect(asked({ "a.fake": wrapper, "b.fake": "x = myuseNewCheckout();" })).toEqual(["fn "]);
  });

  it("doesn't look for the flag inside a nested argument", () => {
    expect(one('let a = isOn(f(user, "new-checkout", 1));')).toEqual([]);
    expect(one('let a = isOn([user, "new-checkout", 1]);')).toEqual([]);
  });

  it("splits arguments outside strings only", () => {
    expect(one('let a = isOn("(", "new-checkout");')).toEqual(A);
  });

  it("matches a method by its whole name, also with type arguments", () => {
    expect(one('let a = myisOn("new-checkout");')).toEqual([]);
    expect(one('let a = isOn<User>("new-checkout");')).toEqual(A);
  });

  it("reads an alias receiver that has a comment in it", () => {
    expect(one("let a = Flags./* rollout */NEW_CHECKOUT.isOn();")).toEqual(A);
  });

  it("records nothing without configured methods", () => {
    expect(one('let a = ("new-checkout");', [])).toEqual([]);
  });
});

describe("lexicalFlow names", () => {
  it("lists a name once per flag and file", () => {
    expect(one(`let a = ${CALL};\nlet a = ${CALL};`)).toEqual(A);
    expect(names({ "a.fake": `let a = ${CALL};`, "b.fake": `let a = ${CALL};` })).toEqual([...A, ...A]);
    expect(one(`let a = ${CALL};\nlet a = isOn("dark-mode");`)).toEqual([...A, "local a dark-mode"]);
  });

  it("skips test files by their path below the project root", () => {
    const root = path.resolve("/work/tests/repo");
    expect(flow({ "src/a.fake": `let a = ${CALL};` }, fake, ["isOn"], root).names).toHaveLength(1);
  });

  it("follows a wrapper only by its whole name", () => {
    expect(names({ "a.fake": wrapper, "b.fake": "let a = myuseNewCheckout();" })).toEqual([W]);
  });

  it("doesn't follow a property's name as a call, and marks a duplicate property ambiguous", () => {
    const calls = { "a.fake": wrapper, "b.fake": "let a = useNewCheckout();" };
    expect(names(calls, property)).toEqual(["property useNewCheckout new-checkout"]);
    const twice = { "a.fake": wrapper, "b.fake": "fn useNewCheckout() { return false; }" };
    expect(names(twice, property)).toEqual(["property useNewCheckout new-checkout ambiguous"]);
  });
});

describe("lexicalFlow declarations", () => {
  const beside = (code: string) => names({ "a.fake": wrapper, "b.fake": code });

  it.each([
    ["a method with a receiver and a return type", "func (s *S) useNewCheckout() bool { return false }"],
    ["a return type after the parameters", "func useNewCheckout() bool { return false }"],
    ["an arrow return type", "def useNewCheckout() -> bool:\n    return False"],
    ["a throws clause", "boolean useNewCheckout() throws Exception { return false; }"],
    ["an array type", "boolean[] useNewCheckout() { return null; }"],
    ["a generic type", "Optional<Boolean> useNewCheckout() { return null; }"],
    ["a pointer type", "bool* useNewCheckout() { return 0; }"],
  ])("counts %s as another declaration", (_, code) => {
    expect(beside(code)).toEqual([`${W} ambiguous`]);
  });

  it("doesn't count uses after a keyword, longer names or strings", () => {
    for (const code of [
      "if useNewCheckout() { run(); }",
      "while useNewCheckout():\n    run()",
      "x = not useNewCheckout() {",
      "for x in useNewCheckout() {",
      "fn myuseNewCheckout() { return false; }",
      'log("fn useNewCheckout() {");',
      'x = "fn useNewCheckout(", (y) {',
      "// fn useNewCheckout() {",
    ]) {
      expect(beside(code), code).toEqual([W]);
    }
  });
});
