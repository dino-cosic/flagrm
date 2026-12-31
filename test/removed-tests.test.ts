import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { words } from "../src/core/flag-words.js";
import type { RecordedName } from "../src/core/types.js";
import {
  classifyRemovedTests,
  declaredTestDiff,
  declaredTests,
  type RemovedTestsContext,
} from "../src/core/verify/removed-tests.js";

let tmp: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" }).trim();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-removed-")));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const NAMES: RecordedName[] = [
  { name: "pm-26500-vfo1-foundation", kind: "literal", source: "discovery" },
  { name: "FeatureFlagKeys.Vfo1Foundation", kind: "alias", source: "discovery" },
];
const ctx = (over: Partial<RemovedTestsContext> = {}): RemovedTestsContext => ({
  root: tmp,
  names: NAMES,
  testConfigChanged: false,
  ...over,
});

describe("words", () => {
  it("splits identifiers and titles into lowercase words, keeping digits on their word", () => {
    expect(words("Vfo1FoundationEnabled_ReturnsX")).toEqual(["vfo1", "foundation", "enabled", "returns", "x"]);
    expect(words("VFO1Foundation")).toEqual(["vfo1", "foundation"]);
    expect(words("places the order when NewCheckout is on")).toEqual([
      "places",
      "the",
      "order",
      "when",
      "new",
      "checkout",
      "is",
      "on",
    ]);
  });
});

describe("classifyRemovedTests", () => {
  it("matches a test renamed without the flag's words, in the same class", () => {
    const removed = [
      "Bit.Core.Test.PolicyTests.Vfo1FoundationEnabled_ReturnsSso(sut: 1a)",
      "Bit.Core.Test.PolicyTests.GetName_Vfo1Enabled",
      "Bit.Core.Test.CollectionTests.Plural_WithVfo1Names",
      "Bit.Core.Test.OtherTests.Plural_WithVfo1Names",
    ];
    const added = [
      "Bit.Core.Test.PolicyTests.ReturnsSso(sut: 2b)",
      "Bit.Core.Test.PolicyTests.GetName",
      "Bit.Core.Test.CollectionTests.Plural",
      "Bit.Core.Test.ElsewhereTests.Plural",
    ];
    const result = classifyRemovedTests(removed, added, added, ctx());
    expect(result.renamed).toEqual([
      { from: removed[0], to: added[0] },
      { from: removed[1], to: added[1] },
      { from: removed[2], to: added[2] },
    ]);
    expect(result.unexplained).toEqual([removed[3]]);
  });

  it("doesn't count dropping words that aren't the flag's as a rename", () => {
    const result = classifyRemovedTests(["Ns.T.Save_WhenCached_Works"], ["Ns.T.Save_Works"], [], ctx());
    expect(result).toMatchObject({ renamed: [], unexplained: ["Ns.T.Save_WhenCached_Works"] });
  });

  it("explains each new test once: of an ON/OFF pair, one is renamed", () => {
    const removed = ["Ns.T.Save_Vfo1On", "Ns.T.Save_Vfo1Off"];
    const result = classifyRemovedTests(removed, ["Ns.T.Save"], ["Ns.T.Save"], ctx());
    expect(result.renamed).toHaveLength(1);
    expect(result.unexplained).toHaveLength(1);
  });

  describe("with a git history", () => {
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), text);
    };
    let sha: string;

    beforeEach(() => {
      git("init", "-q");
      write(
        "test/Core.Test/PolicyTests.cs",
        "class PolicyTests {\n  [Fact] public void Saves() {}\n  [Fact] public void ShowsLegacyName() {}\n" +
          "  [Theory, InlineData(true), InlineData(false)] public void Quote(bool on) {}\n}\n",
      );
      write("test/Core.Test/UntouchedTests.cs", "class UntouchedTests {\n  [Fact] public void Runs() {}\n}\n");
      git("add", "-A");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
      sha = git("rev-parse", "HEAD");
      write(
        "test/Core.Test/PolicyTests.cs",
        "class PolicyTests {\n  [Fact] public void Saves() {}\n  [Theory, InlineData(true)] public void Quote(bool on) {}\n}\n",
      );
    });

    const changed = () => ["test/Core.Test/PolicyTests.cs"];

    it("counts a test gone from a changed test file, and a dropped data row, as deleted", () => {
      const removed = ["Ns.PolicyTests.ShowsLegacyName", "Ns.PolicyTests.Quote(on: False)"];
      const after = ["Ns.PolicyTests.Saves", "Ns.PolicyTests.Quote(on: True)"];
      const result = classifyRemovedTests(removed, [], after, ctx({ sha, changedFiles: changed() }));
      expect(result).toMatchObject({ deleted: removed, unexplained: [] });
    });

    it("doesn't count a data row as deleted when the changed file still has every row", () => {
      write(
        "test/Core.Test/PolicyTests.cs",
        "class PolicyTests {\n  [Fact] public void Saves() {}\n" +
          "  [Theory, InlineData(true), InlineData(false)] public void Quote(bool on) {}\n}\n",
      );
      const removed = ["Ns.PolicyTests.Quote(on: False)"];
      const after = ["Ns.PolicyTests.Saves", "Ns.PolicyTests.Quote(on: True)"];
      const result = classifyRemovedTests(removed, [], after, ctx({ sha, changedFiles: changed() }));
      expect(result).toMatchObject({ deleted: [], unexplained: removed });
    });

    it("counts a test in an untouched file as excluded when the test config changed, unexplained otherwise", () => {
      const removed = ["Ns.UntouchedTests.Runs"];
      const base = { sha, changedFiles: changed() };
      expect(classifyRemovedTests(removed, [], [], ctx(base)).unexplained).toEqual(removed);
      expect(classifyRemovedTests(removed, [], [], ctx({ ...base, testConfigChanged: true })).excludedByConfig).toEqual(
        removed,
      );
    });

    it("counts a deleted test file's tests as deleted", () => {
      fs.rmSync(path.join(tmp, "test/Core.Test/UntouchedTests.cs"));
      const files = [...changed(), "test/Core.Test/UntouchedTests.cs"];
      const result = classifyRemovedTests(["Ns.UntouchedTests.Runs"], [], [], ctx({ sha, changedFiles: files }));
      expect(result.deleted).toEqual(["Ns.UntouchedTests.Runs"]);
    });
  });
});

describe("declaredTests", () => {
  it("names JS tests by their enclosing describe titles", () => {
    const spec = [
      "describe('CheckoutComponent', () => {",
      "  it('places the order', () => { const o = { a: 1 }; });",
      "  describe.each([[1], [2]])('submit', () => {",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal template text under test
      "    test.skip(`retries ${'x'}`, () => {});",
      "  });",
      "  // it('commented out', () => {});",
      "  it(\"shows the title\", () => { expect(/x/.test('not a test')).toBe(true); });",
      "});",
      "it('top level', () => {});",
      "it.todo('later');",
    ].join("\n");
    expect(declaredTests(spec, "a.spec.ts")).toEqual([
      "CheckoutComponent › places the order",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal template text under test
      "CheckoutComponent › submit › retries ${'x'}",
      "CheckoutComponent › shows the title",
      "top level",
      "later",
    ]);
  });

  it("names C# test methods like TRX, Go and pytest functions by name", () => {
    const cs = [
      "namespace Shop.Tests;",
      "public class CheckoutTests {",
      "  [Fact]",
      "  public async Task PlacesOrder() {}",
      "  [Theory]",
      "  [InlineData(true)]",
      "  public void Quote(bool express) {}",
      "  private void Helper() {}",
      "}",
    ].join("\n");
    expect(declaredTests(cs, "CheckoutTests.cs")).toEqual([
      "Shop.Tests.CheckoutTests.PlacesOrder",
      "Shop.Tests.CheckoutTests.Quote",
    ]);
    expect(declaredTests("func TestCart(t *testing.T) {}\nfunc helper() {}", "cart_test.go")).toEqual(["TestCart"]);
    expect(declaredTests("def test_total():\n    pass\ndef helper():\n    pass", "test_cart.py")).toEqual([
      "test_total",
    ]);
    expect(declaredTests("it('x', () => {})", "README.md")).toEqual([]);
  });
});

describe("declaredTestDiff", () => {
  it("flags data rows and .each cases, which logs count one by one", () => {
    git("init", "-q");
    fs.writeFileSync(path.join(tmp, "CartTests.cs"), "[Theory]\n[InlineData(true)]\npublic void Quote(bool b) {}\n");
    fs.writeFileSync(path.join(tmp, "b.spec.ts"), "it.each([1, 2])('x %i', () => {});\n");
    fs.writeFileSync(path.join(tmp, "c.spec.ts"), "it('x', () => {});\n");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const sha = git("rev-parse", "HEAD");
    for (const f of ["CartTests.cs", "b.spec.ts", "c.spec.ts"]) fs.appendFileSync(path.join(tmp, f), "\n");
    expect(declaredTestDiff(ctx({ sha, changedFiles: ["CartTests.cs"] })).rows).toBe(true);
    expect(declaredTestDiff(ctx({ sha, changedFiles: ["b.spec.ts"] })).rows).toBe(true);
    expect(declaredTestDiff(ctx({ sha, changedFiles: ["c.spec.ts"] })).rows).toBe(false);
  });

  it("compares declarations at the baseline and now as multisets", () => {
    git("init", "-q");
    const file = path.join(tmp, "a.spec.ts");
    const block = (title: string) => `describe('Cart', () => { it('${title}', () => {}); });\n`;
    fs.writeFileSync(file, block("adds") + block("adds") + block("removes when NewCheckout is on"));
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const sha = git("rev-parse", "HEAD");
    fs.writeFileSync(file, block("adds") + block("removes"));
    expect(declaredTestDiff(ctx({ sha, changedFiles: ["a.spec.ts"] }))).toMatchObject({
      removed: ["Cart › adds", "Cart › removes when NewCheckout is on"],
      added: ["Cart › removes"],
      now: ["Cart › adds", "Cart › removes"],
      rows: false,
    });
  });

  it("counts a test file new since the baseline, so a moved spec cancels out", () => {
    git("init", "-q");
    const body = "describe('Cart', () => { it('adds', () => {}); it('removes', () => {}); });\n";
    fs.mkdirSync(path.join(tmp, "old"));
    fs.writeFileSync(path.join(tmp, "old", "a.spec.ts"), body);
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
    const sha = git("rev-parse", "HEAD");
    fs.rmSync(path.join(tmp, "old"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "new"));
    fs.writeFileSync(path.join(tmp, "new", "a.spec.ts"), body);
    const diff = declaredTestDiff(ctx({ sha, changedFiles: ["old/a.spec.ts", "new/a.spec.ts"] }));
    expect(diff.removed).toEqual([]);
    expect(diff.added).toEqual([]);
    expect(diff.now).toEqual(["Cart › adds", "Cart › removes"]);
  });
});

describe("tests matched by their declaration", () => {
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  };
  /** Commit `files`, apply `edits` (null deletes) and classify `removed` as tests that no longer run. */
  function classify(
    files: Record<string, string>,
    edits: Record<string, string | null>,
    removed: string[],
    over: Partial<RemovedTestsContext> = {},
  ) {
    git("init", "-q");
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before", "--allow-empty");
    const sha = git("rev-parse", "HEAD");
    for (const [rel, text] of Object.entries(edits)) {
      if (text === null) fs.rmSync(path.join(tmp, rel));
      else write(rel, text);
    }
    return classifyRemovedTests(removed, [], [], ctx({ sha, changedFiles: Object.keys(edits), ...over }));
  }
  const deleted = (names: string[]) => ({ deleted: names, unexplained: [] });
  const unexplained = (names: string[]) => ({ deleted: [], unexplained: names });

  describe("Go", () => {
    const MOD = { "go.mod": "module example.com/shop\n\ngo 1.22\n" };
    const table = (rows: string) =>
      `package cart\n\nfunc TestPrice(t *testing.T) {\n\tfor _, c := range []struct{ name string }{${rows}} {\n\t\tt.Run(c.name, func(t *testing.T) {})\n\t}\n}\n\nfunc TestTotal(t *testing.T) {}\n`;
    const both = table('{"on"}, {"off"}, {"express off"}, {"off"}');
    const name = (test: string, pkg = "example.com/shop/cart") => `${pkg} › ${test}`;
    const run = (now: string | null, removed: string[]) =>
      classify({ ...MOD, "cart/price_test.go": both }, { "cart/price_test.go": now }, removed);

    it("counts a dropped subtest row as deleted", () => {
      const removed = [name("TestPrice/off"), name("TestPrice/express_off"), name("TestPrice/off#01")];
      expect(run(table('{"on"}'), removed)).toMatchObject(deleted(removed));
    });

    it("counts a deleted test function, with its rows, as deleted", () => {
      const removed = [name("TestPrice"), name("TestPrice/off")];
      expect(run("package cart\n\nfunc TestTotal(t *testing.T) {}\n", removed)).toMatchObject(deleted(removed));
    });

    it("counts the tests of a deleted file as deleted", () => {
      expect(run(null, [name("TestPrice/off")])).toMatchObject(deleted([name("TestPrice/off")]));
    });

    it("leaves a row or a test unexplained when the diff doesn't remove it", () => {
      const removed = [name("TestPrice/off"), name("TestPrice/express_off"), name("TestTotal")];
      expect(run(`${both}\nfunc helper() {}\n`, removed)).toMatchObject(unexplained(removed));
    });

    it("doesn't let a deletion in one package explain a test lost in another, or in the root package", () => {
      const test = "package p\n\nfunc TestPrice(t *testing.T) {}\n";
      const removed = [
        name("TestPrice", "example.com/shop/order"),
        name("TestPrice"),
        name("TestPrice", "example.com/shop"),
      ];
      const result = classify(
        { ...MOD, "order/price_test.go": test, "cart/price_test.go": test, "price_test.go": test },
        { "order/price_test.go": "package p\n" },
        removed,
      );
      expect(result).toMatchObject({ deleted: [removed[0]], unexplained: [removed[1], removed[2]] });
    });

    // go-junit-report 1.x and gotestsum's `--junitfile-testcase-classname` write less than the import path.
    describe("with a short or relative classname", () => {
      const test = "package p\n\nfunc TestPrice(t *testing.T) {}\n";
      const gone = { "internal/cart/price_test.go": "package p\n" };
      const price = (classname: string) => name("TestPrice", classname);

      it("finds the package by the end of its import path", () => {
        const removed = [price("cart"), price("internal/cart"), price("example.com/shop/internal/cart")];
        const result = classify({ ...MOD, "internal/cart/price_test.go": test }, gone, removed);
        expect(result).toMatchObject(deleted(removed));
      });

      it("finds the root package by the module's name or as `.`", () => {
        const removed = [price("shop"), price(".")];
        const result = classify({ ...MOD, "price_test.go": test }, { "price_test.go": "package p\n" }, removed);
        expect(result).toMatchObject(deleted(removed));
      });

      it("matches whole path elements only", () => {
        const removed = [price("art"), price("ternal/cart"), price("other/cart")];
        const result = classify({ ...MOD, "internal/cart/price_test.go": test }, gone, removed);
        expect(result).toMatchObject(unexplained(removed));
      });

      it("leaves a name that two packages with tests share unexplained", () => {
        const files = { ...MOD, "internal/cart/price_test.go": test, "api/cart/api_test.go": "package p\n" };
        const result = classify(files, gone, [price("cart"), price("internal/cart")]);
        expect(result).toMatchObject({ deleted: [price("internal/cart")], unexplained: [price("cart")] });
      });

      it("doesn't count packages without tests, vendored ones, test data or another module", () => {
        const files = {
          ...MOD,
          "internal/cart/price_test.go": test,
          "a/cart/cart.go": "package p\n",
          "vendor/x/cart/x_test.go": test,
          "testdata/cart/x_test.go": test,
          "tools/go.mod": "module example.com/tools\n",
          "tools/cart/x_test.go": test,
        };
        expect(classify(files, gone, [price("cart")])).toMatchObject(deleted([price("cart")]));
      });

      it("counts the packages the diff deletes, so their shared name stays unexplained", () => {
        const files = { ...MOD, "internal/cart/price_test.go": test, "api/cart/api_test.go": test };
        const result = classify(files, { ...gone, "api/cart/api_test.go": null }, [price("cart")]);
        expect(result).toMatchObject(unexplained([price("cart")]));
      });

      it("keeps a full import path exact", () => {
        const removed = [price("example.com/shop/cart"), price("example.com/shop")];
        const result = classify({ ...MOD, "internal/cart/price_test.go": test }, gone, removed);
        expect(result).toMatchObject(unexplained(removed));
      });
    });

    it("reads the module path of the nearest go.mod", () => {
      const test = "package p\n\nfunc TestPrice(t *testing.T) {}\n";
      const removed = [name("TestPrice", "example.com/api/order")];
      const result = classify(
        { ...MOD, "api/go.mod": "module example.com/api\n", "api/order/price_test.go": test },
        { "api/order/price_test.go": "package p\n" },
        removed,
      );
      expect(result).toMatchObject(deleted(removed));
    });
  });

  describe("Python", () => {
    const test = (values: string, extra = "") =>
      `import pytest\n\n\n${extra}@pytest.mark.parametrize(\n    "enabled",\n    ${values},\n)\ndef test_price(enabled):\n    assert price(enabled)\n\n\ndef test_price_total():\n    pass\n`;
    const name = (t: string, cls = "tests.test_cart") => `${cls} › ${t}`;
    const run = (now: string | null, removed: string[], before = test("[True, False]")) =>
      classify({ "tests/test_cart.py": before }, { "tests/test_cart.py": now }, removed);

    it("counts a dropped parametrize value as deleted", () => {
      expect(run(test("[True]"), [name("test_price[False]")])).toMatchObject(deleted([name("test_price[False]")]));
    });

    it("counts a removed parametrize decorator as dropping its rows", () => {
      const now = "def test_price():\n    assert price()\n\n\ndef test_price_total():\n    pass\n";
      expect(run(now, [name("test_price[False]")])).toMatchObject(deleted([name("test_price[False]")]));
    });

    it("leaves a row unexplained after an unrelated decorator edit, or when the values move out of sight", () => {
      for (const now of [
        test("[True, False]", "@pytest.mark.slow\n"),
        test("[\n        True,\n        False,  # off\n    ]"),
        test("VALUES"),
      ]) {
        fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
        expect(run(now, [name("test_price[False]")])).toMatchObject(unexplained([name("test_price[False]")]));
      }
    });

    it("counts a deleted test as deleted while a longer name stays", () => {
      const removed = [name("test_price[False]"), name("test_price[True]"), name("test_price")];
      expect(run("def test_price_total():\n    pass\n", removed)).toMatchObject(deleted(removed));
    });

    it("finds the method in its class", () => {
      const before =
        "class TestOn:\n    def test_price(self):\n        pass\n\n\nclass TestOff:\n    def test_price(self):\n        pass\n";
      const removed = [
        name("test_price", "tests.test_cart.TestOff"),
        name("test_price", "tests.test_cart.TestOn"),
        name("test_price"),
      ];
      const result = run("class TestOn:\n    def test_price(self):\n        pass\n", removed, before);
      expect(result).toMatchObject({ deleted: [removed[0]], unexplained: [removed[1], removed[2]] });
    });

    // pytest's rootdir can be below the project or the test folder itself, so results name less of the path.
    describe("with a module path shorter than the file's", () => {
      const source = "def test_price():\n    pass\n";
      const gone = (rel: string) => ({ [rel]: "def test_other():\n    pass\n" });

      it("finds the file when pytest's rootdir is below the project", () => {
        const removed = [name("test_price", "tests.test_cart")];
        const result = classify({ "backend/tests/test_cart.py": source }, gone("backend/tests/test_cart.py"), removed);
        expect(result).toMatchObject(deleted(removed));
      });

      it("finds the file and its class when the rootdir is the test folder", () => {
        const removed = [name("test_price", "test_cart"), name("test_quote", "test_cart.TestCart")];
        const before = `${source}\n\nclass TestCart:\n    def test_quote(self):\n        pass\n`;
        const result = classify({ "tests/test_cart.py": before }, gone("tests/test_cart.py"), removed);
        expect(result).toMatchObject(deleted(removed));
      });

      it("matches whole segments only", () => {
        const removed = [name("test_price", "test_cart")];
        const result = classify({ "tests/my_test_cart.py": source }, gone("tests/my_test_cart.py"), removed);
        expect(result).toMatchObject(unexplained(removed));
      });

      it("leaves a path that two test files end with unexplained", () => {
        const removed = [name("test_price", "tests.test_cart")];
        const files = { "a/tests/test_cart.py": source, "b/tests/test_cart.py": source };
        expect(classify(files, gone("a/tests/test_cart.py"), removed)).toMatchObject(unexplained(removed));
      });

      it("counts a file the diff deletes among the two", () => {
        const removed = [name("test_price", "tests.test_cart")];
        const files = { "a/tests/test_cart.py": source, "b/tests/test_cart.py": source };
        const edits = { ...gone("a/tests/test_cart.py"), "b/tests/test_cart.py": null };
        expect(classify(files, edits, removed)).toMatchObject(unexplained(removed));
      });

      it("doesn't count virtual environments or files that aren't tests", () => {
        const removed = [name("test_price", "test_cart")];
        const files = {
          "tests/test_cart.py": source,
          "venv/lib/site-packages/pkg/tests/test_cart.py": source,
          "scripts/test_cart.txt": "",
          "src/cart.py": "",
        };
        expect(classify(files, gone("tests/test_cart.py"), removed)).toMatchObject(deleted(removed));
      });
    });

    it("matches the module of the results below the project root only", () => {
      const before = "def test_price():\n    pass\n";
      const removed = [name("test_price"), name("test_price", "api.tests.test_cart")];
      const other = [name("test_price", "tests.test_order")];
      const result = classify(
        { "api/tests/test_cart.py": before },
        { "api/tests/test_cart.py": null },
        [...removed, ...other],
        { projectRoot: path.join(tmp, "api") },
      );
      expect(result).toMatchObject({ deleted: removed, unexplained: other });
    });
  });

  describe("Java", () => {
    const java = (methods: string) => `package shop;\n\nclass CartTest {\n${methods}}\n`;
    const price = (values: string) =>
      `  @ParameterizedTest\n  @ValueSource(booleans = ${values})\n  void price(boolean on) {}\n`;
    const places = "  @Test\n  void placesOrder() {}\n";
    const name = (t: string, cls = "shop.CartTest") => `${cls} › ${t}`;
    const file = "src/test/java/shop/CartTest.java";
    const run = (now: string | null, removed: string[], before = java(price("{true, false}") + places)) =>
      classify({ [file]: before }, { [file]: now }, removed);
    const rows = [name("price(boolean)[2]"), name("price{boolean}[2]"), name("[2] false")];

    it("counts a dropped source value as a deleted row, however the runner names it", () => {
      expect(run(java(price("true") + places), rows)).toMatchObject(deleted(rows));
    });

    it("counts a deleted method as deleted", () => {
      const removed = [...rows, name("placesOrder()")];
      expect(run(java(""), removed)).toMatchObject(deleted(removed));
    });

    it("leaves rows unexplained when no value is removed, also after an annotation edit", () => {
      const now = java(`  @Tag("slow")\n${price("{false, true}")}${places}`);
      const removed = [...rows, name("placesOrder()")];
      expect(run(now, removed)).toMatchObject(unexplained(removed));
    });

    it("leaves a row unexplained when its values live elsewhere", () => {
      const source = '  @ParameterizedTest\n  @MethodSource("values")\n  void price(boolean on) {}\n';
      expect(run(java(`${source}${places}`), [rows[0]], java(source))).toMatchObject(unexplained([rows[0]]));
    });

    it("counts values of CsvSource, EnumSource names and null and empty sources", () => {
      const sources = (csv: string, names: string, extra: string) =>
        java(
          `  @ParameterizedTest\n  @CsvSource(${csv})\n  void csv(String a) {}\n` +
            `  @ParameterizedTest\n  @EnumSource(value = Mode.class, names = ${names})\n  void mode(Mode m) {}\n` +
            `  @ParameterizedTest\n  ${extra}\n  @ValueSource(strings = "a")\n  void text(String s) {}\n`,
        );
      const removed = [name("csv(String)[2]"), name("mode(Mode)[2]"), name("text(String)[2]")];
      const result = run(
        sources('"a,b"', '"ON"', ""),
        removed,
        sources('{"a,b", "c,d"}', '{"ON", "OFF"}', "@NullSource"),
      );
      expect(result).toMatchObject(deleted(removed));
    });

    it("finds a nested class's method, and only in the file declaring package and class", () => {
      const nested = java(
        "  @Nested\n  class Off {\n    @Test\n    void price() {}\n  }\n  @Test\n  void price() {}\n",
      );
      const removed = [
        name("price()", "shop.CartTest$Off"),
        name("price()"),
        name("price()", "other.CartTest$Off"),
        name("price()", "shop.OrderTest"),
      ];
      const result = run(java("  @Test\n  void price() {}\n"), removed, nested);
      expect(result).toMatchObject({ deleted: [removed[0]], unexplained: removed.slice(1) });
    });
  });

  describe("JavaScript", () => {
    const spec = (body: string) => `describe("Cart", () => {\n${body}});\n`;

    it("counts a deleted Vitest test as deleted", () => {
      const removed = ["src/cart.test.ts › Cart > old flow"];
      const result = classify(
        { "src/cart.test.ts": spec('it("old flow", () => {});\nit("old flow total", () => {});\n') },
        { "src/cart.test.ts": spec('it("old flow total", () => {});\n') },
        removed,
      );
      expect(result).toMatchObject(deleted(removed));
    });

    it("counts a deleted Jest test in two describe blocks as deleted", () => {
      const removed = ["Cart › off › old flow"];
      const nested = (body: string) => spec(`describe("off", () => {\n${body}});\n`);
      const result = classify(
        { "cart.spec.js": nested('it("old flow", () => {});\nit("stays", () => {});\n') },
        { "cart.spec.js": nested('it("stays", () => {});\n') },
        removed,
      );
      expect(result).toMatchObject(deleted(removed));
    });

    it("doesn't explain a test of another file, or one still declared", () => {
      const removed = ["src/other.test.ts › Cart > old flow", "src/cart.test.ts › Cart > stays"];
      const result = classify(
        { "src/cart.test.ts": spec('it("old flow", () => {});\nit("stays", () => {});\n') },
        { "src/cart.test.ts": spec('it("stays", () => {});\n') },
        removed,
      );
      expect(result).toMatchObject(unexplained(removed));
    });
  });
});
