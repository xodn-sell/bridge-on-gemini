// Simple pricing engine with two intentional edge-case bugs for bridge verification
export function calculateOrderTotal(items, coupon = null) {
  if (!Array.isArray(items)) {
    throw new TypeError("items must be an array");
  }
  let subtotal = 0;
  for (const item of items) {
    if (item.qty < 0 || item.unitPrice < 0) {
      throw new RangeError("qty and unitPrice must be non-negative");
    }
    subtotal += item.qty * item.unitPrice;
  }

  let discount = 0;
  if (coupon) {
    if (coupon.type === "percent") {
      // BUG 1: does not clamp percent > 100 and does not handle subtotal === 0 cleanly
      discount = Math.round(subtotal * (coupon.value / 100));
    } else if (coupon.type === "fixed") {
      // BUG 2: fixed discount can make total negative instead of clamping to 0
      discount = coupon.value;
    }
  }

  return subtotal - discount;
}
