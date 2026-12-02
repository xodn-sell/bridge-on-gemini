import assert from "node:assert/strict";
import { AsyncTaskQueue } from "./queue.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [
  ["invalid concurrency throws RangeError", async () => {
    assert.throws(() => new AsyncTaskQueue({ concurrency: 0 }), RangeError);
  }],
  ["runs basic task and resolves value", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2 });
    const val = await q.add(async () => 42);
    assert.equal(val, 42);
  }],
  ["respects max concurrency limit", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2 });
    let active = 0;
    let peak = 0;
    const makeTask = (v) => async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(30);
      active--;
      return v;
    };
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => q.add(makeTask(n))));
    assert.deepEqual(results, [1, 2, 3, 4, 5]);
    assert.equal(peak, 2);
  }],
  ["FIFO execution start order", async () => {
    const q = new AsyncTaskQueue({ concurrency: 1 });
    const order = [];
    await Promise.all([1, 2, 3].map((n) => q.add(async () => { order.push(n); await sleep(10); })));
    assert.deepEqual(order, [1, 2, 3]);
  }],
  ["retries failing task up to retries count then succeeds", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2, retries: 2, retryDelayMs: 5 });
    let attempts = 0;
    const res = await q.add(async () => {
      attempts++;
      if (attempts < 3) throw new Error("transient");
      return "ok";
    });
    assert.equal(res, "ok");
    assert.equal(attempts, 3);
  }],
  ["rejects after exhausting retries", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2, retries: 1, retryDelayMs: 5 });
    let attempts = 0;
    await assert.rejects(async () => {
      await q.add(async () => { attempts++; throw new Error("boom"); });
    }, /boom/);
    assert.equal(attempts, 2);
  }],
  ["per-task retries override overrides default", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2, retries: 0, retryDelayMs: 5 });
    let attempts = 0;
    const res = await q.add(async () => {
      attempts++;
      if (attempts === 1) throw new Error("once");
      return "recovered";
    }, { retries: 1 });
    assert.equal(res, "recovered");
  }],
  ["pre-aborted signal rejects immediately without running task", async () => {
    const q = new AsyncTaskQueue({ concurrency: 1 });
    const ac = new AbortController();
    ac.abort();
    let ran = false;
    await assert.rejects(async () => {
      await q.add(async () => { ran = true; }, { signal: ac.signal });
    });
    assert.equal(ran, false);
  }],
  ["queued task aborted before start does not execute", async () => {
    const q = new AsyncTaskQueue({ concurrency: 1 });
    const ac = new AbortController();
    let secondRan = false;
    const p1 = q.add(async () => { await sleep(40); return 1; });
    const p2 = q.add(async () => { secondRan = true; return 2; }, { signal: ac.signal });
    const p2Check = assert.rejects(p2);
    ac.abort();
    assert.equal(await p1, 1);
    await p2Check;
    assert.equal(secondRan, false);
  }],
  ["stats reports completed, failed, active, pending", async () => {
    const q = new AsyncTaskQueue({ concurrency: 2, retries: 0 });
    await q.add(async () => "a");
    await q.add(async () => { throw new Error("fail"); }).catch(() => {});
    const s = q.stats();
    assert.equal(s.completed, 1);
    assert.equal(s.failed, 1);
    assert.equal(s.active, 0);
    assert.equal(s.pending, 0);
  }],
];

let passed = 0;
const failures = [];
for (const [name, fn] of checks) {
  try {
    await fn();
    passed++;
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
  }
}
console.log(JSON.stringify({ passed, total: checks.length, failures }));
process.exit(failures.length ? 1 : 0);
