export function Cart({ newCheckout }: { newCheckout: boolean }) {
  return <button>{newCheckout ? "Buy now" : "Continue"}</button>;
}
