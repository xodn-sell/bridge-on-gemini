import assert from "node:assert/strict";
import { runQuery } from "./engine.mjs";

const users = [
  { id: 1, name: "Alice", dept: "eng", salary: 120, active: true },
  { id: 2, name: "Bob", dept: "eng", salary: 100, active: false },
  { id: 3, name: "Cara", dept: "sales", salary: 90, active: true },
  { id: 4, name: "Dan", dept: "sales", salary: 110, active: true },
  { id: 5, name: "Eve", dept: "eng", salary: 140, active: true },
];

const checks = [
  ["SELECT * returns all rows", () => assert.equal(runQuery(users, "SELECT *").length, 5)],
  ["SELECT specific columns projects only those fields", () => {
    const r = runQuery(users, "SELECT name, dept LIMIT 1");
    assert.deepEqual(r, [{ name: "Alice", dept: "eng" }]);
  }],
  ["WHERE with string equality and numeric >", () => {
    const r = runQuery(users, "SELECT name WHERE dept = 'eng' AND salary > 110");
    assert.deepEqual(r.map((x) => x.name), ["Alice", "Eve"]);
  }],
  ["WHERE with OR and !=", () => {
    const r = runQuery(users, "SELECT name WHERE dept = 'sales' OR salary >= 140");
    assert.deepEqual(r.map((x) => x.name), ["Cara", "Dan", "Eve"]);
  }],
  ["WHERE with boolean literal", () => {
    const r = runQuery(users, "SELECT name WHERE active = false");
    assert.deepEqual(r.map((x) => x.name), ["Bob"]);
  }],
  ["ORDER BY DESC with LIMIT and OFFSET", () => {
    const r = runQuery(users, "SELECT name, salary ORDER BY salary DESC LIMIT 2 OFFSET 1");
    assert.deepEqual(r, [{ name: "Alice", salary: 120 }, { name: "Dan", salary: 110 }]);
  }],
  ["ORDER BY ASC on strings", () => {
    const r = runQuery(users, "SELECT name ORDER BY name ASC LIMIT 2");
    assert.deepEqual(r.map((x) => x.name), ["Alice", "Bob"]);
  }],
  ["Aggregate COUNT(*) with WHERE", () => {
    const r = runQuery(users, "SELECT COUNT(*) WHERE dept = 'eng' AND active = true");
    assert.deepEqual(r, [{ "COUNT(*)": 2 }]);
  }],
  ["Aggregate SUM and AVG", () => {
    const r = runQuery(users, "SELECT SUM(salary), AVG(salary) WHERE dept = 'sales'");
    assert.deepEqual(r, [{ "SUM(salary)": 200, "AVG(salary)": 100 }]);
  }],
  ["Empty WHERE match returns empty array (or COUNT 0)", () => {
    assert.deepEqual(runQuery(users, "SELECT name WHERE salary > 999"), []);
    assert.deepEqual(runQuery(users, "SELECT COUNT(*) WHERE salary > 999"), [{ "COUNT(*)": 0 }]);
  }],
];

let passed = 0;
const failures = [];
for (const [name, fn] of checks) {
  try { fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); }
}
console.log(JSON.stringify({ passed, total: checks.length, failures }));
process.exit(failures.length ? 1 : 0);
