const { isEnabled } = require("./flags");
const { legacyTotal } = require("./legacyTotal");

const sum = (items) => items.reduce((all, item) => all + item.price * item.quantity, 0);

async function total(items) {
  if (await isEnabled("new-checkout")) {
    return sum(items);
  }
  return legacyTotal(items);
}

module.exports = { total };
