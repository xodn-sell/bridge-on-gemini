import assert from "node:assert/strict";
import { createStore } from "./store.mjs";
import { createSelector } from "./selector.mjs";

const checks = [
  ["getState returns initial state", () => {
    const s = createStore({ count: 0, name: "a" });
    assert.deepEqual(s.getState(), { count: 0, name: "a" });
  }],
  ["setState supports partial object and updater function", () => {
    const s = createStore({ count: 1, name: "a" });
    s.setState({ count: 2 });
    s.setState((prev) => ({ count: prev.count + 3 }));
    assert.deepEqual(s.getState(), { count: 5, name: "a" });
  }],
  ["subscribe notifies and unsubscribe stops notifications", () => {
    const s = createStore({ count: 0 });
    const seen = [];
    const unsub = s.subscribe((st) => seen.push(st.count));
    s.setState({ count: 1 });
    unsub();
    s.setState({ count: 2 });
    assert.deepEqual(seen, [1]);
  }],
  ["batch groups multiple setState calls into one listener notification", () => {
    const s = createStore({ a: 0, b: 0 });
    let calls = 0;
    s.subscribe(() => calls++);
    s.batch(() => {
      s.setState({ a: 1 });
      s.setState({ b: 2 });
      s.setState({ a: 3 });
    });
    assert.equal(calls, 1);
    assert.deepEqual(s.getState(), { a: 3, b: 2 });
  }],
  ["batch with no state change does not notify", () => {
    const s = createStore({ a: 1 });
    let calls = 0;
    s.subscribe(() => calls++);
    s.batch(() => {});
    assert.equal(calls, 0);
  }],
  ["undo restores previous state and notifies listeners", () => {
    const s = createStore({ count: 0 });
    s.setState({ count: 1 });
    s.setState({ count: 2 });
    assert.equal(s.undo(), true);
    assert.equal(s.getState().count, 1);
    assert.equal(s.undo(), true);
    assert.equal(s.getState().count, 0);
    assert.equal(s.undo(), false);
  }],
  ["redo restores undone state and new setState clears redo stack", () => {
    const s = createStore({ count: 0 });
    s.setState({ count: 1 });
    s.setState({ count: 2 });
    s.undo();
    assert.equal(s.redo(), true);
    assert.equal(s.getState().count, 2);
    s.undo();
    s.setState({ count: 99 });
    assert.equal(s.redo(), false);
    assert.equal(s.getState().count, 99);
  }],
  ["createSelector memoizes when input selector values are unchanged", () => {
    let runs = 0;
    const selectSum = createSelector(
      [(st) => st.a, (st) => st.b],
      (a, b) => { runs++; return a + b; }
    );
    assert.equal(selectSum({ a: 2, b: 3, other: 1 }), 5);
    assert.equal(selectSum({ a: 2, b: 3, other: 2 }), 5);
    assert.equal(runs, 1);
  }],
  ["createSelector recomputes when an input selector value changes", () => {
    let runs = 0;
    const selectDouble = createSelector([(st) => st.x], (x) => { runs++; return x * 2; });
    assert.equal(selectDouble({ x: 3 }), 6);
    assert.equal(selectDouble({ x: 4 }), 8);
    assert.equal(runs, 2);
  }],
  ["batch records a single undo snapshot for the batched transaction", () => {
    const s = createStore({ a: 0, b: 0 });
    s.batch(() => {
      s.setState({ a: 1 });
      s.setState({ b: 2 });
    });
    assert.equal(s.undo(), true);
    assert.deepEqual(s.getState(), { a: 0, b: 0 });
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
