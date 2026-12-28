import type { PermissionDecision } from '@agent-delegate/contracts';
import type {
  BriefFact,
  ConflictInboxCard,
  DeliveryInboxCard,
  InboxCard,
  InboxModel,
  PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import type {
  PermissionLifecycleEntry,
  StreamCardTarget,
} from '../../shared/state/inbox-bridge.js';
import type { ApprovePlanOutcome } from '../../shared/state/types.js';
import type {
  ActiveRunsCoverage,
  InboxSourceKey,
  InboxSourceStatus,
} from './inbox-active-runs-loader.js';

export interface ResolvedInboxEntry {
  readonly card: InboxCard;
  readonly outcome: string;
  readonly resolvedAt: string;
}

export interface InboxStore {
  readonly model: InboxModel;
  readonly resolvedHistory: readonly ResolvedInboxEntry[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly sourceStatusByKey: Readonly<Record<InboxSourceKey, InboxSourceStatus>>;
  readonly activeRunsCoverage: ActiveRunsCoverage | null;
  readonly scanPageBudget: number;
  readonly probeLimit: number;
  readonly loadingMoreCoverage: boolean;
  readonly hasStaleData: boolean;
  readonly brief: BriefFact | null;
  readonly dismissed: readonly string[];
  readonly snoozedUntilByCardId: Readonly<Record<string, number>>;
  readonly activeSnoozedCardIds: readonly string[];
  readonly awaySince: string | null;
  readonly dismissedBriefAwaySince: string | null;
  readonly lastRefreshedAt: string | null;
  readonly drawerOpen: boolean;
  readonly focusedCardId: string | null;
  readonly targetStreamCard: StreamCardTarget | null;
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly awayBannerOpen: boolean;
  readonly firstRunActive: boolean;
  enterFirstRun(): void;
  exitFirstRun(): void;
  openTodoDrawer(focusCardId?: string | null): void;
  closeTodoDrawer(): void;
  suspendDrawerForGuard(): void;
  focusStreamCard(
    target: {
      readonly cardId: string;
      readonly requestId: string | null;
      readonly channelId: string;
    } | null,
  ): void;
  dismissAwayBanner(): void;
  hasKnownChannel(channelId: string): boolean;
  refresh(): Promise<void>;
  loadMoreCoverage(): Promise<void>;
  tick(): void;
  dismiss(cardId: string): void;
  restoreSnoozed(cardId?: string): void;
  recordResolved(card: InboxCard, outcome: string): void;
  dismissBrief(): void;
  markActive(): void;
  noteHidden(): void;
  noteReturnFromAway(): void;
  markPermissionExpired(requestId: string, message?: string): void;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>;
  approvePlan(
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<ApprovePlanOutcome>;
  cancelPlan(planId: string): Promise<void>;
  requestPlanAdjust(card: PlanInboxCard): void;
  askAgentResolveConflict(card: ConflictInboxCard): Promise<void>;
  openReview(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  openDropDialog(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  steer(channelId: string, prompt: string): Promise<void>;
  stop(channelId: string): Promise<void>;
  openThread(channelId: string | null, workspaceId?: string | null): void;
  openSubtask(subtaskId: string | null, planId?: string | null): void;
  reset(): void;
}
