// Starter stub: implement TTLLRUCache
export class TTLLRUCache {
  constructor(capacity = 100, nowFn = () => Date.now()) {
    this.capacity = capacity;
    this.nowFn = nowFn;
  }
  get(key) {
    throw new Error("Not implemented");
  }
  set(key, value, ttlMs = 0) {
    throw new Error("Not implemented");
  }
  has(key) {
    throw new Error("Not implemented");
  }
  purgeExpired() {
    throw new Error("Not implemented");
  }
  stats() {
    throw new Error("Not implemented");
  }
}
