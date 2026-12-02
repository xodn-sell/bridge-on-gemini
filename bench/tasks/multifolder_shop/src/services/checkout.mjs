import { assertValidCart } from "../utils/validator.mjs";
import { toCents, fromCents } from "../utils/currency.mjs";
import { computeDiscountCents } from "./discount.mjs";
import { createOrderRecord } from "../models/order.mjs";

// BUG: reserves items one by one without rolling back earlier reservations if a later SKU fails stock check!
export function processCheckout({ user, items, inventory, coupon = null }) {
  assertValidCart(items);

  for (const item of items) {
    inventory.reserve(item.sku, item.qty);
  }

  let subtotalCents = 0;
  for (const item of items) {
    subtotalCents += toCents(item.price) * item.qty;
  }

  const discountCents = computeDiscountCents(subtotalCents, user, coupon);
  const totalCents = Math.max(0, subtotalCents - discountCents);

  return createOrderRecord({
    userId: user.id,
    items,
    subtotal: fromCents(subtotalCents),
    discount: fromCents(discountCents),
    total: fromCents(totalCents),
  });
}
