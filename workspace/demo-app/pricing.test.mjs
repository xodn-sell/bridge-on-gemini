import assert from "node:assert/strict";
import { calculateOrderTotal } from "./pricing.mjs";

assert.equal(calculateOrderTotal([{ qty: 2, unitPrice: 1000 }]), 2000);
assert.equal(
  calculateOrderTotal([{ qty: 2, unitPrice: 1000 }], { type: "percent", value: 10 }),
  1800
);
// Edge cases that currently fail:
assert.equal(
  calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "fixed", value: 1000 }),
  0,
  "fixed discount exceeding subtotal should clamp total to 0"
);
assert.equal(
  calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "percent", value: 150 }),
  0,
  "percent discount > 100 should clamp total to 0"
);
console.log("ALL TESTS PASSED");
