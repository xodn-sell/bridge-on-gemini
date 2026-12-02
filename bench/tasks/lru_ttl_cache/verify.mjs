import assert from "node:assert/strict";
import { TTLLRUCache } from "./cache.mjs";

let now = 1000;
const clock = () => now;

const checks = [
  ["invalid capacity throws RangeError", () => assert.throws(() => new TTLLRUCache(0, clock), RangeError)],
  ["basic set/get", () => {
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1);
    assert.equal(c.get("a"), 1);
  }],
  ["LRU eviction order", () => {
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1);
    c.set("b", 2);
    c.get("a"); // refresh a
    c.set("c", 3); // should evict b
    assert.equal(c.get("b"), undefined);
    assert.equal(c.get("a"), 1);
    assert.equal(c.get("c"), 3);
  }],
  ["update existing key refreshes recency without evicting", () => {
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1);
    c.set("b", 2);
    c.set("a", 10);
    c.set("c", 3); // should evict b
    assert.equal(c.get("a"), 10);
    assert.equal(c.get("b"), undefined);
  }],
  ["TTL expiration on get", () => {
    now = 1000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1, 500);
    now = 1499;
    assert.equal(c.get("a"), 1);
    now = 1500;
    assert.equal(c.get("a"), undefined);
  }],
  ["TTL expiration on has", () => {
    now = 2000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1, 100);
    assert.equal(c.has("a"), true);
    now = 2100;
    assert.equal(c.has("a"), false);
  }],
  ["ttlMs <= 0 means no expiration", () => {
    now = 3000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 42, 0);
    now = 99999999;
    assert.equal(c.get("a"), 42);
  }],
  ["purgeExpired returns removed count and frees capacity", () => {
    now = 4000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1, 50);
    c.set("b", 2, 200);
    now = 4100;
    assert.equal(c.purgeExpired(), 1);
    assert.equal(c.stats().size, 1);
  }],
  ["expired entries evicted before live entries on capacity full", () => {
    now = 5000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1, 100);
    c.set("b", 2, 500);
    now = 5200; // a is expired
    c.set("c", 3, 500); // should drop expired a, keep b
    assert.equal(c.get("b"), 2);
    assert.equal(c.get("c"), 3);
  }],
  ["stats tracks hits, misses, size", () => {
    now = 6000;
    const c = new TTLLRUCache(2, clock);
    c.set("a", 1, 100);
    c.get("a"); // hit
    c.get("missing"); // miss
    now = 6200;
    c.get("a"); // expired -> miss
    const s = c.stats();
    assert.equal(s.hits, 1);
    assert.equal(s.misses, 2);
    assert.equal(s.size, 0);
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
