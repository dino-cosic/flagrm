import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjectContext, getAdapter } from "../src/core/registry.js";
import { testFileRan, testsCheck } from "../src/core/verify/commands.js";
import type { VerifyContext } from "../src/core/verify/context.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-ran-"));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const file = (rel: string, text: string) => {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
};

describe("testFileRan", () => {
  const unit = 'Bit.Identity.Test.Auth.Controllers.AccountsControllerTests.Register(name: "x")';

  it("matches a C# test class by its namespace, not only its name", () => {
    const integration = file(
      "test/Identity.IntegrationTest/Controllers/AccountsControllerTests.cs",
      "namespace Bit.Identity.IntegrationTest.Controllers;\n\npublic class AccountsControllerTests {}\n",
    );
    const ran = file(
      "test/Identity.Test/Auth/Controllers/AccountsControllerTests.cs",
      "namespace Bit.Identity.Test.Auth.Controllers\n{\n    public class AccountsControllerTests {}\n}\n",
    );
    expect(testFileRan(integration, tmp, [unit])).toBe(false);
    expect(testFileRan(ran, tmp, [unit])).toBe(true);
  });

  it("falls back to the class name when the file declares no namespace", () => {
    const f = file("test/AccountsControllerTests.cs", "public class AccountsControllerTests {}\n");
    expect(testFileRan(f, tmp, [unit])).toBe(true);
  });

  it("matches a Java test class by its package", () => {
    const f = file("src/test/java/shop/CheckoutTest.java", "package shop.web;\n\nclass CheckoutTest {}\n");
    expect(testFileRan(f, tmp, ["shop.api.CheckoutTest › placesOrder"])).toBe(false);
    expect(testFileRan(f, tmp, ["shop.web.CheckoutTest › placesOrder"])).toBe(true);
  });
});

describe("testFileRan for Go", () => {
  const go = (body: string) => file("cart/cart_test.go", `package cart\n\n${body}\n`);

  it.each([
    ["a fuzz test", "func FuzzParse(f *testing.F) {}", "example.com/shop/cart › FuzzParse/seed#0"],
    ["an example", "func ExampleCart_total() {}", "example.com/shop/cart › ExampleCart_total"],
    ["a suite method", "func (s *CartSuite) TestOne() {}", "example.com/shop/cart › TestCartSuite/TestOne"],
    ["a value receiver", "func (CartSuite) TestOne() {}", "TestCartSuite/TestOne/sub"],
  ])("finds %s among the results", (_name, body, name) => {
    expect(testFileRan(go(body), tmp, [name])).toBe(true);
  });

  it.each([
    ["a fuzz test", "func FuzzParse(f *testing.F) {}", "example.com/shop › FuzzParseAll"],
    ["an example", "func Example() {}", "example.com/shop › TestExample"],
    ["a suite method", "func (s *CartSuite) TestOne() {}", "example.com/shop › TestCartSuite/TestOneMore"],
    ["a method no suite runs", "func (c *Client) TestConnection() {}", "example.com/shop › TestConnection"],
  ])("doesn't take another test for %s", (_name, body, name) => {
    expect(testFileRan(go(body), tmp, [name])).toBe(false);
  });
});

/** The files a passing test run that ran none of them is warned about. */
function notRun(...changed: string[]): string[] {
  const project = { name: "api", adapter: "generic" as const, path: tmp, methods: [], attributes: [] };
  const config = { root: tmp, projects: [project], exclude: [], include: [] };
  const names = ["tests.test_other › test_other"];
  const v: VerifyContext = {
    root: tmp,
    flag: "new-checkout",
    projects: [{ adapter: getAdapter("generic"), ctx: createProjectContext(project, config) }],
    baseline: {} as VerifyContext["baseline"],
    changedFiles: changed,
    runs: [
      {
        project: "api",
        check: "test",
        command: "test",
        exitCode: 0,
        durationMs: 1,
        results: { total: 1, passed: 1, failed: 0, skipped: 0, names, failedNames: [], files: [] },
      },
    ],
    configChanges: [],
    originalConfigChanges: [],
  };
  return testsCheck(v, [])
    .findings.filter((f) => f.message.startsWith("changed, but none of its tests ran"))
    .map((f) =>
      path
        .relative(tmp, f.file as string)
        .split(path.sep)
        .join("/"),
    );
}

describe("the warning that none of a file's tests ran", () => {
  const warned = (rel: string, text: string) => {
    file(rel, text);
    return notRun(rel).length > 0;
  };

  it("isn't given for test configuration or helpers without tests", () => {
    expect(warned("tests/conftest.py", "import pytest\n\n@pytest.fixture\ndef client():\n    pass\n")).toBe(false);
    expect(warned("src/test/resources/application-test.yml", "features:\n  new-checkout: true\n")).toBe(false);
    expect(warned("test/data/flags.json", "{}")).toBe(false);
    expect(warned("cart/testhelpers_test.go", "package cart\n\nfunc setup(t *testing.T) {}\n")).toBe(false);
  });

  it("isn't given for Java test configuration or helpers without tests", () => {
    expect(
      warned("src/test/java/shop/TestConfig.java", "package shop;\n\n@TestConfiguration\nclass TestConfig {}\n"),
    ).toBe(false);
    expect(
      warned("src/test/java/shop/AbstractCartTest.java", "package shop;\n\nabstract class AbstractCartTest {}\n"),
    ).toBe(false);
  });

  it("is given for a Java file that declares or inherits tests", () => {
    expect(
      warned("src/test/java/shop/CartTest.java", "package shop;\nclass CartTest {\n  @Test\n  void total() {}\n}\n"),
    ).toBe(true);
    expect(
      warned(
        "src/test/java/shop/OldTest.java",
        "public class OldTest extends TestCase {\n  public void testTotal() {}\n}\n",
      ),
    ).toBe(true);
    expect(warned("src/test/java/shop/SumTest.java", "class SumTest extends AbstractCartTest {}\n")).toBe(true);
  });

  it("isn't given for a class with only @Nested tests that ran", () => {
    const test = file(
      "src/test/java/shop/CartTest.java",
      "package shop;\nclass CartTest {\n  @Nested\n  class Off {\n    @Test\n    void legacy() {}\n  }\n}\n",
    );
    expect(testFileRan(test, tmp, ["shop.CartTest$Off › legacy()"])).toBe(true);
    expect(testFileRan(test, tmp, ["shop.CartTestExtra › legacy()"])).toBe(false);
  });

  it("is given for a Python or Go file that declares tests", () => {
    expect(warned("tests/test_cart.py", "def test_total():\n    pass\n")).toBe(true);
    expect(warned("tests/test_async.py", "class TestCart:\n    async def testTotal(self):\n        pass\n")).toBe(true);
    expect(warned("cart/price_test.go", "package cart\n\nfunc TestPrice(t *testing.T) {}\n")).toBe(true);
    expect(warned("cart/fuzz_test.go", "package cart\n\nfunc FuzzPrice(f *testing.F) {}\n")).toBe(true);
    expect(warned("cart/suite_test.go", "package cart\n\nfunc (s *Suite) TestPrice() {}\n")).toBe(true);
  });

  // Only what is known not to be code is left out, so an unknown language keeps the warning.
  it("is given for a test in a language it doesn't know", () => {
    expect(warned("test/CartSpec.groovy", 'class CartSpec extends Specification {\n  def "prices"() {}\n}\n')).toBe(
      true,
    );
    expect(warned("tests/Cart.Tests.ps1", 'Describe "Cart" { It "prices" {} }\n')).toBe(true);
    expect(warned("test/run_tests", "#!/bin/sh\n")).toBe(true);
  });

  it("isn't given for data, documents, snapshots or images", () => {
    for (const rel of [
      "test/__snapshots__/cart.test.ts.snap",
      "src/test/resources/application-test.properties",
      "test/appsettings.json",
      "test/README.md",
      "test/logo.png",
      "test/.env.test",
      "test/.gitkeep",
      "test/Cart.Test/Cart.Test.csproj",
    ]) {
      expect(warned(rel, "x\n"), rel).toBe(false);
    }
  });

  it("is given for a Python class that only inherits its tests, and for feature files", () => {
    expect(warned("tests/test_cart.py", "class TestCart(BaseCart):\n    pass\n")).toBe(true);
    expect(warned("tests/test_orders.py", "class OrderChecks(unittest.TestCase, Orders):\n    pass\n")).toBe(true);
    expect(warned("tests/features/cart.feature", "Feature: Cart\n  Scenario: price\n")).toBe(true);
    expect(warned("tests/factories.py", "class CartFactory(Factory):\n    pass\n")).toBe(false);
  });

  it("stays as it was for C# and spec files without tests", () => {
    expect(warned("test/Helpers.cs", "class Helpers {}\n")).toBe(true);
    expect(warned("src/cart.spec.ts", "export const cart = 1;\n")).toBe(true);
    expect(warned("test/helpers.ts", "export const cart = 1;\n")).toBe(true);
  });
});

describe("the warning that none of a __tests__ file's tests ran", () => {
  const warned = (rel: string, text: string) => {
    file(rel, text);
    return notRun(rel).length > 0;
  };

  it("isn't given for a helper without tests", () => {
    expect(warned("src/__tests__/helpers.js", "export const cart = () => [];\n")).toBe(false);
    expect(warned("src/__tests__/render.tsx", 'export const render = () => wrap("test");\n')).toBe(false);
  });

  it.each(["suite", "fit", "xit", "fdescribe", "xdescribe"])(
    "is given for a file that declares tests with %s",
    (call) => {
      expect(warned("src/__tests__/Cart.js", `${call}("prices", () => {});\n`)).toBe(true);
    },
  );

  it("is given for a file that declares tests, and for a spec file without any", () => {
    expect(warned("src/__tests__/Cart.js", 'test("prices", () => {});\n')).toBe(true);
    expect(warned("src/__tests__/Total.js", 'describe.skip("total", () => {});\n')).toBe(true);
    expect(warned("src/__tests__/Rows.js", 'it.each`\n  a\n  one\n`("adds $a", () => {});\n')).toBe(true);
    expect(warned("src/__tests__/cart.test.js", "export const cart = 1;\n")).toBe(true);
  });
});
