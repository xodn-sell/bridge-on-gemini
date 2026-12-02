// Discount service with intentional bug: VIP 10% and coupon percent are added raw without capping total discount <= 50%
export function computeDiscountCents(subtotalCents, user, coupon = null) {
  let pct = 0;
  if (user && user.isVip()) {
    pct += 10;
  }
  if (coupon && coupon.type === "percent") {
    pct += coupon.value;
  }
  let discount = Math.round(subtotalCents * (pct / 100));
  if (coupon && coupon.type === "fixed") {
    discount += Math.round(coupon.value * 100);
  }
  // BUG: does not cap total discount at 50% of subtotal (and does not clamp negative/over-subtotal)
  return discount;
}
