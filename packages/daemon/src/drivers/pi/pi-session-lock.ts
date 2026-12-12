/**
 * FIFO per-key mutual exclusion for Pi turns that share one canonical session path (R4).
 * Waiting is abortable; the holder releases explicitly.
 */
export class PiSessionLock {
  private readonly held = new Map<string, Array<{ grant: () => void }>>();

  isHeld(key: string): boolean {
    return this.held.has(key);
  }

  queued(key: string): number {
    return this.held.get(key)?.length ?? 0;
  }

  /** Synchronous fast path: the slot when it is free right now, otherwise `null` (caller queues). */
  tryAcquire(key: string): (() => void) | null {
    if (this.held.has(key)) {
      return null;
    }
    this.held.set(key, []);
    return this.makeRelease(key);
  }

  acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) {
      return Promise.reject(new Error('aborted while waiting for the session slot'));
    }
    const queue = this.held.get(key);
    if (queue === undefined) {
      this.held.set(key, []);
      return Promise.resolve(this.makeRelease(key));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        grant: (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.makeRelease(key));
        },
      };
      const onAbort = (): void => {
        const q = this.held.get(key);
        if (q !== undefined) {
          const i = q.indexOf(waiter);
          if (i >= 0) {
            q.splice(i, 1);
          }
        }
        reject(new Error('aborted while waiting for the session slot'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  }

  private makeRelease(key: string): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const q = this.held.get(key);
      if (q === undefined) {
        return;
      }
      const next = q.shift();
      if (next === undefined) {
        this.held.delete(key);
      } else {
        next.grant();
      }
    };
  }
}
