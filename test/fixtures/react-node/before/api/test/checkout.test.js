const { isEnabled } = require("../src/flags");
const { total } = require("../src/checkout");

jest.mock("../src/flags", () => ({ isEnabled: jest.fn() }));

const items = [{ price: 5, quantity: 2 }];

describe("total", () => {
  it("adds up the items", async () => {
    isEnabled.mockResolvedValue(true);
    expect(await total(items)).toBe(10);
  });

  it("adds the handling fee of the old checkout", async () => {
    isEnabled.mockResolvedValue(false);
    expect(await total(items)).toBe(11);
  });
});
