import { lazy, Suspense } from "react";
import { Cart } from "./Cart";
import { useFlags } from "./flags";
import { useNewCheckout } from "./hooks";
import NewCheckout from "./NewCheckout";

const LegacyCheckout = lazy(() => import("./LegacyCheckout"));

export function CheckoutPage() {
  const showNew = useNewCheckout();
  const { darkMode } = useFlags();

  return (
    <main className={darkMode ? "dark" : "light"}>
      <Cart newCheckout={showNew} />
      {showNew ? (
        <NewCheckout />
      ) : (
        <Suspense fallback={null}>
          <LegacyCheckout />
        </Suspense>
      )}
    </main>
  );
}
