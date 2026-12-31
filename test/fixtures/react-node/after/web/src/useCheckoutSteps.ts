import { useFlags } from "./flags";

export function useCheckoutSteps() {
  const { darkMode } = useFlags();
  const steps = ["pay"];
  return { steps, theme: darkMode ? "dark" : "light" };
}
