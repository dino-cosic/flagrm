const { total } = require("../src/checkout");

const items = [{ price: 5, quantity: 2 }];

describe("total", () => {
  it("adds up the items", async () => {
    expect(await total(items)).toBe(10);
  });
});
