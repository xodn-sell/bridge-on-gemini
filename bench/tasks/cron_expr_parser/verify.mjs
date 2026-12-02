import assert from "node:assert/strict";
import { parseCron, matchesCron } from "./cron.mjs";

const checks = [
  ["invalid field count throws Error", () => assert.throws(() => parseCron("* * * *"))],
  ["out-of-range value throws RangeError", () => assert.throws(() => parseCron("60 * * * *"), RangeError)],
  ["invalid step <= 0 throws RangeError", () => assert.throws(() => parseCron("*/0 * * * *"), RangeError)],
  ["wildcard matches any minute/hour", () => {
    const parsed = parseCron("* * * * *");
    assert.equal(parsed.minute.length, 60);
    assert.equal(parsed.hour.length, 24);
  }],
  ["step expression */15 parses 0,15,30,45", () => {
    assert.deepEqual(parseCron("*/15 * * * *").minute, [0, 15, 30, 45]);
  }],
  ["range with step 1-10/3 parses 1,4,7,10", () => {
    assert.deepEqual(parseCron("1-10/3 * * * *").minute, [1, 4, 7, 10]);
  }],
  ["comma list deduplicates and sorts", () => {
    assert.deepEqual(parseCron("30,5,30,10 * * * *").minute, [5, 10, 30]);
  }],
  ["dayOfWeek maps 7 to 0 (Sunday)", () => {
    assert.deepEqual(parseCron("0 9 * * 7").dayOfWeek, [0]);
  }],
  ["matchesCron uses UTC date components accurately", () => {
    const d = new Date("2026-12-02T09:30:00Z"); // Wed (day 3)
    assert.equal(matchesCron("30 9 2 12 3", d), true);
    assert.equal(matchesCron("31 9 2 12 3", d), false);
  }],
  ["matchesCron handles weekday range 1-5", () => {
    const wed = new Date("2026-12-02T08:00:00Z");
    const sun = new Date("2026-12-06T08:00:00Z");
    assert.equal(matchesCron("0 8 * * 1-5", wed), true);
    assert.equal(matchesCron("0 8 * * 1-5", sun), false);
  }],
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
