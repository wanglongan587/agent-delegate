import type { ScopedDiffResponse } from '@agent-delegate/contracts';
import type { DeliveryState, HunkDecisions } from '../lib/merge-gate.js';

interface ReviewStatsSnapshot {
  readonly planId: string | null;
  readonly diff: ScopedDiffResponse | null;
  readonly decisions: HunkDecisions;
  readonly delivery: DeliveryState;
}

let reviewStatsReader: (() => ReviewStatsSnapshot) | null = null;

export function registerReviewStatsReader(reader: () => ReviewStatsSnapshot): void {
  reviewStatsReader = reader;
}

export function getReviewStatsSnapshot(): ReviewStatsSnapshot | null {
  return reviewStatsReader ? reviewStatsReader() : null;
}
