function legacyTotal(items) {
  return items.reduce((all, item) => all + item.price * item.quantity, 1);
}

module.exports = { legacyTotal };
