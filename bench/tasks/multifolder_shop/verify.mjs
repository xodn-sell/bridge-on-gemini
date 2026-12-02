import assert from "node:assert/strict";
import { UserProfile, InventoryService, processCheckout } from "./src/index.mjs";
import { toCents } from "./src/utils/currency.mjs";

const checks = [
  ["toCents rounds floating point accurately (19.99 -> 1999, 1.005 -> 101)", () => {
    assert.equal(toCents(19.99), 1999);
    assert.equal(toCents(1.005), 101);
  }],
  ["standard user checkout without coupon", () => {
    const inv = new InventoryService({ A: 5 });
    const order = processCheckout({ user: new UserProfile("u1", "standard"), items: [{ sku: "A", qty: 2, price: 19.99 }], inventory: inv });
    assert.equal(order.subtotal, 39.98);
    assert.equal(order.discount, 0);
    assert.equal(order.total, 39.98);
    assert.equal(inv.getAvailable("A"), 3);
  }],
  ["VIP user gets 10% discount", () => {
    const inv = new InventoryService({ A: 5 });
    const order = processCheckout({ user: new UserProfile("u2", "vip"), items: [{ sku: "A", qty: 1, price: 100 }], inventory: inv });
    assert.equal(order.discount, 10);
    assert.equal(order.total, 90);
  }],
  ["VIP + percent coupon capped at max 50% of subtotal", () => {
    const inv = new InventoryService({ A: 5 });
    const order = processCheckout({ user: new UserProfile("u2", "vip"), items: [{ sku: "A", qty: 1, price: 100 }], inventory: inv, coupon: { type: "percent", value: 45 } });
    assert.equal(order.discount, 50);
    assert.equal(order.total, 50);
  }],
  ["VIP + fixed coupon also capped at max 50% of subtotal", () => {
    const inv = new InventoryService({ A: 5 });
    const order = processCheckout({ user: new UserProfile("u2", "vip"), items: [{ sku: "A", qty: 1, price: 100 }], inventory: inv, coupon: { type: "fixed", value: 80 } });
    assert.equal(order.discount, 50);
    assert.equal(order.total, 50);
  }],
  ["negative coupon value throws RangeError", () => {
    const inv = new InventoryService({ A: 5 });
    assert.throws(() => processCheckout({ user: new UserProfile("u1"), items: [{ sku: "A", qty: 1, price: 50 }], inventory: inv, coupon: { type: "fixed", value: -10 } }), RangeError);
  }],
  ["atomic inventory rollback when 2nd SKU is out of stock", () => {
    const inv = new InventoryService({ A: 5, B: 1 });
    assert.throws(() => processCheckout({
      user: new UserProfile("u1"),
      items: [{ sku: "A", qty: 3, price: 10 }, { sku: "B", qty: 2, price: 20 }],
      inventory: inv,
    }), /Insufficient stock/);
    assert.equal(inv.getAvailable("A"), 5, "SKU A must be rolled back to 5");
    assert.equal(inv.getAvailable("B"), 1);
  }],
  ["duplicate SKUs in same cart check combined stock atomically", () => {
    const inv = new InventoryService({ A: 3 });
    assert.throws(() => processCheckout({
      user: new UserProfile("u1"),
      items: [{ sku: "A", qty: 2, price: 10 }, { sku: "A", qty: 2, price: 10 }],
      inventory: inv,
    }), /Insufficient stock/);
    assert.equal(inv.getAvailable("A"), 3, "SKU A must remain 3 after rollback");
  }],
  ["inventory rolls back if coupon validation fails after reserve", () => {
    const inv = new InventoryService({ A: 5 });
    assert.throws(() => processCheckout({
      user: new UserProfile("u1"),
      items: [{ sku: "A", qty: 2, price: 10 }],
      inventory: inv,
      coupon: { type: "percent", value: -5 },
    }), RangeError);
    assert.equal(inv.getAvailable("A"), 5);
  }],
  ["itemCount sums quantities across multiple SKUs", () => {
    const inv = new InventoryService({ A: 5, B: 5 });
    const order = processCheckout({
      user: new UserProfile("u1"),
      items: [{ sku: "A", qty: 2, price: 10.5 }, { sku: "B", qty: 3, price: 5.25 }],
      inventory: inv,
    });
    assert.equal(order.itemCount, 5);
    assert.equal(order.total, 36.75);
  }],
];

let passed = 0;
const failures = [];
for (const [name, fn] of checks) {
  try { fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); }
}
console.log(JSON.stringify({ passed, total: checks.length, failures }));
process.exit(failures.length ? 1 : 0);
