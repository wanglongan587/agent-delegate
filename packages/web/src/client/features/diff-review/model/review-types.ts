import type {
  ExecutionPlanStatus,
  HighRiskDiffFuseReport,
  MergePlanResponse,
  PlanMergeReadiness,
  ScopedDiffResponse,
} from '@agent-delegate/contracts';
import type {
  DeliveryState,
  HunkDecisionFingerprintEntry,
  HunkDecisions,
  ReviewTotals,
} from '../../../shared/lib/merge-gate.js';
import { usePlanStore } from '../../plan-dag/model.js';

interface ReviewPendingNavTarget {
  readonly workspaceId: string;
  readonly channelId: string | null;
  readonly maximize: boolean;
}

type ReviewLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface ReviewStore {
  readonly open: boolean;
  readonly openGeneration: number;
  readonly planId: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly pendingNavTarget: ReviewPendingNavTarget | null;
  readonly diff: ScopedDiffResponse | null;
  readonly decisions: HunkDecisions;
  readonly decisionEntries: readonly HunkDecisionFingerprintEntry[];
  readonly decisionFingerprint: string | null;
  readonly readiness: PlanMergeReadiness | null;
  readonly readinessKnown: boolean;
  readonly loadStatus: ReviewLoadStatus;
  readonly loading: boolean;
  readonly error: string | null;
  readonly fileFilter: string;
  readonly focusedFilePath: string | null;
  readonly viewMode: 'unified' | 'split';
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly bulkAckFingerprint: string | null;
  readonly forceMerge: boolean;
  readonly forceMergeReason: string;
  readonly highRiskFuse: HighRiskDiffFuseReport | null;
  readonly highRiskFuseAck: boolean;
  readonly highRiskFuseAckFingerprint: string | null;
  readonly commentsByFile: Readonly<Record<string, readonly string[]>>;
  readonly mergeDialogOpen: boolean;
  readonly dropDialogOpen: boolean;
  readonly applying: boolean;
  readonly bulkAccepting: boolean;
  readonly pendingHunkKeys: Readonly<Record<string, boolean>>;
  readonly delivery: DeliveryState;
  readonly lastMergeResult: {
    readonly skippedHunkCount: number;
    readonly mergedCommit: string;
    readonly retainedIntegrationWorktreePath: string | null;
  } | null;

  openReview(
    planId: string,
    workspaceId: string,
    channelId: string | null,
    options?: { readonly focusFilePath?: string | null; readonly maximize?: boolean },
  ): Promise<void>;
  /** 交付卡（线程）预加载审阅数据，不打开全宽 surface。 */
  prepare(planId: string, workspaceId: string, channelId: string | null): Promise<void>;
  closeReview(): void;
  loadReview(expectedGeneration?: number): Promise<void>;
  refreshReadiness(expectedGeneration?: number): Promise<void>;
  setHunkDecision(
    hunkKey: string,
    decision: 'accepted' | 'rejected' | null,
    viaBulk?: boolean,
  ): Promise<void>;
  acceptAllPending(): Promise<void>;
  setFileFilter(value: string): void;
  setFocusedFilePath(path: string | null): void;
  setViewMode(mode: 'unified' | 'split'): void;
  setBulkAck(value: boolean): void;
  setForceMerge(value: boolean): void;
  setForceMergeReason(value: string): void;
  setHighRiskFuseAck(value: boolean): void;
  addComment(filePath: string, text: string): Promise<void>;
  openMergeDialog(): void;
  closeMergeDialog(): void;
  openDropDialog(): boolean;
  closeDropDialog(): void;
  confirmMerge(): Promise<MergePlanResponse>;
  confirmDrop(): Promise<void>;
  totals(): ReviewTotals;
  reset(): void;
}

export interface ReviewRuntimeContext {
  inFlightPrepare: {
    readonly key: string;
    readonly generation: number;
    readonly promise: Promise<void>;
  } | null;
  prevWorkbenchSnapshot: {
    readonly channelId: string;
    readonly activeTabId: string | null;
  } | null;
  // Monotonic revision bumped on every optimistic hunk decision write, response merge,
  // or rollback so in-flight loadReview/refreshReadiness snapshots cannot clobber fresher decisions.
  hunkDecisionRevision: number;
}

export const INITIAL_REVIEW_STATE = {
  open: false,
  openGeneration: 0,
  planId: null,
  workspaceId: null,
  channelId: null,
  pendingNavTarget: null as ReviewPendingNavTarget | null,
  diff: null,
  decisions: {} as HunkDecisions,
  decisionEntries: [] as readonly HunkDecisionFingerprintEntry[],
  decisionFingerprint: null as string | null,
  readiness: null,
  readinessKnown: false,
  loadStatus: 'idle' as ReviewLoadStatus,
  loading: false,
  error: null,
  fileFilter: '',
  focusedFilePath: null as string | null,
  viewMode: 'unified' as const,
  bulkAccepted: false,
  bulkAck: false,
  bulkAckFingerprint: null as string | null,
  forceMerge: false,
  forceMergeReason: '',
  highRiskFuse: null as HighRiskDiffFuseReport | null,
  highRiskFuseAck: false,
  highRiskFuseAckFingerprint: null as string | null,
  commentsByFile: {},
  mergeDialogOpen: false,
  dropDialogOpen: false,
  applying: false,
  bulkAccepting: false,
  pendingHunkKeys: {} as Readonly<Record<string, boolean>>,
  delivery: 'pending' as DeliveryState,
  lastMergeResult: null,
};

export function deliveryFromStatus(status: string | null | undefined): DeliveryState {
  if (status === 'merged') return 'merged';
  if (status === 'cancelled') return 'dropped';
  return 'pending';
}

export function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface RawServerDecision {
  readonly hunkKey: string;
  readonly decision: 'accepted' | 'rejected';
  readonly updatedAt?: string | null;
  readonly viaBulk?: boolean | null;
}

export function effectiveDecisionEntries(
  state: Pick<ReviewStore, 'decisions' | 'decisionEntries'>,
): readonly HunkDecisionFingerprintEntry[] {
  const prevMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const entry of state.decisionEntries) {
    prevMap.set(entry.hunkKey, entry);
  }
  return Object.keys(state.decisions)
    .sort(compareUtf16)
    .map((hunkKey) => {
      const decision = state.decisions[hunkKey]!;
      const prev = prevMap.get(hunkKey);
      if (prev !== undefined && prev.decision === decision) {
        return {
          hunkKey,
          decision,
          viaBulk: prev.viaBulk ?? null,
          updatedAt: prev.updatedAt ?? null,
        };
      }
      return {
        hunkKey,
        decision,
        viaBulk: null,
        updatedAt: null,
      };
    });
}

export function buildDecisionEntriesFromServer(
  serverList: readonly RawServerDecision[],
  prevEntries: readonly HunkDecisionFingerprintEntry[],
  options?: {
    readonly pendingHunkKeys?: Readonly<Record<string, boolean>>;
    readonly optimisticDecisions?: HunkDecisions;
    readonly completedWrite?: {
      readonly hunkKey: string;
      readonly decision: 'accepted' | 'rejected' | null;
      readonly viaBulk: boolean;
    };
  },
): {
  readonly decisions: Record<string, 'accepted' | 'rejected'>;
  readonly decisionEntries: readonly HunkDecisionFingerprintEntry[];
} {
  const prevMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const entry of prevEntries) {
    prevMap.set(entry.hunkKey, entry);
  }
  const decisions: Record<string, 'accepted' | 'rejected'> = {};
  const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const d of serverList) {
    decisions[d.hunkKey] = d.decision;
    const prev = prevMap.get(d.hunkKey);
    const updatedAt = d.updatedAt ?? null;
    let viaBulk: boolean | null;
    if (
      options?.completedWrite !== undefined &&
      options.completedWrite.hunkKey === d.hunkKey &&
      options.completedWrite.decision === d.decision
    ) {
      viaBulk = options.completedWrite.viaBulk;
    } else if (typeof d.viaBulk === 'boolean') {
      viaBulk = d.viaBulk;
    } else if (prev !== undefined && prev.decision === d.decision && prev.updatedAt === updatedAt) {
      // daemon GET /review omits per-hunk viaBulk; preserve client-known provenance only on exact match.
      viaBulk = prev.viaBulk ?? null;
    } else {
      viaBulk = null;
    }
    entryMap.set(d.hunkKey, {
      hunkKey: d.hunkKey,
      decision: d.decision,
      viaBulk,
      updatedAt,
    });
  }
  if (options?.pendingHunkKeys && options.optimisticDecisions) {
    for (const [k, isPending] of Object.entries(options.pendingHunkKeys)) {
      if (isPending && k !== options.completedWrite?.hunkKey) {
        const optimistic = options.optimisticDecisions[k];
        if (optimistic === undefined) {
          delete decisions[k];
          entryMap.delete(k);
        } else {
          decisions[k] = optimistic;
          const prev = prevMap.get(k);
          entryMap.set(k, {
            hunkKey: k,
            decision: optimistic,
            viaBulk:
              prev !== undefined && prev.decision === optimistic ? (prev.viaBulk ?? null) : null,
            updatedAt: null,
          });
        }
      }
    }
  }
  const decisionEntries = [...entryMap.values()].sort((a, b) => compareUtf16(a.hunkKey, b.hunkKey));
  return { decisions, decisionEntries };
}

export function getPlanStatusFromState(
  state: Pick<ReturnType<typeof usePlanStore.getState>, 'planDetailsById' | 'plansByWorkspace'>,
  planId: string,
): ExecutionPlanStatus | null {
  const detailStatus = state.planDetailsById[planId]?.plan.status;
  if (detailStatus !== undefined) {
    return detailStatus;
  }
  for (const list of Object.values(state.plansByWorkspace)) {
    const found = list.find((p) => p.id === planId);
    if (found !== undefined) {
      return found.status;
    }
  }
  return null;
}

export function findCachedPlanStatus(planId: string): ExecutionPlanStatus | null {
  return getPlanStatusFromState(usePlanStore.getState(), planId);
}
