import { describe, expect, it } from "vitest";
import { discoverInText, findFeatureManagementKeys } from "../src/core/discover.js";
import {
  type CommentSyntax,
  commentSyntax,
  computeLexicalMask,
  LEX_CODE,
  LEX_COMMENT,
  LEX_STRING,
} from "../src/core/scan.js";

/** The class of the character at the first occurrence of `marker` in `text`. */
const classAt = (text: string, marker: string, syntax: "slash" | "hash" = "slash") =>
  computeLexicalMask(text, syntax)[text.indexOf(marker)];

describe("computeLexicalMask", () => {
  it("classifies code, comments and strings", () => {
    const text = `const a = "x"; // note\n/* block */ call();`;
    expect(classAt(text, "const")).toBe(LEX_CODE);
    expect(classAt(text, "x")).toBe(LEX_STRING);
    expect(classAt(text, "note")).toBe(LEX_COMMENT);
    expect(classAt(text, "block")).toBe(LEX_COMMENT);
    expect(classAt(text, "call")).toBe(LEX_CODE);
  });

  it("confines a quote inside a regex literal to its line", () => {
    const text = `const re = /"/;\n// NewCheckout is gone\nuse();`;
    expect(classAt(text, "NewCheckout")).toBe(LEX_COMMENT);
    expect(classAt(text, "use")).toBe(LEX_CODE);
  });

  it("reads C# verbatim strings across lines, with doubled quotes", () => {
    const text = `var s = @"line one\n""quoted"" // not a comment\n";\nvar t = $@"{x}\n"; Call();`;
    expect(classAt(text, "not a comment")).toBe(LEX_STRING);
    expect(classAt(text, "{x}")).toBe(LEX_STRING);
    expect(classAt(text, "Call")).toBe(LEX_CODE);
  });

  it("reads C# raw strings and Python triple-quoted strings across lines", () => {
    expect(classAt(`var s = """\n// inside\n""";\nGo();`, "inside")).toBe(LEX_STRING);
    expect(classAt(`var s = """\n// inside\n""";\nGo();`, "Go")).toBe(LEX_CODE);
    expect(classAt(`s = '''\n# inside\n'''\ngo()`, "inside", "hash")).toBe(LEX_STRING);
    expect(classAt(`s = "a" # note`, "note", "hash")).toBe(LEX_COMMENT);
  });
});

describe("findFeatureManagementKeys", () => {
  it("returns the top-level FeatureManagement keys, skipping comments and nested filter config", () => {
    const text = [
      "{",
      '  // "Commented": true,',
      '  "FeatureManagement": {',
      '    "NewCheckout": true, /* "Hidden": false */',
      '    "Beta": { "EnabledFor": [{ "Name": "Percentage" }] }',
      "  },",
      '  "Other": { "NotAFlag": true }',
      "}",
    ].join("\n");
    expect(findFeatureManagementKeys(text).map((k) => k.key)).toEqual(["NewCheckout", "Beta"]);
    expect(text.slice(findFeatureManagementKeys(text)[0].index)).toMatch(/^"NewCheckout"/);
  });
});

describe("computeLexicalMask by language", () => {
  const at = (file: string, text: string, marker: string) =>
    computeLexicalMask(text, commentSyntax(file) as CommentSyntax)[text.indexOf(marker)];

  it("reads no escape in a Go raw string, and keeps those of its other strings", () => {
    const raw = 'sep := `\\`\nok := isEnabled("new-checkout") // `note`';
    expect(at("a.go", raw, "isEnabled")).toBe(LEX_CODE);
    expect(at("a.go", raw, "note")).toBe(LEX_COMMENT);
    expect(at("a.go", 's := "a\\" // b"', "// b")).toBe(LEX_STRING);
    expect(at("a.go", "r := '\\'' // c", "c")).toBe(LEX_COMMENT);
  });

  it("keeps the escapes of a JavaScript template literal", () => {
    expect(at("a.ts", "const s = `a\\` // b`;", "// b")).toBe(LEX_STRING);
  });

  it.each(["a.py", "A.java"])("doesn't close a triple-quoted string at an escaped quote (%s)", (file) => {
    const text = 's = """a \\""" still\n""";\ncall()';
    expect(at(file, text, "still")).toBe(LEX_STRING);
    expect(at(file, text, "call")).toBe(LEX_CODE);
    const doubled = 's = """a \\\\""";\ncall()';
    expect(at(file, doubled, "call")).toBe(LEX_CODE);
  });

  it("reads the same for Python's single quotes and raw strings", () => {
    expect(at("a.py", "s = '''a \\''' still\n'''\ncall()", "still")).toBe(LEX_STRING);
    expect(at("a.py", 's = r"""a \\""" still\n"""\ncall()', "still")).toBe(LEX_STRING);
  });

  it.each([
    ["A.cs", 'var s = """a \\""";\nGo();'],
    ["A.cs", 'var s = """"\n\\"""";\nGo();'],
    ["A.kt", 'val s = """a \\"""\nGo()'],
    ["a.toml", "s = '''C:\\'''\nGo = 1"],
  ])("keeps a backslash literal where the language has no escape (%s)", (file, text) => {
    expect(at(file, text, "Go")).toBe(LEX_CODE);
  });
});

describe("discoverInText after a Go raw string", () => {
  it("still finds the evaluation", () => {
    const text = 'sep := strings.Split(p, `\\`); on := client.IsEnabled("new-checkout")\n';
    const found = discoverInText(text, "a.go", "app", { evalMethods: ["IsEnabled"], attributes: [] });
    expect(found.map((c) => c.flag)).toEqual(["new-checkout"]);
  });
});
