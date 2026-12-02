import assert from "node:assert/strict";
import { parseLogLines } from "./parser.mjs";
import { percentile, aggregateByRoute } from "./aggregator.mjs";
import { buildLogReport } from "./report.mjs";

const sample = [
  "# comment line",
  "2026-12-01T10:00:00Z | INFO | /api/items | 9ms | 200",
  "2026-12-01T10:00:01Z | INFO | /api/items | 100ms | 200",
  "2026-12-01T10:00:02Z | INFO | /api/items | 20ms | 200",
  "2026-12-01T10:00:03Z | ERROR | /api/items | 50ms | 500",
  "2026-12-01T10:00:04Z | ERROR | /api/items | 80ms | 503",
  "bad-date | INFO | /api/items | 10ms | 200",
  "2026-12-01T10:00:05Z | INFO | /api/items | nope | 200",
  "2026-12-01T10:00:06Z | WARN | /api/auth | 15ms | 401",
  "2026-12-01T10:00:07Z | INFO | /api/auth | 5ms | 200",
].join("\n");

const checks = [
  ["skips invalid timestamp and NaN latency", () => assert.equal(parseLogLines(sample).length, 7)],
  ["numeric sort in percentile (100 > 20 > 9)", () => assert.equal(percentile([9, 100, 20, 50, 80], 95), 100)],
  ["percentile on empty array is 0", () => assert.equal(percentile([], 95), 0)],
  ["status === 500 counted as error", () => {
    const r = buildLogReport(sample);
    const items = r.routes.find((x) => x.route === "/api/items");
    assert.equal(items.errors, 2);
  }],
  ["status 401 is NOT counted as 5xx error", () => {
    const r = buildLogReport(sample);
    const auth = r.routes.find((x) => x.route === "/api/auth");
    assert.equal(auth.errors, 0);
  }],
  ["route errorRate rounded to 4 decimals", () => {
    const r = buildLogReport(sample);
    const items = r.routes.find((x) => x.route === "/api/items");
    assert.equal(items.errorRate, 0.4);
  }],
  ["overall errorRate rounded to 4 decimals", () => {
    const r = buildLogReport(sample);
    assert.equal(r.errorRate, Number((2 / 7).toFixed(4)));
  }],
  ["empty log yields errorRate 0", () => {
    const r = buildLogReport("");
    assert.equal(r.totalRequests, 0);
    assert.equal(r.errorRate, 0);
  }],
  ["p95Ms for /api/auth is 15", () => {
    const r = buildLogReport(sample);
    const auth = r.routes.find((x) => x.route === "/api/auth");
    assert.equal(auth.p95Ms, 15);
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
