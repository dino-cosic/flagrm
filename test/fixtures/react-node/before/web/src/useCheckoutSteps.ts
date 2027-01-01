import { useFlags } from "./flags";

export function useCheckoutSteps() {
  const { newCheckout, darkMode } = useFlags();
  const steps = newCheckout ? ["pay"] : ["address", "shipping", "pay"];
  return { steps, theme: darkMode ? "dark" : "light" };
}
