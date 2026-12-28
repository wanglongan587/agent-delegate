import type { Channel, Message, Subtask, TaskRoutingReceipt } from '@agent-delegate/contracts';
import {
  ArrowDown,
  GitBranch,
  Inbox,
  Maximize2,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { type ReactElement, useMemo, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import type { RunStreamBuffer } from '../../shared/state/types.js';
import { Badge, Button, EngineBrandIcon } from '../../shared/ui/index.js';
import { DelegationFlowModal } from './DelegationFlowModal.js';
import { StepStatusIcon } from './DelegationInspector.js';
import { buildDelegationTraceFrameFromReceipt } from './trace-model.js';
import { describeTopologyPattern, type TurnTraceStatus } from './trace-types.js';

interface DelegationLiveSidebarProps {
  readonly activeChannel: Channel | null;
  readonly messages: readonly Message[];
  readonly channelLiveStreams: readonly RunStreamBuffer[];
  readonly activePlanSubtasks?: readonly Subtask[];
  readonly pendingPermissionCount?: number;
}

interface ResolvedTopologyTarget {
  readonly receipt: TaskRoutingReceipt;
  readonly status: TurnTraceStatus;
  readonly isolationMode: 'local' | 'worktree';
  readonly startedAt: string | null;
  readonly messageId: number | null;
  readonly isPinnedHistorical: boolean;
}

export function DelegationLiveSidebar({
  activeChannel,
  messages,
  channelLiveStreams,
  activePlanSubtasks = [],
  pendingPermissionCount = 0,
}: DelegationLiveSidebarProps): ReactElement | null {
  const topologySidebarOpen = useAppStore((s) => s.topologySidebarOpen);
  const pinnedTopologySelection = useAppStore((s) => s.pinnedTopologySelection);
  const closeTopologySidebar = useAppStore((s) => s.closeTopologySidebar);
  const clearPinnedTopologySelection = useAppStore((s) => s.clearPinnedTopologySelection);
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);
  const latestRoutingReceiptByChannelId = useAppStore((s) => s.latestRoutingReceiptByChannelId);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);

  const [modalOpen, setModalOpen] = useState(false);

  const resolvedGroup = useMemo(() => {
    const wsKey = activeChannel?.workspaceId ?? selectedWorkspaceId ?? '__global__';
    return (
      activeRoutingGroupByScope[wsKey]?.group ??
      activeRoutingGroupByScope['__global__']?.group ??
      null
    );
  }, [activeChannel?.workspaceId, selectedWorkspaceId, activeRoutingGroupByScope]);

  const channelIsolation: 'local' | 'worktree' =
    activeChannel?.type === 'planner' && activeChannel.isolationMode === 'worktree'
      ? 'worktree'
      : 'local';

  const latestTarget = useMemo<ResolvedTopologyTarget | null>(() => {
    if (activeChannel === null) return null;
    const liveReceipt = latestRoutingReceiptByChannelId[activeChannel.id];
    if (liveReceipt !== undefined) {
      const activeStream = channelLiveStreams[channelLiveStreams.length - 1];
      const liveStatus: TurnTraceStatus = activeStream?.status === 'failed' ? 'failed' : 'running';
      return {
        receipt: liveReceipt,
        status: liveStatus,
        isolationMode: channelIsolation,
        startedAt: activeStream?.startedAt ?? null,
        messageId: null,
        isPinnedHistorical: false,
      };
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.metadata.routingReceipt !== undefined) {
        return {
          receipt: msg.metadata.routingReceipt,
          status: msg.senderType === 'system' ? 'failed' : 'completed',
          isolationMode: channelIsolation,
          startedAt: msg.createdAt,
          messageId: msg.id,
          isPinnedHistorical: false,
        };
      }
    }
    return null;
  }, [
    activeChannel,
    latestRoutingReceiptByChannelId,
    channelLiveStreams,
    channelIsolation,
    messages,
  ]);

  const target = useMemo<ResolvedTopologyTarget | null>(() => {
    if (activeChannel === null) return null;
    if (
      pinnedTopologySelection !== null &&
      pinnedTopologySelection.channelId === activeChannel.id
    ) {
      const pinnedMsgId = pinnedTopologySelection.messageId ?? null;
      // Pinning a live turn (messageId === null) follows the channel's live/latest turn automatically.
      if (pinnedMsgId === null && latestTarget !== null) {
        return latestTarget;
      }
      const isHistorical =
        latestTarget !== null && pinnedMsgId !== null && pinnedMsgId !== latestTarget.messageId;
      return {
        receipt: pinnedTopologySelection.receipt,
        status: pinnedTopologySelection.turnStatus,
        isolationMode: pinnedTopologySelection.isolationMode ?? channelIsolation,
        startedAt: pinnedTopologySelection.startedAt ?? null,
        messageId: pinnedMsgId,
        isPinnedHistorical: isHistorical,
      };
    }
    return latestTarget;
  }, [activeChannel, pinnedTopologySelection, latestTarget, channelIsolation]);

  const frame = useMemo(() => {
    if (target === null) return null;
    return buildDelegationTraceFrameFromReceipt(target.receipt, {
      group: resolvedGroup,
      rosterAgents,
      entryNodeId: 'e_chat',
      turnStatus: target.status,
      isolationMode: target.isolationMode,
      startedAt: target.startedAt,
    });
  }, [target, resolvedGroup, rosterAgents]);

  if (!topologySidebarOpen) return null;

  const statusBadge =
    target === null
      ? { variant: 'default' as const, label: '待命' }
      : pendingPermissionCount > 0 && !target.isPinnedHistorical
        ? { variant: 'warning' as const, label: '待审批' }
        : target.status === 'running'
          ? { variant: 'info' as const, label: '执行中' }
          : target.status === 'failed'
            ? { variant: 'danger' as const, label: '执行失败' }
            : { variant: 'success' as const, label: '已完成' };

  const pattern = target ? describeTopologyPattern(target.receipt) : null;
  const execNodeTone =
    target === null
      ? 'pending'
      : pendingPermissionCount > 0 && !target.isPinnedHistorical
        ? 'attend'
        : target.status === 'failed'
          ? 'del'
          : target.status === 'completed'
            ? 'add'
            : 'active';
  const deliveryNodeTone =
    target === null
      ? 'pending'
      : target.status === 'completed'
        ? 'add'
        : target.status === 'failed'
          ? 'blocked'
          : 'pending';
  const completedSubtaskCount = activePlanSubtasks.filter(
    (s) => s.status === 'merged' || s.status === 'awaiting_review',
  ).length;
  const runningSubtaskCount = activePlanSubtasks.filter((s) => s.status === 'running').length;

  return (
    <aside
      id="delegation-live-sidebar"
      className="df-live-sidebar"
      data-testid="delegation-live-sidebar"
      aria-label="实时委派拓扑边栏"
    >
      <header className="df-live-sidebar__header">
        <div className="df-live-sidebar__title-group">
          <GitBranch size={15} strokeWidth={1.6} aria-hidden="true" />
          <strong className="df-live-sidebar__title">实时委派拓扑</strong>
          <Badge variant={statusBadge.variant}>{statusBadge.label}</Badge>
        </div>
        <div className="df-live-sidebar__header-actions">
          {target !== null ? (
            <Button
              size="sm"
              variant="ghost"
              data-act="df-sidebar-expand-modal"
              onClick={() => setModalOpen(true)}
            >
              <Maximize2 size={13} strokeWidth={1.6} />
              <span>放大画布</span>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            aria-label="收起拓扑边栏"
            data-act="df-sidebar-close"
            onClick={closeTopologySidebar}
          >
            <X size={14} strokeWidth={1.6} />
          </Button>
        </div>
      </header>

      <div className="df-live-sidebar__body">
        {target !== null && frame !== null && pattern !== null ? (
          <>
            {target.isPinnedHistorical ? (
              <div className="df-live-sidebar__pinned-banner">
                <span>当前正在查看历史回合的委派路径</span>
                <Button
                  size="sm"
                  variant="ghost"
                  data-act="df-sidebar-follow-latest"
                  onClick={clearPinnedTopologySelection}
                >
                  <RotateCcw size={13} strokeWidth={1.6} />
                  <span>切回最新</span>
                </Button>
              </div>
            ) : null}

            <section className="df-live-sidebar__card" aria-label="当前委派拓扑图">
              <div className="df-live-sidebar__pattern-row">
                <span className="df-live-sidebar__pattern-label">{pattern.label}</span>
                {target.receipt.manualOverride ? <Badge variant="info">本轮手选</Badge> : null}
              </div>
              <p className="df-live-sidebar__pattern-desc">{pattern.description}</p>
              <div className="df-mini-topo" data-testid="df-sidebar-mini-topo">
                <div className="df-mini-node is-add">
                  <span className="df-monogram">TR</span>
                  <div className="df-mini-node__text">
                    <span className="df-mini-node__title">任务分诊路由</span>
                    <span className="df-mini-node__sub">
                      {target.receipt.matchedRuleIndex !== null &&
                      target.receipt.matchedRuleName !== null
                        ? `#${target.receipt.matchedRuleIndex} ${target.receipt.matchedRuleName}`
                        : target.receipt.tier === 'L0'
                          ? 'L0 直达快轨'
                          : '自动委派匹配'}
                    </span>
                  </div>
                </div>
                <div className="df-mini-arrow" aria-hidden="true">
                  <ArrowDown size={12} strokeWidth={1.8} />
                  <span>{pattern.shortLabel}</span>
                </div>
                <div className={`df-mini-node is-${execNodeTone}`}>
                  <span className="df-monogram">
                    {(
                      target.receipt.selectedRoleMonogram ||
                      target.receipt.selectedRoleName.slice(0, 2)
                    ).toUpperCase()}
                  </span>
                  <div className="df-mini-node__text">
                    <span className="df-mini-node__title">
                      {target.receipt.selectedRoleName}
                      {target.receipt.readOnly ? ' · 只读' : ''}
                    </span>
                    <span
                      className="df-mini-node__sub mono"
                      title={`${adapterDisplayName(target.receipt.selectedAdapterId)}${target.receipt.selectedModel ? ` · ${target.receipt.selectedModel}` : ''}${target.receipt.selectedEffort ? ` (${target.receipt.selectedEffort})` : ''}`}
                    >
                      <EngineBrandIcon adapterId={target.receipt.selectedAdapterId} size={12} />
                      <span>
                        {adapterDisplayName(target.receipt.selectedAdapterId)}
                        {target.receipt.selectedModel ? ` · ${target.receipt.selectedModel}` : ''}
                        {target.receipt.selectedEffort ? ` (${target.receipt.selectedEffort})` : ''}
                      </span>
                    </span>
                  </div>
                  <span className="df-status-dot" aria-hidden="true" />
                </div>

                {target.receipt.executionMode === 'planner_dag' ? (
                  <>
                    <div className="df-mini-arrow" aria-hidden="true">
                      <ArrowDown size={12} strokeWidth={1.8} />
                      <span>DAG 子任务并行</span>
                    </div>
                    <div
                      className={`df-mini-node is-${runningSubtaskCount > 0 ? 'active' : activePlanSubtasks.length > 0 && completedSubtaskCount === activePlanSubtasks.length ? 'add' : 'pending'}`}
                    >
                      <span className="df-monogram">DG</span>
                      <div className="df-mini-node__text">
                        <span className="df-mini-node__title">
                          {activePlanSubtasks.length > 0
                            ? `并行子任务（${completedSubtaskCount}/${activePlanSubtasks.length} 完成）`
                            : '主规划器拆解并行子任务'}
                        </span>
                        <span className="df-mini-node__sub">
                          {runningSubtaskCount > 0
                            ? `正在执行 ${runningSubtaskCount} 个子任务`
                            : '独立 Worktree 隔离执行并汇流'}
                        </span>
                      </div>
                    </div>
                  </>
                ) : null}

                {pendingPermissionCount > 0 && !target.isPinnedHistorical ? (
                  <div className="df-mini-node is-attend" data-testid="df-sidebar-permission-alert">
                    <span className="df-monogram">
                      <Inbox size={12} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                    <div className="df-mini-node__text">
                      <span className="df-mini-node__title">
                        需要你审批 ({pendingPermissionCount})
                      </span>
                      <span className="df-mini-node__sub">
                        越界权限已挂起，请前往收件箱放行或拒绝
                      </span>
                    </div>
                  </div>
                ) : null}

                <div className="df-mini-arrow" aria-hidden="true">
                  <ArrowDown size={12} strokeWidth={1.8} />
                  <span>
                    {target.isolationMode === 'worktree' ||
                    target.receipt.executionMode === 'planner_dag'
                      ? 'Worktree 汇流'
                      : '回写产出'}
                  </span>
                </div>
                <div className={`df-mini-node is-${deliveryNodeTone}`}>
                  <span className="df-monogram">
                    {target.isolationMode === 'worktree' ||
                    target.receipt.executionMode === 'planner_dag'
                      ? 'WT'
                      : 'DF'}
                  </span>
                  <div className="df-mini-node__text">
                    <span className="df-mini-node__title">
                      {target.isolationMode === 'worktree' ||
                      target.receipt.executionMode === 'planner_dag'
                        ? 'Worktree 隔离汇流与审阅'
                        : '对话产出与变更追踪'}
                    </span>
                    <span className="df-mini-node__sub">
                      {target.status === 'completed'
                        ? '本轮已落库并完成工作区核验'
                        : target.status === 'failed'
                          ? '执行失败或被工作区保护拦截'
                          : '等待当前引擎执行完成'}
                    </span>
                  </div>
                </div>

                {target.receipt.verifyReviewerRoleName ? (
                  <div
                    className={`df-mini-node is-${target.status === 'failed' ? 'blocked' : 'review'}`}
                  >
                    <span className="df-monogram">
                      <ShieldCheck size={12} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                    <div className="df-mini-node__text">
                      <span className="df-mini-node__title">
                        完工后复核 · {target.receipt.verifyReviewerRoleName}
                      </span>
                      <span className="df-mini-node__sub">干净只读上下文自动核验本轮 Diff</span>
                    </div>
                  </div>
                ) : null}
              </div>
              <div className="df-inspector__kv">
                <span className="df-k">工作模式</span>
                <span className="df-v">
                  {target.isolationMode === 'worktree' ? '独立 Worktree 隔离' : '本地工作区'}
                </span>
                <span className="df-k">分诊耗时</span>
                <span className="df-v mono">
                  {target.receipt.tier} · {target.receipt.latencyMs}ms
                </span>
              </div>
            </section>

            <section className="df-live-sidebar__card" aria-label="实时执行进度">
              <div className="df-inspector__block-title">委派与执行进度</div>
              <ol className="df-step-list">
                {frame.steps.map((s) => (
                  <li key={s.step} className={`df-step-item is-${s.status}`}>
                    <StepStatusIcon status={s.status} />
                    <div className="df-step-item__body">
                      <div className="df-step-item__head">
                        <span className="df-step-item__title">{s.title}</span>
                        {s.meta ? <span className="df-step-item__meta mono">{s.meta}</span> : null}
                      </div>
                      <div className="df-step-item__detail">{s.detail}</div>
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            <details className="df-inspector__details">
              <summary>查看技术回执 (JSON)</summary>
              <pre className="df-inspector__code">{JSON.stringify(target.receipt, null, 2)}</pre>
            </details>

            <div className="df-live-sidebar__footer">
              <Button size="sm" variant="ghost" onClick={openRoutingStudio}>
                <SlidersHorizontal size={13} strokeWidth={1.6} />
                <span>微调路由规则</span>
              </Button>
            </div>
          </>
        ) : (
          <div className="df-live-sidebar__empty">
            <GitBranch size={22} strokeWidth={1.5} aria-hidden="true" />
            <strong>等待本频道发起委派</strong>
            <p>
              发送一条任务后，这里会实时展示当前使用的委派拓扑类型、命中规则、执行角色与引擎进度。
            </p>
            {resolvedGroup !== null ? (
              <div className="df-live-sidebar__group-meta">
                <span>当前路由组：{resolvedGroup.name}</span>
                <span>已启用 {resolvedGroup.rules.filter((r) => r.enabled).length} 条规则</span>
              </div>
            ) : null}
            <Button size="sm" variant="secondary" onClick={openRoutingStudio}>
              <SlidersHorizontal size={13} strokeWidth={1.6} />
              <span>配置委派路由组</span>
            </Button>
          </div>
        )}
      </div>

      {target !== null ? (
        <DelegationFlowModal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          mode="conversation"
          workspaceId={activeChannel?.workspaceId ?? selectedWorkspaceId}
          group={resolvedGroup}
          rosterAgents={rosterAgents}
          doctorReport={doctorReport}
          driversModels={driversModels}
          initialReceipt={target.receipt}
          turnStatus={target.status}
          isolationMode={target.isolationMode}
          startedAt={target.startedAt}
          channelId={activeChannel?.id ?? null}
          messageId={target.messageId}
          hidePinAction
        />
      ) : null}
    </aside>
  );
}
