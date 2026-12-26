/**
 * Process-scoped registry of live secret values that have NO stable textual shape the
 * redaction patterns can recognise (Wave 2 / B1).
 *
 * Why: `server/log-redaction.ts` redacts by exact value FIRST (delimiter-independent), but the
 * exact-value list must be supplied. The opencode serve password is a 24-char base64url string
 * whose shape rule deliberately does not match next to `/`, `\`, `-`, `_` (so paths stay
 * readable). While an `opencode serve` child is alive, its password is registered here so the
 * daemon's unhandled-route-error stderr line can redact it by value wherever it appears.
 *
 * Lifecycle contract (keeps the set bounded):
 *   - `add(secret)` returns an `unregister` function; the owner MUST call it when the secret is
 *     no longer live. `unregister` is idempotent.
 *   - Registration is refcounted per value: adding the same value twice requires two unregisters,
 *     so two owners of one value cannot remove each other's registration.
 *   - No timers, no global cleanup: the set is exactly "what the callers currently hold".
 *
 * Import direction: this module is a leaf (imports nothing). It lives under `drivers/_shared/`
 * because `server/driver-run-service.ts` already imports from that directory (type-only) and
 * `cli/m5-serve-config.ts` composes both; placing it under `server/` would introduce the first
 * production `drivers → server` import (from `opencode-driver.ts`).
 */

export type UnregisterLiveSecret = () => void;

export class LiveSecretRegistry {
  private readonly refcounts = new Map<string, number>();

  /** Registers a live secret value. Returns an idempotent function that removes this registration. */
  add(secret: string): UnregisterLiveSecret {
    if (secret.length === 0) {
      return () => {};
    }
    this.refcounts.set(secret, (this.refcounts.get(secret) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = (this.refcounts.get(secret) ?? 0) - 1;
      if (remaining > 0) {
        this.refcounts.set(secret, remaining);
      } else {
        this.refcounts.delete(secret);
      }
    };
  }

  /** Every live secret value (distinct). Read-only snapshot; safe to pass to `redactSecrets`. */
  list(): readonly string[] {
    return [...this.refcounts.keys()];
  }

  /** Number of distinct live secret values currently registered. */
  get size(): number {
    return this.refcounts.size;
  }
}

/**
 * The daemon's process-scoped registry. `configureM5Server` reads it for the stderr redaction
 * line; the opencode driver registers each generated serve password into it (by default).
 */
export const processLiveSecrets: LiveSecretRegistry = new LiveSecretRegistry();
