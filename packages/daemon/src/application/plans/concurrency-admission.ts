import type { AdapterId, QuotaSnapshot, QuotaWindow } from '@agent-delegate/contracts';

const DEFAULT_QUOTA_BLOCK_PERCENT = 95;

export function computeAdapterMaxParallel(input: {
  readonly adapterId: AdapterId;
  readonly globalMaxParallel: number;
  readonly codexQuota: QuotaSnapshot | null;
}): number {
  if (input.adapterId === 'codex' && input.codexQuota !== null) {
    if (input.codexQuota.blocked === true) {
      return 0;
    }
    return Math.min(
      input.globalMaxParallel,
      input.codexQuota.recommendedMaxParallel ?? input.globalMaxParallel,
    );
  }
  return input.globalMaxParallel;
}

type ConcurrencyAdmissionDecision =
  | { readonly action: 'admit' }
  | { readonly action: 'stop_global_cap' }
  | { readonly action: 'skip_missing_adapter' }
  | { readonly action: 'skip_adapter_cap'; readonly blockedByCodexQuota: boolean };

export function evaluateSubtaskConcurrencyAdmission(input: {
  readonly adapterId: AdapterId | null;
  readonly totalActiveCount: number;
  readonly activeForAdapterCount: number;
  readonly globalMaxParallel: number;
  readonly codexQuota: QuotaSnapshot | null;
}): ConcurrencyAdmissionDecision {
  if (input.totalActiveCount >= input.globalMaxParallel) {
    return { action: 'stop_global_cap' };
  }
  if (input.adapterId === null) {
    return { action: 'skip_missing_adapter' };
  }
  const maxForAdapter = computeAdapterMaxParallel({
    adapterId: input.adapterId,
    globalMaxParallel: input.globalMaxParallel,
    codexQuota: input.codexQuota,
  });
  if (input.activeForAdapterCount >= maxForAdapter) {
    return {
      action: 'skip_adapter_cap',
      blockedByCodexQuota: input.adapterId === 'codex' && maxForAdapter === 0,
    };
  }
  return { action: 'admit' };
}

/**
 * Computes the next epoch timestamp (ms) when a quota-blocked scheduler should wake up
 * to re-check Codex quota:
 * - If one or more future windows have `usedPercent >= blockPercent` (default 95), wait until
 *   the latest (`Math.max`) of those blocked reset times clears.
 * - Otherwise, if any future window has a valid `resetsAt`, wake at the earliest (`Math.min`)
 *   future reset time.
 */
export function computeQuotaRescheduleTargetMs(
  snapshot: QuotaSnapshot,
  nowMs: number,
): number | null {
  const blockPercent = snapshot.blockPercent ?? DEFAULT_QUOTA_BLOCK_PERCENT;
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (w): w is QuotaWindow => w !== null && w.resetsAt !== null,
  );

  const highFutureMs: number[] = [];
  const allFutureMs: number[] = [];
  for (const win of windows) {
    const ms = Date.parse(win.resetsAt!);
    if (!Number.isFinite(ms) || ms <= nowMs) {
      continue;
    }
    allFutureMs.push(ms);
    if (win.usedPercent >= blockPercent) {
      highFutureMs.push(ms);
    }
  }

  if (highFutureMs.length > 0) {
    return Math.max(...highFutureMs);
  }
  if (allFutureMs.length > 0) {
    return Math.min(...allFutureMs);
  }
  return null;
}
