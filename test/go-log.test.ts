import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { errorExcerpt, logLines } from "../src/core/logs.js";

// Samples follow pkg.go.dev/cmd/test2json, pkg.go.dev/cmd/go and the Go 1.24 release notes, not a real run.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flagrm-golog-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const log = (lines: string[]) => {
  const file = path.join(dir, `${n++}.log`);
  fs.writeFileSync(file, `$ go test -json ./...\n${lines.join("\n")}\n`);
  return file;
};
const event = (e: Record<string, unknown>) => JSON.stringify(e);
const output = (Output: string, Test?: string, Package = "shop/cart") =>
  event({ Action: "output", Package, Test, Output });

describe("readable lines of a go test -json log", () => {
  const build = (Output: string) => event({ ImportPath: "shop/cart [shop/cart.test]", Action: "build-output", Output });

  it("shows what Go printed, build events included, and no JSON", () => {
    const file = log([
      build("# shop/cart [shop/cart.test]\n"),
      build("cart/a.go:3:2: undefined: X\n"),
      event({ ImportPath: "shop/cart [shop/cart.test]", Action: "build-fail" }),
      event({ Action: "start", Package: "shop/cart" }),
      output("FAIL\tshop/cart [build failed]\n"),
      event({ Action: "fail", Package: "shop/cart", Elapsed: 0 }),
    ]);
    expect(logLines(file)).toEqual([
      "# shop/cart [shop/cart.test]",
      "cart/a.go:3:2: undefined: X",
      "FAIL\tshop/cart [build failed]",
    ]);
    expect(errorExcerpt(file)).toContain("cart/a.go:3:2: undefined: X");
    expect(errorExcerpt(file).join()).not.toContain("{");
  });

  it("joins output split over events, per test, and drops a cut-off event", () => {
    const file = log([
      output("    cart_test.go:9: got ", "TestA"),
      output("    cart_test.go:4: other\n", "TestB"),
      output("1, want 2\n", "TestA"),
      "# stderr text",
      output("no newline at the end", "TestC"),
      '{"Action":"output","Package":"shop/cart","Out',
    ]);
    expect(logLines(file)).toEqual([
      "cart_test.go:4: other",
      "cart_test.go:9: got 1, want 2",
      "# stderr text",
      "no newline at the end",
    ]);
  });

  it("leaves the output of passing and skipped tests out of an error excerpt", () => {
    const file = log([
      output("    cart_test.go:3: error: retrying\n", "TestOk"),
      event({ Action: "pass", Package: "shop/cart", Test: "TestOk" }),
      output("    cart_test.go:9: got 1\n", "TestBad"),
      output("--- FAIL: TestBad (0.00s)\n", "TestBad"),
      event({ Action: "fail", Package: "shop/cart", Test: "TestBad" }),
      event({ Action: "fail", Package: "shop/cart" }),
    ]);
    expect(errorExcerpt(file)).toEqual(["cart_test.go:9: got 1", "--- FAIL: TestBad (0.00s)"]);
    expect(logLines(file)).toContain("cart_test.go:3: error: retrying");
  });

  it("reads other logs as before", () => {
    const lines = ['{"Action":"deploy","Package":"web"}', "cart.go:3: fine", "error: broken"];
    const file = log(lines);
    expect(logLines(file)).toEqual(lines);
    expect(errorExcerpt(file)).toEqual(["error: broken"]);
  });
});
