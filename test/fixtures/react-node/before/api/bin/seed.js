const { isEnabled } = require("../src/flags");

async function seed() {
  const orders = [{ id: 1, total: 10 }];
  if (await isEnabled("new-checkout")) orders.push({ id: 2, total: 20, express: true });
  console.log(JSON.stringify(orders));
}

seed();
