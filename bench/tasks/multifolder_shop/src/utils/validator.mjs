export function assertValidCart(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Cart cannot be empty");
  }
  for (const item of items) {
    if (!item.sku || !Number.isInteger(item.qty) || item.qty <= 0) {
      throw new RangeError(`Invalid qty for sku ${item.sku}`);
    }
    if (typeof item.price !== "number" || item.price < 0) {
      throw new RangeError(`Invalid price for sku ${item.sku}`);
    }
  }
}
