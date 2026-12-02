// Starter stub: implement AsyncTaskQueue with concurrency limit, retry, and AbortSignal
export class AsyncTaskQueue {
  constructor(options = {}) {
    this.concurrency = options.concurrency ?? 2;
    this.retries = options.retries ?? 0;
    this.retryDelayMs = options.retryDelayMs ?? 10;
  }

  add(taskFn, options = {}) {
    throw new Error("Not implemented");
  }

  stats() {
    throw new Error("Not implemented");
  }
}
