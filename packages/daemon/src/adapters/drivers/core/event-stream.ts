import {
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
} from '@agent-delegate/contracts';

const MAX_JSON_SANITIZE_DEPTH = 64;

/**
 * Recursively strips `undefined` object properties, converts non-finite numbers to `null`,
 * breaks circular references safely, and produces a lossless plain-JSON value suitable for
 * `EventEnvelopeSchema` (`isJsonSerializableValue`) and `PermissionRequestsRepository.create`.
 */
export function sanitizePlainJson(value: unknown): unknown {
  const activeAncestors = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || typeof node === 'boolean' || typeof node === 'string') {
      return node;
    }
    if (typeof node === 'number') {
      return Number.isFinite(node) ? node : null;
    }
    if (typeof node === 'bigint') {
      return node.toString();
    }
    if (
      node === undefined ||
      typeof node === 'symbol' ||
      typeof node === 'function'
    ) {
      return undefined;
    }
    if (depth >= MAX_JSON_SANITIZE_DEPTH) {
      return '[MaxDepth]';
    }
    try {
      if (node instanceof Date) {
        return Number.isNaN(node.getTime()) ? null : node.toISOString();
      }
      if (node instanceof Uint8Array) {
        return Buffer.from(node).toString('base64');
      }
    } catch {
      return null;
    }

    if (typeof node === 'object') {
      if (activeAncestors.has(node)) {
        return '[Circular]';
      }
      activeAncestors.add(node);
      try {
        let isArr = false;
        try {
          isArr = Array.isArray(node);
        } catch {
          return null;
        }
        if (isArr) {
          let len: number;
          try {
            len = (node as unknown[]).length;
          } catch {
            return null;
          }
          const out: unknown[] = [];
          for (let i = 0; i < len; i += 1) {
            let rawElem: unknown;
            try {
              rawElem = (node as unknown[])[i];
            } catch {
              rawElem = null;
            }
            const elem = walk(rawElem, depth + 1);
            out.push(elem === undefined ? null : elem);
          }
          return out;
        }

        let keys: string[];
        try {
          keys = Object.keys(node as Record<string, unknown>);
        } catch {
          return null;
        }
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k === '__proto__' || k === 'toJSON') {
            continue;
          }
          let rawVal: unknown;
          try {
            rawVal = (node as Record<string, unknown>)[k];
          } catch {
            continue;
          }
          const sanitized = walk(rawVal, depth + 1);
          if (sanitized !== undefined) {
            Object.defineProperty(out, k, {
              value: sanitized,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        return out;
      } finally {
        activeAncestors.delete(node);
      }
    }

    return null;
  };

  return walk(value, 0);
}

/**
 * Shallowly or recursively strips keys with `undefined` values from an object so optional
 * properties are omitted rather than serialized as `{ key: undefined }` (M1 Advisory #2).
 */
export function stripUndefinedKeys<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const sanitized = sanitizePlainJson(obj);
  if (typeof sanitized === 'object' && sanitized !== null && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}

/**
 * Strips `undefined` optional keys and validates a `CanonicalAgentEvent` against
 * `CanonicalAgentEventSchema` so it is guaranteed compatible with `EventEnvelopeSchema`.
 */
export function createCanonicalEvent<T extends CanonicalAgentEvent>(event: T): T {
  const cleaned = stripUndefinedKeys(event as unknown as Record<string, unknown>);
  return CanonicalAgentEventSchema.parse(cleaned) as T;
}

interface PendingWaiter<T> {
  readonly resolve: (result: IteratorResult<T>) => void;
  readonly reject: (err: unknown) => void;
}

/**
 * Single-consumer bounded/unbounded async push queue implementing `AsyncIterable<T>`
 * for streaming `CanonicalAgentEvent` frames from CLI drivers.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: PendingWaiter<T>[] = [];
  private closed = false;
  private terminalError: unknown = undefined;
  private hasError = false;
  private iteratorCreated = false;

  get isClosed(): boolean {
    return this.closed;
  }

  push(item: T): boolean {
    if (this.closed) {
      return false;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ value: item, done: false });
      return true;
    }
    this.buffer.push(item);
    return true;
  }

  complete(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.waiters.length > 0) {
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift()!;
        waiter.reject(error);
      }
      return;
    }

    this.hasError = true;
    this.terminalError = error;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.iteratorCreated) {
      throw new Error('AsyncEventQueue supports a single async iterator consumer.');
    }
    this.iteratorCreated = true;

    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          const item = this.buffer.shift()!;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.hasError) {
          const err = this.terminalError;
          this.hasError = false;
          this.terminalError = undefined;
          return Promise.reject(err);
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.buffer.length = 0;
        this.hasError = false;
        this.terminalError = undefined;
        this.complete();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}
