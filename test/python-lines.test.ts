import { describe, expect, it } from "vitest";
import { blockEnd, decoratorsAbove, enclosingLine, lineContaining, pythonLines } from "../src/core/python-lines.js";
import { computeLexicalMask } from "../src/core/scan.js";

const lines = (text: string) => pythonLines(text, computeLexicalMask(text, "hash"));
const texts = (text: string) => lines(text).map((l) => l.text);
const indents = (text: string) => lines(text).map((l) => l.indent);

describe("pythonLines", () => {
  it("leaves out blank and comment lines, and blanks a trailing comment", () => {
    expect(texts("a = 1  # one\n\n    # alone\nb = 2\n")).toEqual(["a = 1", "b = 2"]);
  });

  it("runs a statement on inside brackets", () => {
    const text = 'f(\n    a,  # why )\n    ")",\n    [b,\n  {c: 1}],\n)\nd = 1\n';
    expect(lines(text).map((l) => [l.indent, l.text.startsWith("f(")])).toEqual([
      [0, true],
      [0, false],
    ]);
  });

  it("runs a statement on inside a triple-quoted string, and after a backslash", () => {
    expect(texts('def f():\n    """One.\n\n    (two\n    """\n    return 1\n')).toEqual([
      "def f():",
      '"""One.\n\n    (two\n    """',
      "return 1",
    ]);
    expect(texts("a = b and \\\n    c\nd = 1  # \\\ne = 2\n")).toEqual(["a = b and \\\n    c", "d = 1", "e = 2"]);
  });

  it("counts indentation as Python does, a tab to the next multiple of 8", () => {
    expect(indents("if a:\n\tif b:\n\t    c\n        d\n    \te\n")).toEqual([0, 8, 12, 8, 8]);
  });

  it("reads CRLF line ends", () => {
    const text = "def f(\r\n    a,\r\n):\r\n    b = a and \\\r\n        a\r\n    return b\r\n";
    expect(indents(text)).toEqual([0, 4, 4]);
    expect(texts(text).at(-1)).toBe("return b");
  });

  it("finds a line's block, its enclosing line and its decorators", () => {
    const text = [
      "class C:",
      "    @route(",
      '        "/x",',
      "    )",
      "    @cached",
      "    def a(self):",
      "        if x:",
      "",
      "# at the margin",
      "            return 1",
      "    def b(self): return 2",
      "c = 1",
      "",
    ].join("\n");
    const all = lines(text);
    const a = all.findIndex((l) => l.text.startsWith("def a"));
    expect(all.slice(a, blockEnd(all, a)).map((l) => l.text)).toEqual(["def a(self):", "if x:", "return 1"]);
    expect(decoratorsAbove(all, a).map((l) => l.text.split("(")[0])).toEqual(["@route", "@cached"]);
    expect(all[enclosingLine(all, a)].text).toBe("class C:");
    expect(all[enclosingLine(all, a + 2)].text).toBe("if x:");
    expect(all[lineContaining(all, text.indexOf('"/x"'))].text.startsWith("@route(")).toBe(true);
    expect(lineContaining(all, 0)).toBe(0);
  });
});
