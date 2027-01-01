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

  it("finds Python coroutine tests", () => {
    const py = "class TestCart:\n    async def test_quote(self):\n        pass\n\nasync def test_total():\n    pass\n";
    expect(declaredTests(py, "test_cart.py")).toEqual(["test_quote", "test_total"]);
    expect(declaredTests("def test_a[T](value: T):\n    pass\n", "test_a.py")).toEqual(["test_a"]);
  });
});

describe("declaredTests of Java files", () => {
  const file = "src/test/java/shop/CartTest.java";
  const names = (text: string) => declaredTests(text, file);

  it("names each test method by package, class and method, as result files do", () => {
    const text = [
      "package shop;",
      "",
      "import org.junit.jupiter.api.Test;",
      "",
      "class CartTest {",
      '  private final String brace = "{";',
      "  @BeforeEach void setUp() {}",
      "  @Test",
      "  void placesOrder() {}",
      '  @Test @DisplayName("says (hi)") public void greets() throws Exception {}',
      "  @ParameterizedTest",
      "  @ValueSource(booleans = {true, false})",
      "  void price(boolean on) {}",
      "  @RepeatedTest(3)",
      "  @Timeout(value = 2, unit = TimeUnit.SECONDS)",
      "  <T> List<T> retries() {}",
      "  @org.junit.jupiter.api.Test",
      "  void qualified() {}",
      "  void helper() {}",
      "  // @Test void commented() {}",
      '  String text = "@Test void quoted() {}";',
      "}",
    ].join("\n");
    expect(names(text)).toEqual(
      ["placesOrder", "greets", "price", "retries", "qualified"].map((m) => `shop.CartTest › ${m}`),
    );
  });

  it("joins nested classes with a dollar sign", () => {
    const text = [
      "package shop;",
      "class CartTest {",
      "  @Nested",
      "  class Off {",
      "    @Test",
      "    void legacy() {}",
      "  }",
      "  @Test",
      "  void total() { var type = Cart.class; }",
      "}",
    ].join("\n");
    expect(names(text)).toEqual(["shop.CartTest$Off › legacy", "shop.CartTest › total"]);
  });

  // What a large commented-out block leaves once comments are blanked.
  it("reads past a very long blank block in time", () => {
    const text = `package shop;\n${"\n".repeat(200_000)}class CartTest {\n  @Test void total() {}\n}\n`;
    const started = performance.now();
    expect(names(text.replace("package shop;", ""))).toEqual(["CartTest › total"]);
    expect(names(text)).toEqual(["shop.CartTest › total"]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("has no package without a package line", () => {
    expect(names("class CartTest {\n  @Test void total() {}\n}\n")).toEqual(["CartTest › total"]);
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

      it("doesn't count packages without tests, vendored ones or test data", () => {
        const files = {
          ...MOD,
          "internal/cart/price_test.go": test,
          "a/cart/cart.go": "package p\n",
          "vendor/x/cart/x_test.go": test,
          "testdata/cart/x_test.go": test,
        };
        expect(classify(files, gone, [price("cart")])).toMatchObject(deleted([price("cart")]));
      });

      it("counts the packages the diff deletes, so their shared name stays unexplained", () => {
        const files = { ...MOD, "internal/cart/price_test.go": test, "api/cart/api_test.go": test };
        const result = classify(files, { ...gone, "api/cart/api_test.go": null }, [price("cart")]);
        expect(result).toMatchObject(unexplained([price("cart")]));
      });

      // `go test ./a/... ./b/...` in a go.work repository.
      const modules = { "a/go.mod": "module example.com/a\n", "b/go.mod": "module example.com/b\n" };
      const edit = { "a/cart/price_test.go": "package p\n" };

      it("doesn't let a short name stand for packages of two modules", () => {
        const removed = [price("cart"), price("cart")];
        const result = classify(
          { ...modules, "a/cart/price_test.go": test, "b/cart/price_test.go": test },
          edit,
          removed,
        );
        expect(result).toMatchObject(unexplained(removed));
      });

      it("counts another module's package that the diff deletes, but not for a full import path", () => {
        const files = { ...modules, "a/cart/price_test.go": test, "b/cart/price_test.go": test };
        const removed = [price("cart"), price("example.com/a/cart")];
        const result = classify(files, { ...edit, "b/cart/price_test.go": null }, removed);
        expect(result).toMatchObject({ deleted: [removed[1]], unexplained: [removed[0]] });
      });

      it("leaves `.` unexplained when two modules have tests at their root", () => {
        const files = { ...modules, "a/price_test.go": test, "b/price_test.go": test };
        const result = classify(files, { "a/price_test.go": "package p\n" }, [price(".")]);
        expect(result).toMatchObject(unexplained([price(".")]));
      });

      it("looks beyond the project directory, up to a go.mod above it", () => {
        const files = { ...MOD, "svc/cart/price_test.go": test, "other/cart/price_test.go": test };
        const edits = { "svc/cart/price_test.go": "package p\n" };
        const result = classify(files, edits, [price("cart")], { projectRoot: path.join(tmp, "svc") });
        expect(result).toMatchObject(unexplained([price("cart")]));
      });

      it("looks through a module that starts above the config root", () => {
        const files = { ...MOD, "svc/cart/price_test.go": test, "other/cart/price_test.go": test };
        git("init", "-q");
        for (const [rel, text] of Object.entries(files)) write(rel, text);
        git("add", "-A");
        git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "before");
        const sha = git("rev-parse", "HEAD");
        write("svc/cart/price_test.go", "package p\n");
        const context = ctx({ root: path.join(tmp, "svc"), sha, changedFiles: ["cart/price_test.go"] });
        expect(classifyRemovedTests([price("cart")], [], [], context)).toMatchObject(unexplained([price("cart")]));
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

    it("counts one deleted test under Surefire's and Gradle's spelling", () => {
      for (const spelling of [name("placesOrder"), name("placesOrder()")]) {
        expect(run(java(""), [spelling], java(places))).toMatchObject(deleted([spelling]));
        fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
      }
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

  /** One file, edited, with `lost` no longer running: it must not be excused. */
  const stays = (file: string, before: string, now: string, lost: string[]) => {
    fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
    expect(classify({ [file]: before }, { [file]: now }, lost), now).toMatchObject(unexplained(lost));
  };

  describe("when the declaration can't be read with certainty (Java)", () => {
    const file = "src/test/java/shop/CartTest.java";
    const java = (members: string) => `package shop;\n\nclass CartTest {\n${members}}\n`;
    const rows = (values: string, type: string) =>
      `  @ParameterizedTest\n  @ValueSource(${values})\n  void price(${type} value) {}\n`;
    const strings = rows('strings = {"a", "b"}', "String");
    const ints = rows("ints = {1, 2, 3}", "int");

    it("doesn't explain a lost row when overloads only change places", () => {
      stays(file, java(strings + ints), java(ints + strings), ["shop.CartTest › price(String)[1]"]);
      stays(file, java(strings + ints), java(ints + strings), ["shop.CartTest › price{int}[1]"]);
      stays(file, java(strings + ints), java(ints + strings), ["shop.CartTest › [1] a"]);
    });

    it("compares the overload the result names, or all of them", () => {
      for (const lost of ["shop.CartTest › price(String)[2]", "shop.CartTest › [2] b"]) {
        fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
        const now = java(rows('strings = "a"', "String") + ints);
        expect(classify({ [file]: java(strings + ints) }, { [file]: now }, [lost])).toMatchObject(deleted([lost]));
      }
      fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
      const gone = ["shop.CartTest › price(String)[1]", "shop.CartTest › price"];
      expect(classify({ [file]: java(strings + ints) }, { [file]: java(ints) }, gone)).toMatchObject(deleted(gone));
    });

    it("leaves a test unexplained when its parameter list only changes", () => {
      const test = (params: string) => java(`  @Test\n  void placesOrder(${params}) {}\n`);
      stays(file, test(""), test("TestInfo info"), ["shop.CartTest › placesOrder()"]);
      const price = (params: string) =>
        java(`  @ParameterizedTest\n  @ValueSource(strings = "a")\n  void price(${params}) {}\n`);
      stays(file, price("String value"), price("final @Nullable java.lang.String renamed"), [
        "shop.CartTest › price(String)[1]",
      ]);
    });

    it("leaves rows unexplained when a text block moves into a constant", () => {
      const test = (value: string) =>
        java(`  @ParameterizedTest\n  @NullSource\n  @CsvSource(textBlock = ${value})\n  void price(String a) {}\n`);
      stays(file, test('"""\n      a\n      b\n      """'), test("ROWS"), ["shop.CartTest › price(String)[2]"]);
    });

    it("doesn't explain a lost test because a comment was added before its brace", () => {
      const test = (comment: string) => java(`  @Test\n  void placesOrder()${comment}\n  {\n  }\n`);
      stays(file, test(""), test(" // happy path"), ["shop.CartTest › placesOrder()"]);
      stays(file, test(""), test(" /* (happy) { */"), ["shop.CartTest › placesOrder()"]);
    });

    it("reads annotations with comments, spread over lines, or moved", () => {
      const before = java(
        `  @ParameterizedTest\n  @ValueSource(booleans = {true, false})\n  void price(boolean on) {}\n`,
      );
      const lost = ["shop.CartTest › price(boolean)[2]"];
      for (const annotations of [
        "@ValueSource /* both */ (booleans = {true, /* off } ) */ false})\n  @ParameterizedTest",
        "@ParameterizedTest // ) @Foo\n  @ValueSource(\n      booleans = {\n          true, // on\n          false,\n      })",
        "@ParameterizedTest\n  @BothBooleans",
      ]) {
        stays(file, before, java(`  ${annotations}\n  void price(boolean on) {}\n`), lost);
      }
      stays(file, before, before.replace(/\n/g, "\r\n"), lost);
    });

    it("leaves a commented-out test unexplained", () => {
      const test = java("  @Test\n  void placesOrder() {}\n");
      const lost = ["shop.CartTest › placesOrder()"];
      stays(file, test, java("  // @Test\n  // void placesOrder() {}\n"), lost);
      stays(file, test, java("  /*\n   * @Test\n   * public void placesOrder()\n   * {\n   * }\n   */\n"), lost);
      const named = java('  @Test\n  @DisplayName("places an order")\n  void placesOrder() {}\n');
      stays(file, named, java('//  @DisplayName("places an order")\n'), ["shop.CartTest › places an order"]);
    });

    it("counts a deleted test as deleted when a comment only mentions it", () => {
      const lost = ["shop.CartTest › placesOrder()"];
      const before = java("  @Test\n  void placesOrder() {}\n");
      expect(classify({ [file]: before }, { [file]: java("  // placesOrder() is gone\n") }, lost)).toMatchObject(
        deleted(lost),
      );
    });

    const named = (pattern: string, values: string, method = "price") =>
      `  @ParameterizedTest(name = ${pattern})\n  @ValueSource(booleans = ${values})\n  void ${method}(boolean on) {}\n`;

    it("matches a row named by the ParameterizedTest's pattern", () => {
      const before = java(named('"price when {0} ({index})"', "{true, false}"));
      const lost = ["shop.CartTest › price when false (2)"];
      const now = java(named('"price when {0} ({index})"', "true"));
      expect(classify({ [file]: before }, { [file]: now }, lost)).toMatchObject(deleted(lost));
      stays(file, before, java(named('"price when {0} ({index})"', "{false, true}")), lost);
    });

    it("leaves a pattern's row unexplained when the pattern is ambiguous, all placeholders or not a literal", () => {
      const lost = ["shop.CartTest › price when false"];
      const two = (values: string) =>
        java(named('"price when {0}"', values) + named('"price {0} {1}"', values, "quote"));
      stays(file, two("{true, false}"), two("true"), lost);
      stays(file, java(named('"{0}"', "{true, false}")), java(named('"{0}"', "true")), ["shop.CartTest › false"]);
      stays(file, java(named("NAME", "{true, false}")), java(named("NAME", "true")), lost);
    });

    it("counts a deleted test with a @DisplayName as deleted", () => {
      const before = java('  @Test\n  @DisplayName("places an order")\n  void placesOrder() {}\n');
      const lost = ["shop.CartTest › places an order"];
      expect(classify({ [file]: before }, { [file]: java("") }, lost)).toMatchObject(deleted(lost));
    });

    it("leaves a display name unexplained while its method or the name stays, or when it isn't a literal", () => {
      const test = (annotation: string, method = "placesOrder") =>
        java(`  @Test\n  ${annotation}\n  void ${method}() {}\n`);
      const named = '@DisplayName("places \\"an\\" order")';
      const lost = ['shop.CartTest › places "an" order'];
      stays(file, test(named), test(""), lost);
      stays(file, test(named), test(named, "placesTheOrder"), lost);
      stays(file, test('@DisplayName("places " + "it")', "places"), java(""), ["shop.CartTest › places it"]);
    });
  });

  describe("when the declaration can't be read with certainty (Python)", () => {
    const file = "tests/test_cart.py";
    const decorator = '@pytest.mark.parametrize("enabled", [True, False])\n';
    const method = "    def test_price(self, enabled):\n        pass\n";
    const lost = ["tests.test_cart.TestCart › test_price[False]"];
    const inMethod = `class TestCart:\n    ${decorator}${method}`;
    const onClass = `${decorator}class TestCart:\n${method}`;

    it("doesn't explain a lost row when parametrize moves to or from the class", () => {
      stays(file, inMethod, onClass, lost);
      stays(file, onClass, inMethod, lost);
    });

    it("counts a value dropped from a class's parametrize", () => {
      const now = onClass.replace("[True, False]", "[True]");
      expect(classify({ [file]: onClass }, { [file]: now }, lost)).toMatchObject(deleted(lost));
    });

    it("doesn't count rows that pytestmark, an alias or a parametrized fixture may hold", () => {
      const mark = 'pytestmark = pytest.mark.parametrize("enabled", [True, False])\n';
      stays(file, inMethod, `${mark}class TestCart:\n${method}`, lost);
      stays(file, inMethod, `class TestCart:\n    ${mark}\n${method}`, lost);
      stays(file, `${mark}class TestCart:\n${method}`, inMethod.replace(", False", ""), lost);
      stays(file, inMethod, `both = ${decorator.slice(1)}\n\nclass TestCart:\n    @both\n${method}`, lost);
      const fixture = "@pytest.fixture(params=[True, False])\ndef enabled(request):\n    return request.param\n\n\n";
      stays(file, inMethod, `${fixture}class TestCart:\n${method}`, lost);
    });

    it("doesn't count the rows of a class that can inherit them", () => {
      const base = `${decorator}class Base:\n    pass\n\n\n`;
      stays(file, inMethod, `${base}class TestCart(Base):\n${method}`, lost);
    });

    it("leaves a commented-out test unexplained", () => {
      const before = `${decorator}def test_price(enabled):\n    pass\n`;
      const now = `# ${decorator}# def test_price(enabled):\n#     pass\n`;
      stays(file, before, now, ["tests.test_cart › test_price", "tests.test_cart › test_price[False]"]);
    });

    it("leaves a row unexplained when values drop beside a decorator that may hold them", () => {
      const test = (above: string) => `${above}def test_price(enabled):\n    pass\n`;
      const name = ["tests.test_cart › test_price[False]"];
      for (const extra of ["@cases\n", "@cases(False)\n", "@helpers.cases\n"]) {
        stays(file, test(decorator), test(extra), name);
        stays(file, test(extra + decorator), test(decorator.replace(", False", "")), name);
      }
    });

    it("still counts a dropped value beside known markers", () => {
      const markers =
        '@pytest.mark.slow\n@mark.usefixtures("db")\n@mock.patch("shop.send")\n@patch.object(Cart, "x")\n';
      const test = (d: string) => `${markers}${d}def test_price(enabled, send, x):\n    pass\n`;
      const name = ["tests.test_cart › test_price[False]"];
      const result = classify({ [file]: test(decorator) }, { [file]: test(decorator.replace(", False", "")) }, name);
      expect(result).toMatchObject(deleted(name));
    });

    it("reads a test however its lines are laid out", () => {
      const before = `${decorator}def test_price(enabled):\n    pass\n`;
      const name = ["tests.test_cart › test_price[False]"];
      for (const now of [
        `@pytest.mark.parametrize(\n    "enabled",  # both ) ]\n    [\n        True,\n        False,\n    ],\n)\n# why\n\ndef test_price(\n    renamed,\n):\n    pass\n`,
        `if sys.version_info:\n    ${decorator}    def test_price(enabled):\n        pass\n`,
        `"""\nclass tests:\n"""\n${before}`,
        before.replace(/\n/g, "\r\n"),
      ]) {
        stays(file, before, now, name);
      }
    });
  });

  describe("testify suites", () => {
    const MOD = { "go.mod": "module example.com/shop\n\ngo 1.22\n" };
    const head = 'package cart\n\nimport (\n\t"testing"\n\n\t"github.com/stretchr/testify/suite"\n)\n\n';
    const type = (name: string) => `type ${name} struct{ suite.Suite }\n\n`;
    const method = (name: string, of = "CartSuite") => `func (s *${of}) ${name}() {\n\ts.True(true)\n}\n\n`;
    const runs = (body: string, test = "TestCartSuite") => `func ${test}(t *testing.T) {\n\t${body}\n}\n\n`;
    const RUN = "suite.Run(t, new(CartSuite))";
    const whole = (body = RUN, methods = method("TestOn") + method("TestOffPath")) =>
      head + type("CartSuite") + runs(body) + methods;
    const lost = ["example.com/shop/cart › TestCartSuite/TestOffPath"];
    const file = "cart/cart_test.go";
    const change = (before: Record<string, string>, after: Record<string, string | null>, removed = lost) =>
      classify({ ...MOD, ...before }, after, removed);

    it.each([
      ["new", RUN],
      ["a pointer literal", "suite.Run(t, &CartSuite{rate: 1})"],
      ["a variable", "s := &CartSuite{}\n\tsuite.Run(t, s)"],
    ])("counts a dropped method of the suite run with %s as deleted", (_name, body) => {
      const result = change({ [file]: whole(body) }, { [file]: whole(body, method("TestOn")) });
      expect(result).toMatchObject(deleted(lost));
    });

    it("counts its subtests, a value receiver and a renamed import too", () => {
      const source = (methods: string) =>
        whole("ts.Run(t, new(CartSuite))", methods)
          .replace('"github.com', 'ts "github.com')
          .replace("suite.Suite", "ts.Suite");
      const removed = [`${lost[0]}/gift`];
      const off = method("TestOffPath").replace("s *", "");
      expect(change({ [file]: source(off) }, { [file]: source("") }, removed)).toMatchObject(deleted(removed));
    });

    it("finds the function that runs the suite in another file of the package", () => {
      const methods = (names: string[]) => `package cart\n\n${names.map((n) => method(n)).join("")}`;
      const files = { "cart/suite_test.go": head + type("CartSuite") + runs(RUN) };
      const result = change({ ...files, [file]: methods(["TestOn", "TestOffPath"]) }, { [file]: methods(["TestOn"]) });
      expect(result).toMatchObject(deleted(lost));
    });

    it("counts the method of a deleted file", () => {
      const result = change(
        {
          "cart/suite_test.go": head + type("CartSuite") + runs(RUN),
          [file]: `package cart\n\n${method("TestOffPath")}`,
        },
        { [file]: null },
      );
      expect(result).toMatchObject(deleted(lost));
    });

    const other = type("OtherSuite") + method("TestOffPath", "OtherSuite");

    it("takes the suite the function runs when two have such a method", () => {
      const without = whole(RUN, method("TestOn"));
      expect(change({ [file]: whole() + other }, { [file]: without + other })).toMatchObject(deleted(lost));
    });

    it("leaves it unexplained when another suite loses the method", () => {
      expect(change({ [file]: whole() + other }, { [file]: whole() })).toMatchObject(unexplained(lost));
    });

    it.each([
      ["is still there", RUN, whole()],
      ["is commented out", RUN, whole(RUN, `${method("TestOn")}// func (s *CartSuite) TestOffPath() {}\n`)],
      ["moved within the package", RUN, whole(RUN, method("TestOn") + method("TestOffPath"))],
      ["is run by a helper", "suite.Run(t, newSuite())", whole("suite.Run(t, newSuite())", method("TestOn"))],
      ["is run by an unknown variable", "suite.Run(t, shared)", whole("suite.Run(t, shared)", method("TestOn"))],
      ["is of a type no call runs", "t.Log()", whole("t.Log()", method("TestOn"))],
    ])("leaves a method that %s unexplained", (_name, body, now) => {
      expect(change({ [file]: whole(body) }, { [file]: now })).toMatchObject(unexplained(lost));
    });

    it("leaves it unexplained when the function runs two suites that have the method", () => {
      const both = "suite.Run(t, new(CartSuite))\n\tsuite.Run(t, new(OtherSuite))";
      const now = whole(both, method("TestOn")) + other;
      expect(change({ [file]: whole(both) + other }, { [file]: now })).toMatchObject(unexplained(lost));
    });
  });

  describe("when the declaration can't be read with certainty (Go)", () => {
    const file = "cart_test.go";
    const lost = ["example.com/shop › TestPrice/off"];
    const rows = 'rows := []string{"on", "off"}';
    const test = (body: string, head = "func TestPrice(t *testing.T)") =>
      `package shop\n\n${head} {\n\t${body}\n\trun(t, rows)\n}\n`;
    const go = (now: string) => {
      write("go.mod", "module example.com/shop\n");
      stays(file, test(rows), now, lost);
    };

    it("leaves a commented-out test unexplained", () => {
      write("go.mod", "module example.com/shop\n");
      const names = ["example.com/shop › TestPrice", "example.com/shop › TestPrice/off"];
      stays(file, test(rows), "package shop\n\n// func TestPrice(t *testing.T) {\n// }\n", names);
      stays(file, test(rows), "package shop\n\n/*\nfunc TestPrice(t *testing.T) {}\n*/\n", names);
    });

    it("doesn't explain a lost row that only moved or was laid out anew", () => {
      go(test('rows := []string{\n\t\t"off", // ) } "\n\t\t"on",\n\t}'));
      go(test(rows, '// TestPrice checks "off".\nfunc TestPrice(\n\ttt *testing.T,\n)'));
      go(test(rows).replace(/\n/g, "\r\n"));
    });
  });

  describe("JavaScript declarations", () => {
    const file = "src/cart.test.ts";
    const spec = (call: string) => `describe("Cart", () => {\n  ${call}("stays", () => {});\n});\n`;
    const lost = ["src/cart.test.ts › Cart > stays"];

    it("doesn't explain a lost test that only got a modifier or another keyword", () => {
      for (const call of [
        "it.concurrent",
        "it.sequential",
        "it.fails",
        "it.failing",
        "test",
        "it.skip.concurrent",
        "it.concurrent.only",
        "it.skipIf(process.env.CI === String(1))",
        "test.runIf(ready()).concurrent",
        "it\n    .concurrent",
        "check",
      ]) {
        stays(file, spec("it"), spec(call), lost);
      }
    });

    it("leaves a commented-out test unexplained", () => {
      for (const now of [
        'describe("Cart", () => {\n  // it("stays", () => {});\n});\n',
        '/*\ndescribe("Cart", () => {\n  it("stays", () => {});\n});\n*/\n',
      ]) {
        stays(file, spec("it"), now, lost);
      }
    });

    it("doesn't explain a lost test whose title only changed its quotes", () => {
      const test = (title: string) => `describe("Cart", () => {\n  it(${title}, () => {});\n});\n`;
      stays(file, test('"it\'s on"'), test("'it\\'s on'"), ["src/cart.test.ts › Cart > it's on"]);
    });
  });
});

describe("declarations that hold brackets or backticks", () => {
  // Written without `${` in a plain string, which the linter takes for a mistake.
  const hole = (code: string) => `$\{${code}}`;
  const table = (value: string) => `\`\n  a\n  ${hole(value)}\n\``;

  it.each([
    ["a template", "`n`"],
    ["templates two deep", `\`x ${hole("`y`")} z\``],
    ["a string and an object holding brackets", `f({ a: "}" }, ")")`],
    ["a regex with slashes", "s.replace(/\\//g, x)"],
  ])("reads a JavaScript table holding %s", (_, value) => {
    expect(declaredTests(`it.each${table(value)}("t", f);\n`, "a.test.ts")).toEqual(["t"]);
    const text = `describe.each${table(value)}("d", () => {\n  it("x", f);\n});\n`;
    expect(declaredTests(text, "a.test.ts")).toEqual(["d › x"]);
  });

  it("finds no test behind a template that doesn't close", () => {
    expect(declaredTests(`it.each\`\n ${hole("`n`")}\n("t", f);\n`, "a.test.ts")).toEqual([]);
  });

  it.each([
    ["a generic class", "class TestGeneric[T]:\n    def test_x(self):\n        pass\n", "test_a.TestGeneric.test_x"],
    ["a generic function", "def test_x[T](value: T):\n    pass\n", "test_a.test_x"],
  ])("finds the Python test in %s", (_, before, name) => {
    const files = [{ rel: "test_a.py", before, now: "" }];
    expect(classifyRemovedTests([name], [], [], ctx(), files).deleted).toEqual([name]);
    const commented = [{ rel: "test_a.py", before, now: before.replace(/^/gm, "# ") }];
    expect(classifyRemovedTests([name], [], [], ctx(), commented).deleted).toEqual([]);
  });
});
