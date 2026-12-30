import type {
  AdapterId,
  EngineQuotaStatus,
  QuotaGovernorDecision,
  QuotaSnapshot,
  QuotaWindow,
} from '@agent-delegate/contracts';
import { computeGovernorAdapterParallelLimit } from '../../domain/runs/quota-governor-policy.js';

const DEFAULT_QUOTA_BLOCK_PERCENT = 95;

export function computeAdapterMaxParallel(input: {
  readonly adapterId: AdapterId;
  readonly globalMaxParallel: number;
  readonly codexQuota: QuotaSnapshot | null;
  readonly governorDecision?: QuotaGovernorDecision | null;
  readonly engineStatuses?: readonly EngineQuotaStatus[];
}): number {
  let limit = input.globalMaxParallel;
  if (input.adapterId === 'codex' && input.codexQuota !== null) {
    if (input.codexQuota.blocked === true) {
      return 0;
    }
    limit = Math.min(limit, input.codexQuota.recommendedMaxParallel ?? limit);
  }
  if (input.governorDecision !== undefined && input.governorDecision !== null) {
    limit = Math.min(
      limit,
      computeGovernorAdapterParallelLimit({
        adapterId: input.adapterId,
        requestedCap: limit,
        decision: input.governorDecision,
        engineStatuses: input.engineStatuses ?? [],
      }),
    );
  }
  return limit;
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
  readonly governorDecision?: QuotaGovernorDecision | null;
  readonly engineStatuses?: readonly EngineQuotaStatus[];
}): ConcurrencyAdmissionDecision {
  const effectiveGlobalMax =
    input.governorDecision !== undefined && input.governorDecision !== null
      ? Math.min(input.globalMaxParallel, input.governorDecision.maxParallel)
      : input.globalMaxParallel;
  if (input.totalActiveCount >= effectiveGlobalMax) {
    return { action: 'stop_global_cap' };
  }
  if (input.adapterId === null) {
    return { action: 'skip_missing_adapter' };
  }
  const maxForAdapter = computeAdapterMaxParallel({
    adapterId: input.adapterId,
    globalMaxParallel: effectiveGlobalMax,
    codexQuota: input.codexQuota,
    ...(input.governorDecision !== undefined ? { governorDecision: input.governorDecision } : {}),
    ...(input.engineStatuses !== undefined ? { engineStatuses: input.engineStatuses } : {}),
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
