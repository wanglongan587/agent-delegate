import crypto from 'node:crypto';
import fs from 'node:fs';

const DEFAULT_SESSION_POOL_IDLE_TTL_MS = 5 * 60_000;

export interface PooledSessionProcess {
  readonly fingerprint: string;
  readonly processRunId: string;
  readonly pid: number | null;
  readonly logPath: string | null;
  readonly stderrPath: string | null;
  isAlive(): boolean;
  close(): Promise<void>;
}

interface PoolSlot<T extends PooledSessionProcess> {
  entry: T;
  inUse: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Deterministic SHA-256 fingerprint helper for persistent process reuse compatibility.
 * Includes selected config file contents when paths are provided so rewriting sandbox
 * configs (e.g. changing MCP token, trust mode, or system prompt) cleanly invalidates
 * and recycles the pooled process instead of running with stale startup config.
 */
export function computeSessionProcessFingerprint(input: {
  readonly parts: Readonly<Record<string, unknown>>;
  readonly configFilePaths?: readonly (string | undefined)[];
}): string {
  const hash = crypto.createHash('sha256');
  const keys = Object.keys(input.parts).sort();
  for (const key of keys) {
    hash.update(key);
    hash.update('=');
    hash.update(JSON.stringify(input.parts[key] ?? null));
    hash.update('\0');
  }
  if (input.configFilePaths !== undefined) {
    for (const filePath of input.configFilePaths) {
      hash.update('file:');
      hash.update(filePath ?? '');
      hash.update(':');
      if (filePath !== undefined && filePath.length > 0) {
        try {
          hash.update(fs.readFileSync(filePath));
        } catch {
          hash.update('<missing>');
        }
      }
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/**
 * Session-scoped persistent CLI process pool (ADR 0003).
 *
 * Keeps warm CLI processes alive across consecutive turns for the same `sessionId`
 * when startup configuration matches, evicts immediately on crash/abort/failure or
 * config drift, and reaps idle processes via an `unref()`'d TTL timer so background
 * pools never pin the Node event loop.
 */
export class SessionProcessPool<T extends PooledSessionProcess> {
  private readonly slots = new Map<string, PoolSlot<T>>();
  private readonly idleTtlMs: number;
  private disposed = false;

  constructor(options?: { readonly idleTtlMs?: number }) {
    this.idleTtlMs =
      options?.idleTtlMs !== undefined &&
      Number.isFinite(options.idleTtlMs) &&
      options.idleTtlMs >= 0
        ? Math.trunc(options.idleTtlMs)
        : DEFAULT_SESSION_POOL_IDLE_TTL_MS;
  }

  get size(): number {
    return this.slots.size;
  }

  has(sessionId: string): boolean {
    return this.slots.has(sessionId);
  }

  peek(sessionId: string): T | undefined {
    return this.slots.get(sessionId)?.entry;
  }

  /**
   * Attempts to acquire an idle, alive, fingerprint-compatible process for `sessionId`.
   * - If the existing slot is busy (`inUse`), returns `null` (caller runs isolated).
   * - If the existing slot is dead or incompatible (fingerprint or custom predicate mismatch),
   *   closes and removes it before returning `null`.
   */
  async acquire(
    sessionId: string,
    fingerprint: string,
    isCompatible?: (entry: T) => boolean,
  ): Promise<T | null> {
    if (this.disposed) {
      return null;
    }
    const slot = this.slots.get(sessionId);
    if (slot === undefined) {
      return null;
    }
    if (slot.inUse) {
      return null;
    }
    this.clearTimer(slot);

    const compatible =
      slot.entry.isAlive() &&
      slot.entry.fingerprint === fingerprint &&
      (isCompatible === undefined || isCompatible(slot.entry));
    if (!compatible) {
      this.slots.delete(sessionId);
      await slot.entry.close().catch(() => {});
      return null;
    }

    slot.inUse = true;
    return slot.entry;
  }

  /**
   * Registers a freshly spawned process as actively in use for `sessionId`.
   * If an idle prior slot existed for `sessionId`, closes it asynchronously/safely first.
   */
  async register(sessionId: string, entry: T): Promise<void> {
    if (this.disposed) {
      await entry.close().catch(() => {});
      return;
    }
    const prev = this.slots.get(sessionId);
    if (prev !== undefined && prev.entry !== entry && !prev.inUse) {
      this.clearTimer(prev);
      this.slots.delete(sessionId);
      await prev.entry.close().catch(() => {});
    }
    if (prev === undefined || !prev.inUse) {
      this.slots.set(sessionId, { entry, inUse: true, idleTimer: null });
    }
  }

  /**
   * Releases a process after a turn finishes.
   * When `keepWarm === true` and the process is still alive (and pool not disposed),
   * transitions the slot to idle and arms an `unref()`'d TTL reaper.
   * Otherwise removes the slot and closes the process immediately.
   */
  async release(sessionId: string, entry: T, keepWarm: boolean): Promise<void> {
    const slot = this.slots.get(sessionId);
    const isRegistered = slot !== undefined && slot.entry === entry;

    if (!keepWarm || this.disposed || this.idleTtlMs === 0 || !entry.isAlive()) {
      if (isRegistered) {
        this.clearTimer(slot);
        this.slots.delete(sessionId);
      }
      await entry.close().catch(() => {});
      return;
    }

    if (!isRegistered) {
      // Concurrent unpooled turn — cannot replace an active slot; close cleanly.
      await entry.close().catch(() => {});
      return;
    }

    slot.inUse = false;
    this.clearTimer(slot);
    slot.idleTimer = setTimeout(() => {
      const current = this.slots.get(sessionId);
      if (current === slot && !current.inUse) {
        this.clearTimer(current);
        this.slots.delete(sessionId);
        void current.entry.close().catch(() => {});
      }
    }, this.idleTtlMs);
    slot.idleTimer.unref?.();
  }

  /** Immediately evicts and closes the pooled process for `sessionId`, if any. */
  async evict(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (slot === undefined) {
      return;
    }
    this.clearTimer(slot);
    this.slots.delete(sessionId);
    await slot.entry.close().catch(() => {});
  }

  /** Immediately evicts and closes every pooled process (used on daemon shutdown). */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    const entries: T[] = [];
    for (const slot of this.slots.values()) {
      this.clearTimer(slot);
      entries.push(slot.entry);
    }
    this.slots.clear();
    await Promise.allSettled(entries.map((entry) => entry.close()));
  }

  private clearTimer(slot: PoolSlot<T>): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }
}
