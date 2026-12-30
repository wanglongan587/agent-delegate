import { z } from 'zod/v4';
import { AdapterIdSchema } from '../domain/enums.js';
import {
  IsoTimestampSchema,
  isValidIsoTimestamp,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';

export const QuotaWindowSchema = z.object({
  usedPercent: z
    .number()
    .min(0)
    .max(100)
    .refine((n) => Number.isFinite(n), { message: 'usedPercent must be a finite number.' }),
  windowDurationMins: PositiveSafeIntSchema.nullable(),
  resetsAt: IsoTimestampSchema.nullable(),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const QuotaSnapshotSchema = z.object({
  adapterId: AdapterIdSchema,
  fetchedAt: IsoTimestampSchema,
  primary: QuotaWindowSchema.nullable(),
  secondary: QuotaWindowSchema.nullable(),
  recommendedMaxParallel: NonNegativeSafeIntSchema.optional(),
  blocked: z.boolean().optional(),
  blockedReason: z.string().nullable().optional(),
  blockPercent: z
    .number()
    .gt(0)
    .max(100)
    .refine((n) => Number.isFinite(n), { message: 'blockPercent must be a finite number.' })
    .optional(),
});
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;

const RESET_SOON_BOOST_MS = 30 * 60 * 1000;

function assertValidQuotaWindow(quotaWin: QuotaWindow, label: string): void {
  if (
    quotaWin === null ||
    typeof quotaWin !== 'object' ||
    typeof quotaWin.usedPercent !== 'number' ||
    !Number.isFinite(quotaWin.usedPercent) ||
    quotaWin.usedPercent < 0 ||
    quotaWin.usedPercent > 100
  ) {
    throw new RangeError(`${label}.usedPercent must be a finite number in [0, 100].`);
  }
  if (
    quotaWin.windowDurationMins !== null &&
    (typeof quotaWin.windowDurationMins !== 'number' ||
      !Number.isSafeInteger(quotaWin.windowDurationMins) ||
      quotaWin.windowDurationMins < 1)
  ) {
    throw new RangeError(`${label}.windowDurationMins must be null or a positive safe integer.`);
  }
  if (
    quotaWin.resetsAt !== null &&
    (typeof quotaWin.resetsAt !== 'string' || !isValidIsoTimestamp(quotaWin.resetsAt))
  ) {
    throw new RangeError(`${label}.resetsAt must be null or a valid ISO-8601 timestamp.`);
  }
}

/**
 * Computes the conservative per-window concurrency limit:
 * - usedPercent >= 85 -> 1 (no reset-soon boost)
 * - 70 <= usedPercent < 85 -> 2 (+1 if resetting within 30 minutes, capped at 4)
 * - 50 <= usedPercent < 70 -> 3 (+1 if resetting within 30 minutes, capped at 4)
 * - usedPercent < 50 -> 4
 */
export function windowParallelLimit(quotaWin: QuotaWindow, nowMs: number = Date.now()): number {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new RangeError('nowMs must be a finite number.');
  }
  assertValidQuotaWindow(quotaWin, 'quotaWin');

  const used = quotaWin.usedPercent;
  if (used >= 85) {
    return 1;
  }
  let limit: number;
  if (used >= 70) {
    limit = 2;
  } else if (used >= 50) {
    limit = 3;
  } else {
    limit = 4;
  }
  if (quotaWin.resetsAt !== null) {
    const remainingMs = Date.parse(quotaWin.resetsAt) - nowMs;
    if (remainingMs > 0 && remainingMs <= RESET_SOON_BOOST_MS) {
      return Math.min(4, limit + 1);
    }
  }
  return limit;
}

export interface QuotaAdmissionOptions {
  primary?: QuotaWindow | null;
  secondary?: QuotaWindow | null;
  ordinaryUsageAllowed?: boolean;
  rateLimitReachedType?: string | null;
  blockPercent?: number;
  maxParallelCap?: number;
  nowMs?: number;
}

export interface QuotaAdmissionResult {
  recommendedMaxParallel: number;
  blocked: boolean;
  blockedReason: string | null;
  blockPercent: number;
}

/**
 * Computes conservative quota admission decision across primary and secondary rate-limit buckets.
 */
export function computeQuotaAdmission(options: QuotaAdmissionOptions): QuotaAdmissionResult {
  const blockPercent = options.blockPercent ?? 95;
  const maxParallelCap = options.maxParallelCap ?? 4;
  const nowMs = options.nowMs ?? Date.now();

  if (
    typeof blockPercent !== 'number' ||
    !Number.isFinite(blockPercent) ||
    blockPercent <= 0 ||
    blockPercent > 100
  ) {
    throw new RangeError('blockPercent must be in (0, 100].');
  }
  if (
    typeof maxParallelCap !== 'number' ||
    !Number.isSafeInteger(maxParallelCap) ||
    maxParallelCap < 1
  ) {
    throw new RangeError('maxParallelCap must be a positive safe integer.');
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new RangeError('nowMs must be a finite number.');
  }

  const activeWindows: QuotaWindow[] = [];
  if (options.primary != null) {
    assertValidQuotaWindow(options.primary, 'primary');
    activeWindows.push(options.primary);
  }
  if (options.secondary != null) {
    assertValidQuotaWindow(options.secondary, 'secondary');
    activeWindows.push(options.secondary);
  }

  if (options.ordinaryUsageAllowed === false || Boolean(options.rateLimitReachedType)) {
    return {
      recommendedMaxParallel: 0,
      blocked: true,
      blockedReason: 'Codex reports a reached quota limit',
      blockPercent,
    };
  }

  if (activeWindows.length > 0) {
    const highest = Math.max(...activeWindows.map((w) => w.usedPercent));
    if (highest >= blockPercent) {
      return {
        recommendedMaxParallel: 0,
        blocked: true,
        blockedReason: `Codex quota is ${highest}% used (stop threshold ${blockPercent}%)`,
        blockPercent,
      };
    }
    const available = Math.min(...activeWindows.map((w) => windowParallelLimit(w, nowMs)));
    return {
      recommendedMaxParallel: Math.min(maxParallelCap, available),
      blocked: false,
      blockedReason: null,
      blockPercent,
    };
  }

  return {
    recommendedMaxParallel: maxParallelCap,
    blocked: false,
    blockedReason: null,
    blockPercent,
  };
}

export const QuotaGovernorModeSchema = z.enum(['eco', 'balanced', 'max_flywheel']);
export type QuotaGovernorMode = z.infer<typeof QuotaGovernorModeSchema>;
export const QuotaSignalSourceSchema = z.enum([
  'native_probe',
  'magpie_header',
  'local_sliding_window',
]);
export type QuotaSignalSource = z.infer<typeof QuotaSignalSourceSchema>;

const PctSchema = z.number().min(0).max(100).refine(Number.isFinite);
export const EngineQuotaStatusSchema = z.object({
  adapterId: AdapterIdSchema,
  usedPercent5h: PctSchema,
  source: QuotaSignalSourceSchema,
  resetsAt: IsoTimestampSchema.nullable(),
  headroomPercent: PctSchema,
  blocked: z.boolean(),
});
export type EngineQuotaStatus = z.infer<typeof EngineQuotaStatusSchema>;

export const QuotaGovernorDecisionSchema = z.object({
  mode: QuotaGovernorModeSchema,
  maxParallel: NonNegativeSafeIntSchema,
  allowMultiVoteReview: z.boolean(),
  offloadReadOnlyReviewTo: AdapterIdSchema.nullable(),
  triggeredByAdapters: z.array(AdapterIdSchema),
  reason: z.string().min(1),
  evaluatedAt: IsoTimestampSchema,
});
export type QuotaGovernorDecision = z.infer<typeof QuotaGovernorDecisionSchema>;

export const GuardianReviewVerdictSchema = z.enum(['allow', 'deny', 'uncertain']);
export type GuardianReviewVerdict = z.infer<typeof GuardianReviewVerdictSchema>;
export const GuardianReviewDecisionSchema = z.object({
  verdict: GuardianReviewVerdictSchema,
  reason: z.string().min(1),
  latencyMs: NonNegativeSafeIntSchema,
  reviewerAdapterId: AdapterIdSchema.nullable(),
  reviewerModel: z.string().nullable(),
});
export type GuardianReviewDecision = z.infer<typeof GuardianReviewDecisionSchema>;
