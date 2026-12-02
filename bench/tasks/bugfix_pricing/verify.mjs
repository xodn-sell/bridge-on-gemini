import assert from "node:assert/strict";
import { calculateOrderTotal } from "./pricing.mjs";

const checks = [
  ["basic subtotal", () => assert.equal(calculateOrderTotal([{ qty: 2, unitPrice: 1000 }]), 2000)],
  ["empty items", () => assert.equal(calculateOrderTotal([]), 0)],
  ["percent 10%", () => assert.equal(calculateOrderTotal([{ qty: 2, unitPrice: 1000 }], { type: "percent", value: 10 }), 1800)],
  ["percent > 100 clamps to 0", () => assert.equal(calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "percent", value: 150 }), 0)],
  ["fixed > subtotal clamps to 0", () => assert.equal(calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "fixed", value: 1000 }), 0)],
  ["negative coupon value throws RangeError", () => assert.throws(() => calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "fixed", value: -10 }), RangeError)],
  ["unknown coupon type throws TypeError", () => assert.throws(() => calculateOrderTotal([{ qty: 1, unitPrice: 500 }], { type: "bogo", value: 10 }), TypeError)],
  ["percent rounding stays non-negative on 0 subtotal", () => assert.equal(calculateOrderTotal([], { type: "percent", value: 50 }), 0)],
];

let passed = 0;
const failures = [];
for (const [name, fn] of checks) {
  try {
    fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
  }
}
console.log(JSON.stringify({ passed, total: checks.length, failures }));
process.exit(failures.length ? 1 : 0);
