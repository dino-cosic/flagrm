import { describe, expect, it, vi } from "vitest";
import { useCheckoutSteps } from "./useCheckoutSteps";

const flags = vi.hoisted(() => ({ newCheckout: true, darkMode: false }));
vi.mock("./flags", () => ({ useFlags: () => flags }));

describe("useCheckoutSteps", () => {
  it("goes straight to payment", () => {
    flags.newCheckout = true;
    expect(useCheckoutSteps().steps).toEqual(["pay"]);
  });

  it("asks for the address first in the old checkout", () => {
    flags.newCheckout = false;
    expect(useCheckoutSteps().steps).toEqual(["address", "shipping", "pay"]);
  });
});
