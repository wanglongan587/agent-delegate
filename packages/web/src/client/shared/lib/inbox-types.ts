import type {
  AdapterId,
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
} from '@agent-delegate/contracts';
import type { InboxKind, PresenceState } from './inbox-kinds.js';
import type { ReviewTotals } from './merge-gate.js';

/** 「无进展」阈值：20 分钟没有任何输出（07 §6 失败态表）。 */
export const STALLED_THRESHOLD_MS = 20 * 60 * 1000;

/** driver run 终态（与 shared DRIVER_RUN_STATUSES 的终态集合一致）。 */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'aborted',
  'stopped',
  'timed_out',
]);

export interface ActiveRunFact {
  readonly runId: string;
  readonly channelId: string | null;
  readonly adapterId: AdapterId | null;
  readonly status: string;
  readonly startedAt: string;
  readonly lastOutputAt: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly lastToolCategory: string | null;
  readonly lastToolTarget: string | null;
}

export interface InboxModelInput {
  readonly now: string;
  readonly workspaces: readonly {
    readonly id: string;
    readonly name: string;
    readonly kind: string;
  }[];
  readonly repoPathByWorkspaceId?: Readonly<Record<string, string | null>>;
  readonly channels: readonly Channel[];
  readonly plans: readonly ExecutionPlan[];
  readonly planDetails: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId: Readonly<Record<string, readonly DiffFileEntry[]>>;
  readonly permissions: readonly PermissionRequestRecord[];
  readonly rosterAgents: readonly RosterAgent[];
  readonly activeRuns: readonly ActiveRunFact[];
  readonly dismissed: readonly string[];
  readonly interactiveApprovalByAdapter?: Readonly<Record<string, boolean>>;
}

interface InboxCardBase {
  readonly id: string;
  readonly kind: InboxKind;
  readonly blocking: boolean;
  readonly createdAt: string;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly agentLabel: string | null;
  readonly threadTitle: string | null;
}

export interface PermissionInboxCard extends InboxCardBase {
  readonly kind: 'permission';
  readonly requestId: string;
  readonly what: string;
  readonly toolName: string;
  readonly categoryLabel: string;
  readonly command: string | null;
  readonly targetPaths: readonly string[];
  readonly allowPaths: readonly string[] | null;
  readonly blockedReason: string | null;
  readonly trustModeLabel?: string | null;
  readonly impact: string;
  readonly planTitle?: string | null;
  readonly planStatusWord: string | null;
}

export interface PlanStepFact {
  readonly subtaskId: string;
  readonly title: string;
  readonly agentLabel: string | null;
  readonly allowPaths: readonly string[];
  readonly verifyCommand: string | null;
}

export interface PlanInboxCard extends InboxCardBase {
  readonly kind: 'plan';
  readonly title: string;
  readonly summary: string;
  readonly autoApprovePlans?: boolean;
  readonly steps: readonly PlanStepFact[];
}

export interface DeliveryInboxCard extends InboxCardBase {
  readonly kind: 'delivery';
  readonly title: string;
  readonly totals: ReviewTotals;
  readonly subtaskDone: number;
  readonly subtaskTotal: number;
  readonly verifyLabel: string;
  readonly verifyFailedCount: number;
  readonly conflictFiles: readonly string[];
  readonly calledCount: number;
  readonly integrationBranch: string;
  readonly evidenceReady: boolean;
}

export interface ConflictInboxCard extends InboxCardBase {
  readonly kind: 'conflict';
  readonly title: string;
  readonly conflictFiles: readonly string[];
  readonly mainAhead: number;
  readonly integrationBranch: string;
}

export interface StalledInboxCard extends InboxCardBase {
  readonly kind: 'stalled';
  readonly runId: string;
  readonly lastOutputAt: string;
  readonly idleMinutes: number;
}

export interface EscapeInboxCard extends InboxCardBase {
  readonly kind: 'escape';
  readonly runId: string;
  readonly adapterLabel?: string | null;
  readonly planTitle: string;
  readonly subtaskTitle: string;
  readonly paths: readonly string[];
}

export type InboxCard =
  | PermissionInboxCard
  | PlanInboxCard
  | DeliveryInboxCard
  | ConflictInboxCard
  | StalledInboxCard
  | EscapeInboxCard;

export interface RunningRow {
  readonly id: string;
  readonly runId: string;
  readonly workspaceId?: string | null;
  readonly channelId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly agentLabel: string;
  readonly threadTitle: string;
  readonly verb: string;
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly stalled: boolean;
  readonly idleMinutes: number;
  readonly awaitingPermission?: boolean;
}

export interface InboxModel {
  readonly cards: readonly InboxCard[];
  readonly blocking: readonly InboxCard[];
  readonly later: readonly InboxCard[];
  readonly running: readonly RunningRow[];
  readonly presenceByChannelId: Readonly<Record<string, PresenceState>>;
  readonly attentionCount: number;
}

export const EMPTY_INBOX_MODEL: InboxModel = {
  cards: [],
  blocking: [],
  later: [],
  running: [],
  presenceByChannelId: {},
  attentionCount: 0,
};

export interface BriefLine {
  readonly kind: 'delivered' | 'waiting' | 'stalled';
  readonly text: string;
}

export interface BroMorningBrief {
  readonly collapsedGreenSubtaskCount: number;
  readonly highRiskFuses: readonly {
    readonly planId: string;
    readonly title: string;
    readonly categories: readonly string[];
  }[];
  readonly crossFamilyDisagreements: readonly {
    readonly planId: string;
    readonly title: string;
    readonly detail: string;
  }[];
  readonly highNetChurn: readonly {
    readonly planId: string;
    readonly title: string;
    readonly additions: number;
    readonly deletions: number;
    readonly netChurn: number;
  }[];
  readonly seen3xLessons: readonly {
    readonly lessonId: string;
    readonly workspaceId: string;
    readonly title: string;
    readonly distinctDaysCount: number;
    readonly observationCount: number;
  }[];
  readonly notRunItems: readonly {
    readonly planId: string;
    readonly title: string;
    readonly reasons: readonly string[];
  }[];
}

export interface BriefFact {
  readonly awayMinutes: number;
  readonly deliveredCount: number;
  readonly waitingCount: number;
  readonly stalledCount: number;
  readonly lines: readonly BriefLine[];
  readonly bro?: BroMorningBrief | null;
}

export const INBOX_MINUTE_MS = 60_000;

export function inboxIsoToEpoch(iso: string): number {
  const value = Date.parse(iso);
  return Number.isNaN(value) ? 0 : value;
}

export function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/** 「无进展」= 权威最近输出时间已知且已超过阈值；未知一律不判（不猜）。 */
export function isStalled(fact: ActiveRunFact, now: string): boolean {
  if (fact.lastOutputAt === null) {
    return false;
  }
  const idle = inboxIsoToEpoch(now) - inboxIsoToEpoch(fact.lastOutputAt);
  return idle >= STALLED_THRESHOLD_MS;
}
