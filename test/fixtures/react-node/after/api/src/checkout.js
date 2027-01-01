const sum = (items) => items.reduce((all, item) => all + item.price * item.quantity, 0);

async function total(items) {
  return sum(items);
}

module.exports = { total };
