import type { AdapterAuthStatus, AdapterId } from '../domain/enums.js';
import type { QuotaSnapshot } from './quota.js';

export type EngineAvailabilityReason =
  | 'ready'
  | 'not_installed'
  | 'unauthenticated'
  | 'auth_unknown'
  | 'quota_blocked'
  | 'probe_error';

export interface EngineAvailabilityInput {
  readonly adapterId: AdapterId;
  readonly installed: boolean;
  readonly authStatus: AdapterAuthStatus;
  readonly quota?: Pick<QuotaSnapshot, 'blocked'> | null;
  readonly error?: string | null;
}

export interface EngineAvailability {
  readonly usable: boolean;
  readonly reason: EngineAvailabilityReason;
}

/**
 * Canonical execution-readiness rule shared by Doctor, preset binding and the desktop UI.
 * "Installed" is deliberately not treated as "usable": a run also needs credentials and
 * must not be sent to an engine whose live quota probe has already reported a hard block.
 */
export function getEngineAvailability(engine: EngineAvailabilityInput): EngineAvailability {
  if (!engine.installed) {
    return { usable: false, reason: 'not_installed' };
  }
  if (engine.error !== undefined && engine.error !== null && engine.error.trim().length > 0) {
    return { usable: false, reason: 'probe_error' };
  }
  if (engine.authStatus === 'unauthenticated') {
    return { usable: false, reason: 'unauthenticated' };
  }
  if (engine.authStatus === 'unknown') {
    return { usable: false, reason: 'auth_unknown' };
  }
  if (engine.quota?.blocked === true) {
    return { usable: false, reason: 'quota_blocked' };
  }
  return { usable: true, reason: 'ready' };
}

export function isEngineUsable(engine: EngineAvailabilityInput): boolean {
  return getEngineAvailability(engine).usable;
}

/** Preserve the user's current engine when healthy; otherwise choose the first usable engine. */
export function selectAvailableEngine<T extends EngineAvailabilityInput>(
  engines: readonly T[],
  currentAdapterId?: AdapterId | null,
): T | null {
  const current = currentAdapterId == null
    ? undefined
    : engines.find((engine) => engine.adapterId === currentAdapterId);
  if (current !== undefined && isEngineUsable(current)) {
    return current;
  }
  return engines.find(isEngineUsable) ?? null;
}

/** Failure recovery always needs a DIFFERENT usable engine, even if the failed one looks healthy. */
export function selectAlternativeEngine<T extends EngineAvailabilityInput>(
  engines: readonly T[],
  failedAdapterId?: AdapterId | null,
): T | null {
  return engines.find(
    (engine) => engine.adapterId !== failedAdapterId && isEngineUsable(engine),
  ) ?? null;
}
