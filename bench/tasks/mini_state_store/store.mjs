// Reactive state store with intentional bugs: missing batching, missing undo/redo, broken unsubscribe
export function createStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();

  return {
    getState() {
      return state;
    },
    setState(updater) {
      const patch = typeof updater === "function" ? updater(state) : updater;
      state = { ...state, ...patch };
      for (const fn of listeners) fn(state);
    },
    subscribe(fn) {
      listeners.add(fn);
      // BUG: does not return unsubscribe function
    },
  };
}
