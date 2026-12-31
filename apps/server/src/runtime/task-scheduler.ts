/** Reserves a FIFO slot synchronously, before callers perform any asynchronous setup. */
export class TaskScheduler {
  private readonly queues = new Map<string, Promise<void>>();
  reserve(key: string) {
    const previous = this.queues.get(key);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A queued caller can fail during setup before it awaits the preceding
    // slot. Its release must not make a still-busy key appear available.
    let ready = !previous;
    let released = false;
    const cleanup = () => {
      if (ready && released && this.queues.get(key) === chain)
        this.queues.delete(key);
    };
    const chain: Promise<void> = previous
      ? previous.then(() => {
          ready = true;
          cleanup();
          return done;
        })
      : done;
    this.queues.set(key, chain);
    return {
      previous,
      release: () => {
        if (released) return;
        released = true;
        release();
        cleanup();
      },
    };
  }
}

/** Default number of delegated worker runs a room executes at once. */
export const DEFAULT_ROOM_WORKER_LIMIT = 4;

/** Read-only questions between colleagues a room answers at once, apart from its worker slots. */
export const ROOM_CONSULT_LIMIT = 2;

/** Reads `AGENT_OFFICE_MAX_PARALLEL_WORKERS` (1-32), falling back to the default. */
export function roomWorkerLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AGENT_OFFICE_MAX_PARALLEL_WORKERS);
  return Number.isInteger(value) && value >= 1
    ? Math.min(32, value)
    : DEFAULT_ROOM_WORKER_LIMIT;
}

/** FIFO counting semaphore per key; waiters are served in arrival order. */
export class RoomSlots {
  private readonly used = new Map<string, number>();
  private readonly limits = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();

  active(key: string): number {
    return this.used.get(key) ?? 0;
  }

  waiting(key: string): number {
    return this.waiters.get(key)?.length ?? 0;
  }

  tryAcquire(key: string, limit: number): (() => void) | undefined {
    this.limits.set(key, limit);
    if (this.active(key) >= limit || this.waiting(key) > 0) return undefined;
    this.used.set(key, this.active(key) + 1);
    return this.releaser(key);
  }

  acquire(key: string, limit: number): Promise<() => void> {
    const now = this.tryAcquire(key, limit);
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      const queue = this.waiters.get(key) ?? [];
      queue.push(() => resolve(this.releaser(key)));
      this.waiters.set(key, queue);
    });
  }

  private releaser(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = Math.max(0, this.active(key) - 1);
      if (left) this.used.set(key, left);
      else this.used.delete(key);
      this.drain(key);
    };
  }

  private drain(key: string): void {
    const queue = this.waiters.get(key);
    const limit = this.limits.get(key) ?? 1;
    while (queue?.length && this.active(key) < limit) {
      this.used.set(key, this.active(key) + 1);
      queue.shift()!();
    }
    if (!queue?.length) this.waiters.delete(key);
  }
}
