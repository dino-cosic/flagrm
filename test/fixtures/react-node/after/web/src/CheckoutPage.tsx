import { Cart } from "./Cart";
import { useFlags } from "./flags";
import NewCheckout from "./NewCheckout";

export function CheckoutPage() {
  const { darkMode } = useFlags();

  return (
    <main className={darkMode ? "dark" : "light"}>
      <Cart />
      <NewCheckout />
    </main>
  );
}
