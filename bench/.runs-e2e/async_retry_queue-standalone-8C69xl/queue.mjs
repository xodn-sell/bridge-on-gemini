function getAbortReason(signal) {
  if (signal && signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AsyncTaskQueue {
  constructor({ concurrency = 2, retries = 0, retryDelayMs = 10 } = {}) {
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
      throw new RangeError("concurrency must be a positive integer");
    }

    this.concurrency = concurrency;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;

    this._queue = [];
    this._active = 0;
    this._completed = 0;
    this._failed = 0;
  }

  add(taskFn, { retries, signal } = {}) {
    if (signal?.aborted) {
      this._failed += 1;
      return Promise.reject(getAbortReason(signal));
    }

    const taskRetries = retries ?? this.retries;

    return new Promise((resolve, reject) => {
      const entry = {
        taskFn,
        retries: taskRetries,
        signal,
        resolve,
        reject,
        onAbort: null,
      };

      if (signal) {
        entry.onAbort = () => {
          const idx = this._queue.indexOf(entry);
          if (idx !== -1) {
            this._queue.splice(idx, 1);
            this._failed += 1;
            reject(getAbortReason(signal));
          }
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      this._queue.push(entry);
      this._drain();
    });
  }

  _drain() {
    while (this._active < this.concurrency && this._queue.length > 0) {
      const entry = this._queue.shift();
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
        entry.onAbort = null;
      }
      if (entry.signal?.aborted) {
        this._failed += 1;
        entry.reject(getAbortReason(entry.signal));
        continue;
      }
      this._active += 1;
      this._runTask(entry);
    }
  }

  async _runTask(entry) {
    let settledValue;
    let settledError;
    let succeeded = false;
    let attempt = 0;

    while (true) {
      try {
        settledValue = await entry.taskFn();
        succeeded = true;
        break;
      } catch (err) {
        if (attempt >= entry.retries) {
          settledError = err;
          break;
        }
        attempt += 1;
        await delay(this.retryDelayMs);
      }
    }

    this._active -= 1;
    if (succeeded) {
      this._completed += 1;
    } else {
      this._failed += 1;
    }

    this._drain();

    if (succeeded) {
      entry.resolve(settledValue);
    } else {
      entry.reject(settledError);
    }
  }

  stats() {
    return {
      completed: this._completed,
      failed: this._failed,
      active: this._active,
      pending: this._queue.length,
    };
  }
}
