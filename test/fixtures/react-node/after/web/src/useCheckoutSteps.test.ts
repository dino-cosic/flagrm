import { describe, expect, it, vi } from "vitest";
import { useCheckoutSteps } from "./useCheckoutSteps";

const flags = vi.hoisted(() => ({ darkMode: false }));
vi.mock("./flags", () => ({ useFlags: () => flags }));

describe("useCheckoutSteps", () => {
  it("goes straight to payment", () => {
    expect(useCheckoutSteps().steps).toEqual(["pay"]);
  });
});
