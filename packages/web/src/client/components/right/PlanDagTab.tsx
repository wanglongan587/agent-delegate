import {
  ADAPTER_IDS,
  type AdapterId,
  type ExecutionPlan,
  type ExecutionPlanStatus,
  type RosterAgent,
  type Subtask,
  type SubtaskRun,
  type SubtaskStatus,
  type WorktreeBaselineMode,
} from '@agent-delegate/shared';
import {
  Background,
  Controls,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  type NodeTypes,
  Position,
  ReactFlow,
  ReactFlowProvider,
} from '@xyflow/react';
import {
  CheckCircle2,
  ExternalLink,
  FileCode2,
  GitFork,
  LayoutGrid,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Square,
  UserCheck,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Badge, type BadgeVariant, Button, EmptyState } from '../ui/index.js';

export interface PlanDagTabProps {
  readonly onInspectSubtaskLogs?: (subtaskId: string) => void;
  readonly onInspectSubtaskDiff?: (subtaskId: string) => void;
}

type DagViewMode = 'dag' | 'kanban';

interface SubtaskNodeData extends Record<string, unknown> {
  readonly subtask: Subtask;
  readonly assigneeLabel: string;
  readonly adapterId: AdapterId;
  readonly isEphemeral: boolean;
  readonly runCount: number;
  readonly layer: number;
  readonly isSelected: boolean;
}

type SubtaskDagNodeType = Node<SubtaskNodeData, 'subtask'>;

function isSubtaskNodeData(value: Record<string, unknown>): value is SubtaskNodeData {
  return (
    typeof value['assigneeLabel'] === 'string' &&
    typeof value['adapterId'] === 'string' &&
    typeof value['isEphemeral'] === 'boolean' &&
    typeof value['runCount'] === 'number' &&
    typeof value['layer'] === 'number' &&
    typeof value['isSelected'] === 'boolean' &&
    typeof value['subtask'] === 'object' &&
    value['subtask'] !== null
  );
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function planStatusVariant(status: ExecutionPlanStatus): BadgeVariant {
  switch (status) {
    case 'merged':
    case 'ready_to_merge':
      return 'success';
    case 'running':
      return 'info';
    case 'awaiting_approval':
    case 'paused':
      return 'warning';
    case 'failed':
    case 'cancelled':
      return 'danger';
    case 'draft':
      return 'default';
  }
}

function subtaskStatusVariant(status: SubtaskStatus): BadgeVariant {
  switch (status) {
    case 'merged':
      return 'success';
    case 'running':
    case 'ready':
      return 'info';
    case 'awaiting_review':
      return 'purple';
    case 'changes_requested':
    case 'paused':
    case 'rate_limited':
      return 'warning';
    case 'merge_conflict':
    case 'failed':
    case 'cancelled':
      return 'danger';
    case 'pending':
      return 'default';
  }
}

function formatPlanStatus(status: ExecutionPlanStatus): string {
  switch (status) {
    case 'draft':
      return '草稿';
    case 'awaiting_approval':
      return '待审批';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'ready_to_merge':
      return '待合入';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatSubtaskStatus(status: SubtaskStatus): string {
  switch (status) {
    case 'pending':
      return '等待依赖';
    case 'ready':
      return '就绪';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'awaiting_review':
      return '待验收';
    case 'changes_requested':
      return '待修订';
    case 'merge_conflict':
      return '合并冲突';
    case 'rate_limited':
      return '限流等待';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatBaselineMode(mode: WorktreeBaselineMode): string {
  switch (mode) {
    case 'clean_head':
      return '干净 HEAD 基线';
    case 'dirty_snapshot':
      return '脏工作区快照';
  }
}

function SubtaskDagNode({ data }: NodeProps): ReactElement {
  if (!isSubtaskNodeData(data)) {
    return <div className="dag-node">子任务</div>;
  }
  const { subtask, assigneeLabel, adapterId, isEphemeral, runCount, layer, isSelected } = data;
  const shownPaths = subtask.allowPaths.slice(0, 2);
  const extraPaths = subtask.allowPaths.length - shownPaths.length;

  return (
    <div
      className={isSelected ? 'dag-node selected' : 'dag-node'}
      data-subtask-id={subtask.id}
    >
      <Handle type="target" position={Position.Top} />
      <div className="row-between">
        <strong className="text-sm truncate">{subtask.title}</strong>
        <Badge variant={subtaskStatusVariant(subtask.status)}>
          {formatSubtaskStatus(subtask.status)}
        </Badge>
      </div>
      <div className="row-wrap">
        <Badge variant="info">Layer {layer}</Badge>
        <Badge adapterId={adapterId}>{assigneeLabel}</Badge>
        {isEphemeral ? <Badge variant="purple">临时专家</Badge> : null}
        <Badge>{runCount} 次运行</Badge>
      </div>
      {shownPaths.length > 0 ? (
        <div className="row-wrap">
          {shownPaths.map((p) => (
            <Badge key={p} className="mono">
              {p}
            </Badge>
          ))}
          {extraPaths > 0 ? <Badge>+{extraPaths}</Badge> : null}
        </div>
      ) : null}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  subtask: SubtaskDagNode,
};

export function computeTopologicalDepths(
  subtasks: readonly Subtask[],
): ReadonlyMap<string, number> {
  const byId = new Map<string, Subtask>();
  for (const st of subtasks) {
    byId.set(st.id, st);
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();

  function getDepth(id: string): number {
    const cached = depths.get(id);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(id)) {
      return 0;
    }
    visiting.add(id);
    const st = byId.get(id);
    let maxParent = -1;
    if (st !== undefined) {
      for (const depId of st.dependsOn) {
        if (byId.has(depId)) {
          maxParent = Math.max(maxParent, getDepth(depId));
        }
      }
    }
    visiting.delete(id);
    const depth = maxParent + 1;
    depths.set(id, depth);
    return depth;
  }

  for (const st of subtasks) {
    getDepth(st.id);
  }
  return depths;
}

function resolveAssignee(
  subtask: Subtask,
  rosterMap: ReadonlyMap<string, RosterAgent>,
): { readonly label: string; readonly adapterId: AdapterId; readonly isEphemeral: boolean } {
  if (subtask.assigneeRosterId !== null) {
    const agent = rosterMap.get(subtask.assigneeRosterId);
    if (agent !== undefined) {
      return { label: agent.displayName, adapterId: agent.adapterId, isEphemeral: false };
    }
    return { label: subtask.assigneeRosterId, adapterId: 'claude-code', isEphemeral: false };
  }
  if (subtask.ephemeralSpec !== null) {
    return {
      label: subtask.ephemeralSpec.displayName,
      adapterId: subtask.ephemeralSpec.adapterId,
      isEphemeral: true,
    };
  }
  return { label: '未指派', adapterId: 'claude-code', isEphemeral: false };
}

const KANBAN_LANES: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly statuses: readonly SubtaskStatus[];
}> = [
  { id: 'queued', label: '排队 / 就绪', statuses: ['pending', 'ready', 'paused', 'rate_limited'] },
  {
    id: 'active',
    label: '执行 / 验收中',
    statuses: ['running', 'awaiting_review', 'changes_requested', 'merge_conflict'],
  },
  { id: 'done', label: '已合入 / 已终止', statuses: ['merged', 'failed', 'cancelled'] },
];

export function PlanDagTab({
  onInspectSubtaskLogs,
  onInspectSubtaskDiff,
}: PlanDagTabProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);

  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const pausePlan = usePlanStore((s) => s.pausePlan);
  const resumePlan = usePlanStore((s) => s.resumePlan);
  const cancelPlan = usePlanStore((s) => s.cancelPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);
  const reassignSubtask = usePlanStore((s) => s.reassignSubtask);

  const [viewMode, setViewMode] = useState<DagViewMode>('dag');
  const [cleanupOnCancel, setCleanupOnCancel] = useState(true);
  const [continueFeedback, setContinueFeedback] = useState('');
  const [continuePrompt, setContinuePrompt] = useState('');
  const [resetSession, setResetSession] = useState(false);

  const [reassignOpen, setReassignOpen] = useState(false);
  const [reassignKind, setReassignKind] = useState<'roster' | 'ephemeral'>('roster');
  const [reassignRosterId, setReassignRosterId] = useState('');
  const [ephName, setEphName] = useState('');
  const [ephAdapter, setEphAdapter] = useState<AdapterId>('codex');
  const [ephModel, setEphModel] = useState('');
  const [ephPersona, setEphPersona] = useState('');
  const [reassignFeedback, setReassignFeedback] = useState('');
  const [keepChanges, setKeepChanges] = useState(true);
  const [subtaskBusy, setSubtaskBusy] = useState(false);
  const [steeringError, setSteeringError] = useState<string | null>(null);

  const workspacePlans: readonly ExecutionPlan[] =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];

  const activeChannel = useMemo(() => {
    if (selectedChannelId === null) {
      return null;
    }
    for (const list of Object.values(channelsByWorkspace)) {
      const found = list.find((c) => c.id === selectedChannelId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);

  const effectivePlanId =
    selectedPlanId ??
    (activeChannel?.type === 'planner' ? activeChannel.activePlanId : null) ??
    workspacePlans[0]?.id ??
    null;

  const detail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;
  const plan =
    detail?.plan ?? workspacePlans.find((p) => p.id === effectivePlanId) ?? null;

  useEffect(() => {
    if (effectivePlanId !== null && detail === undefined) {
      void selectPlan(effectivePlanId).catch((err) => {
        pushNotification(
          'warning',
          '计划详情加载提示',
          err instanceof Error ? err.message : '无法加载执行计划详情。',
        );
      });
    }
  }, [effectivePlanId, detail, selectPlan, pushNotification]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const enabledRoster = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);

  useEffect(() => {
    if (reassignRosterId.length === 0 && enabledRoster[0] !== undefined) {
      setReassignRosterId(enabledRoster[0].id);
    }
  }, [enabledRoster, reassignRosterId]);

  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];

  const subtaskTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const st of subtasks) {
      map.set(st.id, st.title);
    }
    return map;
  }, [subtasks]);

  const runsBySubtask = useMemo(() => {
    const map = new Map<string, SubtaskRun[]>();
    for (const run of runs) {
      const list = map.get(run.subtaskId);
      if (list !== undefined) {
        list.push(run);
      } else {
        map.set(run.subtaskId, [run]);
      }
    }
    return map;
  }, [runs]);

  const depths = useMemo(() => computeTopologicalDepths(subtasks), [subtasks]);

  const topologicalLayers = useMemo(() => {
    const byLayer = new Map<number, Subtask[]>();
    for (const st of subtasks) {
      const depth = depths.get(st.id) ?? 0;
      const bucket = byLayer.get(depth);
      if (bucket !== undefined) {
        bucket.push(st);
      } else {
        byLayer.set(depth, [st]);
      }
    }
    return Array.from(byLayer.entries())
      .sort(([a], [b]) => a - b)
      .map(([layer, items]) => ({ layer, items }));
  }, [subtasks, depths]);

  const dagNodes: SubtaskDagNodeType[] = useMemo(() => {
    const layerCounts = new Map<number, number>();
    return subtasks.map((st) => {
      const depth = depths.get(st.id) ?? 0;
      const col = layerCounts.get(depth) ?? 0;
      layerCounts.set(depth, col + 1);
      const assignee = resolveAssignee(st, rosterMap);
      const runCount = runsBySubtask.get(st.id)?.length ?? 0;
      return {
        id: st.id,
        type: 'subtask',
        position: { x: col * 240 + 20, y: depth * 150 + 20 },
        data: {
          subtask: st,
          assigneeLabel: assignee.label,
          adapterId: assignee.adapterId,
          isEphemeral: assignee.isEphemeral,
          runCount,
          layer: depth,
          isSelected: st.id === selectedSubtaskId,
        },
      };
    });
  }, [subtasks, depths, rosterMap, runsBySubtask, selectedSubtaskId]);

  const dagEdges: Edge[] = useMemo(() => {
    const ids = new Set(subtasks.map((st) => st.id));
    const edges: Edge[] = [];
    for (const st of subtasks) {
      for (const depId of st.dependsOn) {
        if (ids.has(depId)) {
          edges.push({
            id: `${depId}->${st.id}`,
            source: depId,
            target: st.id,
            animated: st.status === 'running',
            markerEnd: { type: MarkerType.ArrowClosed },
          });
        }
      }
    }
    return edges;
  }, [subtasks]);

  const selectedSubtask =
    subtasks.find((st) => st.id === selectedSubtaskId) ?? subtasks[0] ?? null;

  useEffect(() => {
    setSteeringError(null);
  }, [selectedSubtask?.id]);

  if (plan === null) {
    return (
      <div className="workbench-body workbench-empty-pad">
        <EmptyState
          icon={<GitFork size={26} />}
          title="暂未选择执行计划"
          description="在规划频道中让规划者提出执行计划后，即可在此查看分层 DAG 图并干预子任务。"
        />
      </div>
    );
  }

  async function handlePausePlan(): Promise<void> {
    if (plan === null) return;
    try {
      await pausePlan(plan.id, { abortRunningSubtasks: false });
      pushNotification('info', '计划已暂停', `已暂停“${plan.title}”。`);
    } catch (err) {
      pushNotification('error', '暂停失败', err instanceof Error ? err.message : '暂停计划失败。');
    }
  }

  async function handleResumePlan(): Promise<void> {
    if (plan === null) return;
    try {
      await resumePlan(plan.id);
      pushNotification('success', '计划已继续', `已继续执行“${plan.title}”。`);
    } catch (err) {
      pushNotification('error', '继续失败', err instanceof Error ? err.message : '继续计划失败。');
    }
  }

  async function handleCancelPlan(): Promise<void> {
    if (plan === null) return;
    try {
      await cancelPlan(plan.id, { cleanupWorktrees: cleanupOnCancel });
      pushNotification('warning', '计划已取消', `已取消“${plan.title}”。`);
    } catch (err) {
      pushNotification('error', '取消失败', err instanceof Error ? err.message : '取消计划失败。');
    }
  }

  async function handlePauseSubtask(subtaskId: string): Promise<void> {
    setSubtaskBusy(true);
    setSteeringError(null);
    try {
      await pauseSubtask(subtaskId);
      pushNotification('info', '子任务已暂停', `已暂停子任务 ${subtaskId}。`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : '暂停子任务失败。');
    } finally {
      setSubtaskBusy(false);
    }
  }

  async function handleContinueSubtask(subtaskId: string): Promise<void> {
    setSubtaskBusy(true);
    setSteeringError(null);
    try {
      await continueSubtask(subtaskId, {
        ...(continueFeedback.trim().length > 0 ? { feedback: continueFeedback.trim() } : {}),
        ...(continuePrompt.trim().length > 0 ? { prompt: continuePrompt.trim() } : {}),
        ...(resetSession ? { resetSession: true } : {}),
      });
      setContinueFeedback('');
      setContinuePrompt('');
      setResetSession(false);
      pushNotification('success', '子任务已继续', `已继续执行子任务 ${subtaskId}。`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : '继续子任务失败。');
    } finally {
      setSubtaskBusy(false);
    }
  }

  async function handleReassignSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (selectedSubtask === null) return;
    setSteeringError(null);

    if (reassignKind === 'roster' && reassignRosterId.trim().length === 0) {
      setSteeringError('请选择要重派的常驻 Agent。');
      return;
    }
    if (
      reassignKind === 'ephemeral' &&
      (ephName.trim().length === 0 || ephPersona.trim().length === 0)
    ) {
      setSteeringError('临时专家需要填写名称和角色提示词。');
      return;
    }

    setSubtaskBusy(true);
    try {
      await reassignSubtask(selectedSubtask.id, {
        ...(reassignKind === 'roster'
          ? { assigneeRosterId: reassignRosterId }
          : {
              ephemeralSpec: {
                displayName: ephName.trim(),
                adapterId: ephAdapter,
                ...(ephModel.trim().length > 0 ? { model: ephModel.trim() } : {}),
                personaPrompt: ephPersona.trim(),
                skillIds: [],
              },
            }),
        keepChanges,
        ...(reassignFeedback.trim().length > 0 ? { feedback: reassignFeedback.trim() } : {}),
      });
      setReassignOpen(false);
      setReassignFeedback('');
      pushNotification('success', '子任务已重派', `已重派“${selectedSubtask.title}”。`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : '重派子任务失败。');
    } finally {
      setSubtaskBusy(false);
    }
  }

  const isTerminalPlan = plan.status === 'merged' || plan.status === 'cancelled';

  return (
    <div className="workbench-body workbench-body-scroll">
      {/* Plan Header & Controls */}
      <div className="workbench-panel-header">
        <div className="row-between">
          {workspacePlans.length > 1 ? (
            <select
              aria-label="选择执行计划"
              className="select select-compact flex-1"
              value={plan.id}
              onChange={(e) => {
                void selectPlan(e.target.value);
              }}
            >
              {workspacePlans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}（{formatPlanStatus(p.status)}）
                </option>
              ))}
            </select>
          ) : (
            <strong className="text-base truncate">{plan.title}</strong>
          )}
          <Badge variant={planStatusVariant(plan.status)}>{formatPlanStatus(plan.status)}</Badge>
        </div>

        <div className="row-wrap">
          {plan.targetBranch ? (
            <Badge className="mono badge-wrap">目标分支: {plan.targetBranch}</Badge>
          ) : null}
          {plan.baselineMode ? <Badge>{formatBaselineMode(plan.baselineMode)}</Badge> : null}
          {plan.dirtySnapshotCommit ? (
            <Badge variant="warning" className="mono">
              快照: {plan.dirtySnapshotCommit.slice(0, 7)}
            </Badge>
          ) : null}
          {plan.integrationBranch ? (
            <Badge variant="info" className="mono badge-wrap">
              {plan.integrationBranch}
            </Badge>
          ) : null}
        </div>

        {plan.status === 'ready_to_merge' || (plan.prUrl && isSafeHttpUrl(plan.prUrl)) ? (
          <div className="status-banner success" role="status">
            <div className="row-wrap">
              <CheckCircle2 size={14} className="text-success shrink-0" />
              <span className="text-sm font-medium">
                {plan.status === 'ready_to_merge'
                  ? '全部子任务已合流就绪，可前往总 Diff 验收合入或创建 PR。'
                  : '已关联 Pull Request'}
              </span>
            </div>
            <div className="row-xs">
              {plan.prUrl && isSafeHttpUrl(plan.prUrl) ? (
                <a
                  href={plan.prUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="badge badge-success badge-interactive"
                >
                  <ExternalLink size={11} />
                  <span>PR{plan.prNumber ? ` #${plan.prNumber}` : ''}</span>
                </a>
              ) : null}
              <Button size="sm" variant="primary" onClick={() => setRightTab('diff')}>
                去验收总 Diff
              </Button>
            </div>
          </div>
        ) : null}

        <div className="row-between-wrap">
          <div className="row-wrap">
            {plan.status === 'running' ? (
              <Button
                size="sm"
                loading={mutatingPlan}
                onClick={() => {
                  void handlePausePlan();
                }}
              >
                <Pause size={12} />
                <span>暂停计划</span>
              </Button>
            ) : null}
            {plan.status === 'paused' ? (
              <Button
                size="sm"
                variant="primary"
                loading={mutatingPlan}
                onClick={() => {
                  void handleResumePlan();
                }}
              >
                <Play size={12} />
                <span>继续计划</span>
              </Button>
            ) : null}
            {!isTerminalPlan ? (
              <>
                <Button
                  size="sm"
                  variant="danger"
                  loading={mutatingPlan}
                  onClick={() => {
                    void handleCancelPlan();
                  }}
                >
                  <Square size={12} />
                  <span>取消计划</span>
                </Button>
                <label className="checkbox-label-xs">
                  <input
                    type="checkbox"
                    checked={cleanupOnCancel}
                    onChange={(e) => setCleanupOnCancel(e.target.checked)}
                  />
                  <span>同时清理 Worktree</span>
                </label>
              </>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-label="刷新计划"
              onClick={() => {
                void selectPlan(plan.id);
              }}
            >
              <RefreshCw size={12} />
            </Button>
          </div>

          <div className="tabs-row compact">
            <button
              type="button"
              className={`tab-pill${viewMode === 'dag' ? ' active' : ''}`}
              aria-pressed={viewMode === 'dag'}
              onClick={() => setViewMode('dag')}
            >
              <GitFork size={12} /> DAG 图
            </button>
            <button
              type="button"
              className={`tab-pill${viewMode === 'kanban' ? ' active' : ''}`}
              aria-pressed={viewMode === 'kanban'}
              onClick={() => setViewMode('kanban')}
            >
              <LayoutGrid size={12} /> 看板
            </button>
          </div>
        </div>
      </div>

      {/* Topological Layered DAG + ReactFlow Canvas OR Kanban */}
      {subtasks.length === 0 ? (
        <div className="workbench-empty-pad">
          <EmptyState
            title="计划中暂无子任务"
            description="等待该执行计划生成子任务列表。"
          />
        </div>
      ) : viewMode === 'dag' ? (
        <>
          {/* Topological Layered Breakdown (Layer 0 / Layer 1 / ...) */}
          <section className="dag-layers" aria-label="拓扑分层 DAG">
            {topologicalLayers.map(({ layer, items }) => (
              <div key={layer} className="dag-layer-band" data-dag-layer={layer}>
                <div className="dag-layer-header">
                  <span className="uppercase-label">
                    Layer {layer}
                    {layer === 0 ? ' · 起始并行层' : ' · 依赖下游层'}
                  </span>
                  <Badge>{items.length} 个子任务</Badge>
                </div>
                <div className="dag-layer-nodes">
                  {items.map((st) => {
                    const assignee = resolveAssignee(st, rosterMap);
                    const runCount = runsBySubtask.get(st.id)?.length ?? 0;
                    const isSelected = selectedSubtask?.id === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        className={`dag-layer-card${isSelected ? ' selected' : ''}`}
                        onClick={() => selectSubtask(st.id)}
                      >
                        <div className="row-between">
                          <strong className="text-sm truncate">{st.title}</strong>
                          <Badge variant={subtaskStatusVariant(st.status)}>
                            {formatSubtaskStatus(st.status)}
                          </Badge>
                        </div>
                        <div className="row-wrap">
                          <Badge adapterId={assignee.adapterId}>{assignee.label}</Badge>
                          {assignee.isEphemeral ? <Badge variant="purple">临时专家</Badge> : null}
                          <Badge>{runCount} 次运行</Badge>
                        </div>
                        {st.dependsOn.length > 0 ? (
                          <div className="row-wrap">
                            {st.dependsOn.map((depId) => (
                              <Badge key={depId} variant="purple">
                                ↳ {subtaskTitleMap.get(depId) ?? depId}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </section>

          {/* Interactive ReactFlow Graph Canvas */}
          <div className="dag-canvas">
            <ReactFlowProvider initialWidth={440} initialHeight={280}>
              <ReactFlow
                nodes={dagNodes}
                edges={dagEdges}
                nodeTypes={NODE_TYPES}
                onNodeClick={(_event, node) => selectSubtask(node.id)}
                fitView
                fitViewOptions={{ padding: 0.2 }}
                nodesDraggable={false}
                nodesConnectable={false}
                proOptions={{ hideAttribution: true }}
              >
                <Background />
                <Controls showInteractive={false} />
              </ReactFlow>
            </ReactFlowProvider>
          </div>
        </>
      ) : (
        <div className="kanban-board" aria-label="看板视图">
          {KANBAN_LANES.map((lane) => {
            const laneSubtasks = subtasks.filter((st) => lane.statuses.includes(st.status));
            return (
              <div key={lane.id} className="stack-sm">
                <div className="row-between">
                  <strong className="uppercase-label">{lane.label}</strong>
                  <Badge>{laneSubtasks.length}</Badge>
                </div>
                {laneSubtasks.map((st) => {
                  const assignee = resolveAssignee(st, rosterMap);
                  const runCount = runsBySubtask.get(st.id)?.length ?? 0;
                  const isSelected = selectedSubtask?.id === st.id;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      className={`subtask-card${isSelected ? ' selected' : ''}`}
                      onClick={() => selectSubtask(st.id)}
                    >
                      <div className="row-between">
                        <strong className="text-sm">{st.title}</strong>
                        <Badge variant={subtaskStatusVariant(st.status)}>
                          {formatSubtaskStatus(st.status)}
                        </Badge>
                      </div>
                      <div className="row-wrap">
                        <Badge adapterId={assignee.adapterId}>{assignee.label}</Badge>
                        <Badge>层级 {depths.get(st.id) ?? 0}</Badge>
                        <Badge>{runCount} 次运行</Badge>
                      </div>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Subtask Detail & Mid-Flight Steering */}
      {selectedSubtask !== null ? (
        <section
          aria-label={`子任务详情：${selectedSubtask.title}`}
          className="workbench-panel-section"
        >
          <div className="row-between-wrap">
            <div className="row-wrap">
              <strong className="text-base">{selectedSubtask.title}</strong>
              <Badge variant={subtaskStatusVariant(selectedSubtask.status)}>
                {formatSubtaskStatus(selectedSubtask.status)}
              </Badge>
              <Badge variant="info">Layer {depths.get(selectedSubtask.id) ?? 0}</Badge>
            </div>
            <div className="row-xs">
              <Button
                size="sm"
                onClick={() => {
                  selectSubtask(selectedSubtask.id);
                  if (onInspectSubtaskLogs !== undefined) {
                    onInspectSubtaskLogs(selectedSubtask.id);
                  } else {
                    setRightTab('stream');
                  }
                }}
              >
                <ScrollText size={12} />
                <span>查看执行流</span>
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  selectSubtask(selectedSubtask.id);
                  if (onInspectSubtaskDiff !== undefined) {
                    onInspectSubtaskDiff(selectedSubtask.id);
                  } else {
                    setRightTab('diff');
                  }
                }}
              >
                <FileCode2 size={12} />
                <span>查看 Diff</span>
              </Button>
            </div>
          </div>

          <div className="text-sm text-secondary">{selectedSubtask.prompt}</div>

          {selectedSubtask.dependsOn.length > 0 ? (
            <div className="row-wrap">
              <span className="text-xs text-muted">依赖前置：</span>
              {selectedSubtask.dependsOn.map((depId) => (
                <Badge key={depId} variant="purple">
                  ↳ {subtaskTitleMap.get(depId) ?? depId}
                </Badge>
              ))}
            </div>
          ) : null}

          <div className="row-wrap">
            {selectedSubtask.allowPaths.map((p) => (
              <Badge key={p} className="mono badge-wrap">
                允许路径: {p}
              </Badge>
            ))}
            {selectedSubtask.verifyCommand ? (
              <Badge variant="info" className="mono badge-wrap">
                校验命令: {selectedSubtask.verifyCommand}
              </Badge>
            ) : null}
          </div>

          {selectedSubtask.latestReviewFeedback ? (
            <div className="surface-card warning text-sm">
              <strong>验收反馈：</strong> {selectedSubtask.latestReviewFeedback}
            </div>
          ) : null}

          {steeringError !== null ? (
            <div role="alert" className="form-error">
              {steeringError}
            </div>
          ) : null}

          {/* Steering Action Buttons */}
          <div className="stack-md">
            <div className="row-wrap">
              <Button
                size="sm"
                disabled={subtaskBusy || selectedSubtask.status === 'merged'}
                onClick={() => {
                  void handlePauseSubtask(selectedSubtask.id);
                }}
              >
                <Pause size={12} />
                <span>暂停</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={subtaskBusy || selectedSubtask.status === 'merged'}
                onClick={() => {
                  void handleContinueSubtask(selectedSubtask.id);
                }}
              >
                <Play size={12} />
                <span>继续</span>
              </Button>
              <Button
                size="sm"
                disabled={subtaskBusy || selectedSubtask.status === 'merged'}
                onClick={() => setReassignOpen((prev) => !prev)}
              >
                <UserCheck size={12} />
                <span>重派</span>
              </Button>
            </div>

            <div className="grid-2">
              <input
                aria-label="继续执行反馈"
                className="input"
                placeholder="可选：补充继续执行的反馈..."
                value={continueFeedback}
                onChange={(e) => setContinueFeedback(e.target.value)}
              />
              <input
                aria-label="继续执行提示词覆盖"
                className="input"
                placeholder="可选：覆盖执行提示词..."
                value={continuePrompt}
                onChange={(e) => setContinuePrompt(e.target.value)}
              />
            </div>

            <label className="checkbox-label-xs">
              <input
                type="checkbox"
                checked={resetSession}
                onChange={(e) => setResetSession(e.target.checked)}
              />
              <span>继续时重置 CLI 会话</span>
            </label>

            {reassignOpen ? (
              <form
                onSubmit={(e) => {
                  void handleReassignSubmit(e);
                }}
                className="surface-card"
              >
                <div className="tabs-row">
                  <button
                    type="button"
                    className={`tab-pill${reassignKind === 'roster' ? ' active' : ''}`}
                    onClick={() => setReassignKind('roster')}
                  >
                    常驻 Agent
                  </button>
                  <button
                    type="button"
                    className={`tab-pill${reassignKind === 'ephemeral' ? ' active' : ''}`}
                    onClick={() => setReassignKind('ephemeral')}
                  >
                    临时专家
                  </button>
                </div>

                {reassignKind === 'roster' ? (
                  <select
                    aria-label="选择重派的常驻 Agent"
                    className="select"
                    value={reassignRosterId}
                    onChange={(e) => setReassignRosterId(e.target.value)}
                  >
                    {enabledRoster.length === 0 ? (
                      <option value="">暂无已启用的常驻 Agent</option>
                    ) : (
                      enabledRoster.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.displayName} ({agent.adapterId})
                        </option>
                      ))
                    )}
                  </select>
                ) : (
                  <div className="stack-sm">
                    <div className="grid-name-adapter">
                      <input
                        aria-label="临时专家名称"
                        className="input"
                        placeholder="专家名称"
                        value={ephName}
                        onChange={(e) => setEphName(e.target.value)}
                      />
                      <select
                        aria-label="临时专家适配器"
                        className="select"
                        value={ephAdapter}
                        onChange={(e) => setEphAdapter(e.target.value as AdapterId)}
                      >
                        {ADAPTER_IDS.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                      </select>
                    </div>
                    <input
                      aria-label="临时专家模型"
                      className="input mono"
                      placeholder="模型（可选）"
                      value={ephModel}
                      onChange={(e) => setEphModel(e.target.value)}
                    />
                    <textarea
                      aria-label="临时专家角色提示词"
                      className="textarea"
                      placeholder="输入临时专家角色提示词..."
                      value={ephPersona}
                      onChange={(e) => setEphPersona(e.target.value)}
                    />
                  </div>
                )}

                <input
                  aria-label="重派交接说明"
                  className="input"
                  placeholder="可选：重派交接说明..."
                  value={reassignFeedback}
                  onChange={(e) => setReassignFeedback(e.target.value)}
                />

                <div className="row-between">
                  <label className="checkbox-label-xs">
                    <input
                      type="checkbox"
                      checked={keepChanges}
                      onChange={(e) => setKeepChanges(e.target.checked)}
                    />
                    <span>保留现有 Worktree 变更</span>
                  </label>
                  <Button type="submit" size="sm" variant="primary" loading={subtaskBusy}>
                    确认重派
                  </Button>
                </div>
              </form>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
