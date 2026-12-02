export function createOrderRecord({ userId, items, subtotal, discount, total }) {
  return {
    userId,
    itemCount: items.reduce((acc, i) => acc + i.qty, 0),
    subtotal,
    discount,
    total,
    status: "CONFIRMED",
  };
}
