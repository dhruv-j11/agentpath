import { setTimeout as delay } from "node:timers/promises";
import { errors } from "playwright";

export class Deadline {
  readonly #end: number;

  constructor(timeoutMs: number, readonly signal: AbortSignal) {
    this.#end = performance.now() + timeoutMs;
  }

  remaining(): number {
    this.signal.throwIfAborted();
    const remaining = Math.ceil(this.#end - performance.now());
    if (remaining <= 0) throw new errors.TimeoutError("AgentPath operation deadline elapsed");
    return remaining;
  }

  async observe<T>(operation: () => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = this.remaining();
    const timeout = delay(timeoutMs, undefined, {
      signal: AbortSignal.any([controller.signal, this.signal]),
    }).then(() => {
      throw new errors.TimeoutError("AgentPath observation deadline elapsed");
    });
    try {
      // Start the operation inside a promise: if it throws before returning one (for example a deadline read in its
      // arguments), the race still owns the timeout, so aborting the timeout below never becomes an unhandled rejection.
      return await Promise.race([new Promise<T>((resolve) => resolve(operation())), timeout]);
    } finally {
      controller.abort();
    }
  }

  async pause(): Promise<boolean> {
    const remaining = this.#end - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(50, remaining), undefined, { signal: this.signal });
    return performance.now() < this.#end;
  }
}
