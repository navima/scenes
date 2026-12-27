/** Many readers or one exclusive section. Waiting exclusive sections block new readers. */
export class Gate {
  private readers = 0;
  private closed: Promise<void> | null = null;
  private onIdle: (() => void) | null = null;

  async shared<T>(work: () => Promise<T>): Promise<T> {
    while (this.closed) await this.closed;
    this.readers++;
    try {
      return await work();
    } finally {
      if (--this.readers === 0) this.onIdle?.();
    }
  }

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    while (this.closed) await this.closed;
    let reopen!: () => void;
    this.closed = new Promise((resolve) => (reopen = resolve));
    try {
      if (this.readers > 0) await new Promise<void>((resolve) => (this.onIdle = resolve));
      return await work();
    } finally {
      this.onIdle = null;
      this.closed = null;
      reopen();
    }
  }
}

/** Runs tasks one at a time, in order. A failure does not affect later tasks. */
export class Queue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
