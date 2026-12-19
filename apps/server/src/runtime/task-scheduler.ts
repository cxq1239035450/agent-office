/** Reserves a FIFO slot synchronously, before callers perform any asynchronous setup. */
export class TaskScheduler {
  private readonly queues = new Map<string, Promise<void>>();
  reserve(key: string) {
    const previous = this.queues.get(key);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = (previous ?? Promise.resolve()).then(() => done);
    this.queues.set(key, chain);
    let released = false;
    return {
      previous,
      release: () => {
        if (released) return;
        released = true;
        release();
        if (this.queues.get(key) === chain) this.queues.delete(key);
      },
    };
  }
}
