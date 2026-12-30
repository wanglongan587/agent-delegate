import type {
  Channel,
  ExecutionPlan,
  PlanDetailResponse,
  PrototypeTournament,
  RosterAgent,
} from '@agent-delegate/contracts';
import { ArrowRight } from 'lucide-react';
import { Fragment, type ReactElement, useEffect, useState } from 'react';
import { registerDomainEventListener, useAppStore } from '../../../shared/state/app-store.js';
import { useInboxBridgeStore } from '../../../shared/state/inbox-bridge.js';
import type { SubtaskDrawerFocusIntent } from '../../../shared/state/types.js';
import { Button } from '../../../shared/ui/index.js';
import { useReviewStore } from '../../diff-review/model.js';
import {
  DelegationList,
  PlanApprovalCard,
  PlanDeliveryCard,
  PrototypeTournamentPanel,
} from '../../plan-dag/index.js';
import type { SubtaskActionKind } from '../../plan-dag/model.js';
import { useRoomCardsStore } from '../../rfc-room/index.js';

interface StreamPlanSectionProps {
  readonly activeChannel: Channel;
  readonly activePlannerPlan: ExecutionPlan | null;
  readonly activePlannerPlanDetail: PlanDetailResponse | undefined;
  readonly awaitingPlan: ExecutionPlan | null;
  readonly awaitingPlanDetail: PlanDetailResponse | undefined;
  readonly activeSubtaskStreamCount: number;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly selectedSubtaskId: string | null;
  readonly pendingSubtaskActionById: Readonly<Record<string, SubtaskActionKind>>;
  readonly subtaskActionErrorById: Readonly<Record<string, string | null>>;
  readonly autoApproveSaving: boolean;
  readonly setAutoApproveSaving: (saving: boolean) => void;
  readonly autoApproveErrorByChannel: Readonly<Record<string, string | null>>;
  readonly setAutoApproveErrorByChannel: (
    updater: (
      prev: Readonly<Record<string, string | null>>,
    ) => Readonly<Record<string, string | null>>,
  ) => void;
  readonly dirtyTreeConflictPlanId: string | null;
  readonly mutatingPlan: boolean;
  readonly updateChannel: (
    channelId: string,
    patch: { readonly autoApprovePlans: boolean },
  ) => Promise<unknown>;
  readonly pushNotification: (
    kind: 'info' | 'success' | 'warning' | 'error',
    title: string,
    message: string,
  ) => void;
  readonly handleApprovePlan: (
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ) => Promise<void>;
  readonly handleRequestPlanAdjust: (plan: ExecutionPlan) => void;
  readonly handleCancelAwaitingPlan: (plan: ExecutionPlan) => Promise<void>;
  readonly clearDirtyTreeConflict: () => void;
  readonly pauseSubtask: (subtaskId: string) => Promise<void>;
  readonly continueSubtask: (subtaskId: string) => Promise<void>;
  readonly selectSubtask: (subtaskId: string | null) => void;
  readonly selectPlan: (planId: string) => Promise<unknown>;
  readonly handleOpenAllChanges: () => void;
  readonly openSubtaskDrawer: (subtaskId: string | null, intent?: SubtaskDrawerFocusIntent) => void;
}

export function StreamPlanSection(props: StreamPlanSectionProps): ReactElement {
  const {
    activeChannel,
    activePlannerPlan,
    activePlannerPlanDetail,
    awaitingPlan,
    awaitingPlanDetail,
    activeSubtaskStreamCount,
    rosterMap,
    selectedSubtaskId,
    pendingSubtaskActionById,
    subtaskActionErrorById,
    autoApproveSaving,
    setAutoApproveSaving,
    autoApproveErrorByChannel,
    setAutoApproveErrorByChannel,
    dirtyTreeConflictPlanId,
    mutatingPlan,
    updateChannel,
    pushNotification,
    handleApprovePlan,
    handleRequestPlanAdjust,
    handleCancelAwaitingPlan,
    clearDirtyTreeConflict,
    pauseSubtask,
    continueSubtask,
    selectSubtask,
    selectPlan,
    handleOpenAllChanges,
    openSubtaskDrawer,
  } = props;

  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const wsKind = useAppStore(
    (s) => s.workspaces.find((w) => w.id === activeChannel.workspaceId)?.kind,
  );
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const permLifecycle = useInboxBridgeStore((s) => s.permissionLifecycleById);
  const cards = useRoomCardsStore((s) => s.cardsByChannelId)[activeChannel.id] ?? [];
  const [trn, setTrn] = useState<'open' | 'off' | PrototypeTournament | null>(null);
  useEffect(() => {
    setTrn(null);
    return registerDomainEventListener((e) => {
      const t =
        e.event_type === 'tournament.updated'
          ? (e.payload as { tournament?: PrototypeTournament } | null)?.tournament
          : null;
      if (t?.channelId === activeChannel.id) setTrn((q) => (q === 'off' ? 'off' : t));
    });
  }, [activeChannel.id]);
  const showTrn = trn !== null && trn !== 'off';
  const planSubIds = new Set(activePlannerPlanDetail?.subtasks.map((st) => st.id) ?? []);
  const planHasPendingPermission = Boolean(
    activePlannerPlan &&
    pendingPermissions.some(
      (p) =>
        permLifecycle[p.requestId]?.status !== 'resolved' &&
        (p.channelId === activeChannel.id || (p.subtaskId != null && planSubIds.has(p.subtaskId))),
    ),
  );
  const awaitingRequirementCard = awaitingPlan?.requirementCardId
    ? (cards.find((c) => c.id === awaitingPlan.requirementCardId) ?? cards.at(-1) ?? null)
    : null;

  return (
    <Fragment>
      {activePlannerPlan !== null && activePlannerPlan.status !== 'awaiting_approval' ? (
        <PlanApprovalCard
          plan={activePlannerPlan}
          subtasks={activePlannerPlanDetail?.subtasks ?? []}
          rosterMap={rosterMap}
          autoApprovePlans={activeChannel.autoApprovePlans}
          isDirtyTreeConflict={false}
          mutating={false}
          readOnly
          onToggleAutoApprove={() => {}}
          onApprove={() => {}}
          onRequestAdjust={() => {}}
          onCancel={() => {}}
          onClearDirtyConflict={() => {}}
          onInspectRight={(planId) => {
            void useReviewStore
              .getState()
              .openReview(planId, activeChannel.workspaceId, activeChannel.id);
          }}
        />
      ) : null}

      {activePlannerPlan !== null &&
      activePlannerPlan.status !== 'awaiting_approval' &&
      activePlannerPlan.status !== 'cancelled' &&
      activePlannerPlan.status !== 'ready_to_merge' &&
      activePlannerPlan.status !== 'merged' &&
      activePlannerPlanDetail !== undefined &&
      activePlannerPlanDetail.subtasks.length > 0 ? (
        <DelegationList
          plan={activePlannerPlan}
          subtasks={activePlannerPlanDetail.subtasks}
          runs={activePlannerPlanDetail.runs}
          rosterMap={rosterMap}
          selectedSubtaskId={selectedSubtaskId}
          potetoMode={activePlannerPlan.status === 'running'}
          hasPendingPermission={planHasPendingPermission}
          pendingSubtaskActionById={pendingSubtaskActionById}
          subtaskActionErrorById={subtaskActionErrorById}
          onPauseSubtask={async (subId) => {
            try {
              await pauseSubtask(subId);
            } catch {
              // Surfaced inline
            }
          }}
          onContinueSubtask={async (subId) => {
            try {
              await continueSubtask(subId);
            } catch {
              // Surfaced inline
            }
          }}
          onFocusSubtaskDiff={(subId) => {
            useAppStore.getState().setActiveDiffScope('all_plan');
            selectSubtask(subId);
            handleOpenAllChanges();
          }}
          onOpenSubtaskDrawer={(subId) => openSubtaskDrawer(subId)}
        />
      ) : activeChannel.type === 'planner' &&
        activePlannerPlan?.status !== 'ready_to_merge' &&
        activePlannerPlan?.status !== 'merged' &&
        Math.max(
          activePlannerPlanDetail?.subtasks.filter((st) => st.status === 'running').length ?? 0,
          activeSubtaskStreamCount,
        ) > 0 ? (
        <div className="delegation-orphan-status" role="status" aria-label="后台子任务执行状态">
          <span>
            {Math.max(
              activePlannerPlanDetail?.subtasks.filter((st) => st.status === 'running').length ?? 0,
              activeSubtaskStreamCount,
            )}{' '}
            个子任务执行中
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (activePlannerPlan !== null) {
                void selectPlan(activePlannerPlan.id);
              }
              handleOpenAllChanges();
            }}
          >
            <span>查看变更</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}

      {activePlannerPlan !== null &&
      (activePlannerPlan.status === 'ready_to_merge' ||
        activePlannerPlan.status === 'merged' ||
        (activePlannerPlan.status === 'cancelled' && activePlannerPlan.approvedAt !== null)) ? (
        <PlanDeliveryCard
          plan={activePlannerPlan}
          detail={activePlannerPlanDetail}
          workspaceId={activePlannerPlan.workspaceId}
          channelId={activePlannerPlan.plannerChannelId}
          onOpenReview={() => {
            void useReviewStore
              .getState()
              .openReview(
                activePlannerPlan.id,
                activePlannerPlan.workspaceId,
                activePlannerPlan.plannerChannelId,
                { maximize: true },
              );
          }}
          onOpenSubtaskDrawer={(subId, intent) => openSubtaskDrawer(subId, intent)}
        />
      ) : null}

      {awaitingPlan !== null ? (
        <PlanApprovalCard
          plan={awaitingPlan}
          subtasks={awaitingPlanDetail?.subtasks ?? []}
          rosterMap={rosterMap}
          requirementCard={awaitingRequirementCard}
          clauseTrace={awaitingPlan.clauseTraceMatrix ?? null}
          autoApprovePlans={activeChannel.autoApprovePlans}
          autoApproveSaving={autoApproveSaving}
          autoApproveError={autoApproveErrorByChannel[activeChannel.id] ?? null}
          isDirtyTreeConflict={dirtyTreeConflictPlanId === awaitingPlan.id}
          mutating={mutatingPlan}
          onToggleAutoApprove={(enabled) => {
            if (autoApproveSaving) return;
            const targetChannelId = activeChannel.id;
            setAutoApproveSaving(true);
            setAutoApproveErrorByChannel((prev) => ({ ...prev, [targetChannelId]: null }));
            void updateChannel(targetChannelId, { autoApprovePlans: enabled })
              .catch((err) => {
                const msg =
                  err instanceof Error && err.message.trim().length > 0
                    ? err.message
                    : '更新自动批准设置失败，请重试。';
                setAutoApproveErrorByChannel((prev) => ({ ...prev, [targetChannelId]: msg }));
                pushNotification('error', '更新自动批准设置失败', msg);
              })
              .finally(() => setAutoApproveSaving(false));
          }}
          onApprove={(planId, baselineMode) => void handleApprovePlan(planId, baselineMode)}
          onRequestAdjust={handleRequestPlanAdjust}
          onCancel={(plan) => void handleCancelAwaitingPlan(plan)}
          onClearDirtyConflict={clearDirtyTreeConflict}
          onInspectRight={(planId) => {
            void useReviewStore
              .getState()
              .openReview(planId, activeChannel.workspaceId, activeChannel.id);
          }}
        />
      ) : null}

      {showTrn ? (
        <PrototypeTournamentPanel
          workspaceId={activeChannel.workspaceId}
          channelId={activeChannel.id}
          planId={activePlannerPlan?.id ?? awaitingPlan?.id ?? null}
          rosterAgents={rosterAgents}
          autoFetch={trn === 'open'}
          initialTournaments={typeof trn === 'object' ? [trn] : []}
          onClose={() => setTrn('off')}
        />
      ) : activeChannel.type === 'planner' && wsKind === 'git' ? (
        <div className="row-end">
          <Button size="sm" variant="ghost" onClick={() => setTrn('open')}>
            原型锦标赛
          </Button>
        </div>
      ) : null}
    </Fragment>
  );
}
