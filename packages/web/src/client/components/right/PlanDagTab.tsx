import {
  ADAPTER_IDS,
  type AdapterId,
  type ExecutionPlan,
  type ExecutionPlanStatus,
  type RosterAgent,
  type Subtask,
  type SubtaskRun,
  type SubtaskStatus,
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
  readonly isSelected: boolean;
}

type SubtaskDagNodeType = Node<SubtaskNodeData, 'subtask'>;

function isSubtaskNodeData(value: Record<string, unknown>): value is SubtaskNodeData {
  return (
    typeof value['assigneeLabel'] === 'string' &&
    typeof value['adapterId'] === 'string' &&
    typeof value['isEphemeral'] === 'boolean' &&
    typeof value['runCount'] === 'number' &&
    typeof value['isSelected'] === 'boolean' &&
    typeof value['subtask'] === 'object' &&
    value['subtask'] !== null
  );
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

function SubtaskDagNode({ data }: NodeProps): ReactElement {
  if (!isSubtaskNodeData(data)) {
    return <div className="dag-node">Subtask</div>;
  }
  const { subtask, assigneeLabel, adapterId, isEphemeral, runCount, isSelected } = data;
  const shownPaths = subtask.allowPaths.slice(0, 2);
  const extraPaths = subtask.allowPaths.length - shownPaths.length;

  return (
    <div
      className={isSelected ? 'dag-node selected' : 'dag-node'}
      data-subtask-id={subtask.id}
    >
      <Handle type="target" position={Position.Top} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <strong style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {subtask.title}
        </strong>
        <Badge variant={subtaskStatusVariant(subtask.status)}>{subtask.status}</Badge>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        <Badge adapterId={adapterId}>{assigneeLabel}</Badge>
        {isEphemeral ? <Badge variant="purple">Ephemeral</Badge> : null}
        <Badge>{runCount} run{runCount === 1 ? '' : 's'}</Badge>
      </div>
      {shownPaths.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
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

function computeTopologicalDepths(subtasks: readonly Subtask[]): ReadonlyMap<string, number> {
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
  return { label: 'Unassigned', adapterId: 'claude-code', isEphemeral: false };
}

const KANBAN_LANES: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly statuses: readonly SubtaskStatus[];
}> = [
  { id: 'queued', label: 'Queued / Ready', statuses: ['pending', 'ready', 'paused', 'rate_limited'] },
  {
    id: 'active',
    label: 'Running / Review',
    statuses: ['running', 'awaiting_review', 'changes_requested', 'merge_conflict'],
  },
  { id: 'done', label: 'Merged / Terminal', statuses: ['merged', 'failed', 'cancelled'] },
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
          'Plan Detail Load Warning',
          err instanceof Error ? err.message : 'Unable to load execution plan details.',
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
        position: { x: col * 240 + 20, y: depth * 145 + 20 },
        data: {
          subtask: st,
          assigneeLabel: assignee.label,
          adapterId: assignee.adapterId,
          isEphemeral: assignee.isEphemeral,
          runCount,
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
      <div className="workbench-body" style={{ padding: 16 }}>
        <EmptyState
          icon={<GitFork size={26} />}
          title="No Execution Plan Selected"
          description="Ask the Planner to propose an Execution Plan in a Planner Channel to inspect its DAG and steer subtasks."
        />
      </div>
    );
  }

  async function handlePausePlan(): Promise<void> {
    if (plan === null) return;
    try {
      await pausePlan(plan.id, { abortRunningSubtasks: false });
      pushNotification('info', 'Plan Paused', `Paused "${plan.title}".`);
    } catch (err) {
      pushNotification('error', 'Pause Failed', err instanceof Error ? err.message : 'Failed to pause plan.');
    }
  }

  async function handleResumePlan(): Promise<void> {
    if (plan === null) return;
    try {
      await resumePlan(plan.id);
      pushNotification('success', 'Plan Resumed', `Resumed "${plan.title}".`);
    } catch (err) {
      pushNotification('error', 'Resume Failed', err instanceof Error ? err.message : 'Failed to resume plan.');
    }
  }

  async function handleCancelPlan(): Promise<void> {
    if (plan === null) return;
    try {
      await cancelPlan(plan.id, { cleanupWorktrees: cleanupOnCancel });
      pushNotification('warning', 'Plan Cancelled', `Cancelled "${plan.title}".`);
    } catch (err) {
      pushNotification('error', 'Cancel Failed', err instanceof Error ? err.message : 'Failed to cancel plan.');
    }
  }

  async function handlePauseSubtask(subtaskId: string): Promise<void> {
    setSubtaskBusy(true);
    setSteeringError(null);
    try {
      await pauseSubtask(subtaskId);
      pushNotification('info', 'Subtask Paused', `Paused subtask ${subtaskId}.`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : 'Failed to pause subtask.');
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
      pushNotification('success', 'Subtask Dispatched', `Continued subtask ${subtaskId}.`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : 'Failed to continue subtask.');
    } finally {
      setSubtaskBusy(false);
    }
  }

  async function handleReassignSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (selectedSubtask === null) return;
    setSteeringError(null);

    if (reassignKind === 'roster' && reassignRosterId.trim().length === 0) {
      setSteeringError('Select a Roster Agent to reassign.');
      return;
    }
    if (
      reassignKind === 'ephemeral' &&
      (ephName.trim().length === 0 || ephPersona.trim().length === 0)
    ) {
      setSteeringError('Ephemeral agent requires display name and persona prompt.');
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
      pushNotification('success', 'Subtask Reassigned', `Reassigned ${selectedSubtask.title}.`);
    } catch (err) {
      setSteeringError(err instanceof Error ? err.message : 'Failed to reassign subtask.');
    } finally {
      setSubtaskBusy(false);
    }
  }

  const isTerminalPlan = plan.status === 'merged' || plan.status === 'cancelled';

  return (
    <div className="workbench-body" style={{ overflowY: 'auto' }}>
      {/* Plan Header & Controls */}
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          background: 'var(--bg-elevated)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          {workspacePlans.length > 1 ? (
            <select
              aria-label="Execution plan selector"
              className="select"
              style={{ width: 'auto', flex: 1, padding: '4px 8px' }}
              value={plan.id}
              onChange={(e) => {
                void selectPlan(e.target.value);
              }}
            >
              {workspacePlans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title} ({p.status})
                </option>
              ))}
            </select>
          ) : (
            <strong style={{ fontSize: 13 }}>{plan.title}</strong>
          )}
          <Badge variant={planStatusVariant(plan.status)}>{plan.status}</Badge>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {plan.targetBranch ? <Badge className="mono">target: {plan.targetBranch}</Badge> : null}
          {plan.baselineMode ? <Badge>{plan.baselineMode}</Badge> : null}
          {plan.dirtySnapshotCommit ? (
            <Badge variant="warning" className="mono">
              snapshot: {plan.dirtySnapshotCommit.slice(0, 7)}
            </Badge>
          ) : null}
          {plan.integrationBranch ? (
            <Badge variant="info" className="mono">
              {plan.integrationBranch}
            </Badge>
          ) : null}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {plan.status === 'running' ? (
              <Button
                size="sm"
                loading={mutatingPlan}
                onClick={() => {
                  void handlePausePlan();
                }}
              >
                <Pause size={12} />
                <span>Pause Plan</span>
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
                <span>Resume Plan</span>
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
                  <span>Cancel Plan</span>
                </Button>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}>
                  <input
                    type="checkbox"
                    checked={cleanupOnCancel}
                    onChange={(e) => setCleanupOnCancel(e.target.checked)}
                  />
                  <span>cleanupWorktrees</span>
                </label>
              </>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-label="Refresh plan"
              onClick={() => {
                void selectPlan(plan.id);
              }}
            >
              <RefreshCw size={12} />
            </Button>
          </div>

          <div className="tabs-row" style={{ borderBottom: 'none', paddingBottom: 0 }}>
            <button
              type="button"
              className={`tab-pill${viewMode === 'dag' ? ' active' : ''}`}
              aria-pressed={viewMode === 'dag'}
              onClick={() => setViewMode('dag')}
            >
              <GitFork size={12} /> DAG Graph
            </button>
            <button
              type="button"
              className={`tab-pill${viewMode === 'kanban' ? ' active' : ''}`}
              aria-pressed={viewMode === 'kanban'}
              onClick={() => setViewMode('kanban')}
            >
              <LayoutGrid size={12} /> Kanban
            </button>
          </div>
        </div>
      </div>

      {/* DAG Graph or Kanban Summary */}
      {subtasks.length === 0 ? (
        <div style={{ padding: 16 }}>
          <EmptyState
            title="No Subtasks in Plan"
            description="Waiting for subtasks to be populated for this execution plan."
          />
        </div>
      ) : viewMode === 'dag' ? (
        <div
          className="dag-canvas"
          style={{ width: '100%', height: 320, minHeight: 320, flexShrink: 0 }}
        >
          <ReactFlowProvider initialWidth={440} initialHeight={320}>
            <ReactFlow
              nodes={dagNodes}
              edges={dagEdges}
              nodeTypes={NODE_TYPES}
              onNodeClick={(_event, node) => selectSubtask(node.id)}
              fitView
              nodesDraggable={false}
              nodesConnectable={false}
              proOptions={{ hideAttribution: true }}
            >
              <Background />
              <Controls showInteractive={false} />
            </ReactFlow>
          </ReactFlowProvider>
        </div>
      ) : (
        <div className="kanban-board" aria-label="Kanban summary">
          {KANBAN_LANES.map((lane) => {
            const laneSubtasks = subtasks.filter((st) => lane.statuses.includes(st.status));
            return (
              <div key={lane.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <strong style={{ fontSize: 11, textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                    {lane.label}
                  </strong>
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
                      className="subtask-card"
                      style={{
                        textAlign: 'left',
                        borderColor: isSelected ? 'var(--accent-primary)' : undefined,
                      }}
                      onClick={() => selectSubtask(st.id)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <strong style={{ fontSize: 12 }}>{st.title}</strong>
                        <Badge variant={subtaskStatusVariant(st.status)}>{st.status}</Badge>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                        <Badge adapterId={assignee.adapterId}>{assignee.label}</Badge>
                        <Badge>depth {depths.get(st.id) ?? 0}</Badge>
                        <Badge>{runCount} run{runCount === 1 ? '' : 's'}</Badge>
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
          aria-label={`Subtask detail: ${selectedSubtask.title}`}
          style={{
            padding: 12,
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13 }}>{selectedSubtask.title}</strong>
              <Badge variant={subtaskStatusVariant(selectedSubtask.status)}>
                {selectedSubtask.status}
              </Badge>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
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
                <span>Logs</span>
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
                <span>Diff</span>
              </Button>
            </div>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{selectedSubtask.prompt}</div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {selectedSubtask.allowPaths.map((p) => (
              <Badge key={p} className="mono">
                allow: {p}
              </Badge>
            ))}
            {selectedSubtask.verifyCommand ? (
              <Badge variant="info" className="mono">
                verify: {selectedSubtask.verifyCommand}
              </Badge>
            ) : null}
          </div>

          {selectedSubtask.latestReviewFeedback ? (
            <div
              style={{
                padding: 8,
                borderRadius: 'var(--radius-md)',
                background: 'var(--status-warning-bg)',
                border: '1px solid rgba(251, 191, 36, 0.35)',
                fontSize: 12,
              }}
            >
              <strong>Review Feedback:</strong> {selectedSubtask.latestReviewFeedback}
            </div>
          ) : null}

          {steeringError !== null ? (
            <div role="alert" className="form-error">
              {steeringError}
            </div>
          ) : null}

          {/* Steering Action Buttons */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <Button
                size="sm"
                disabled={subtaskBusy || selectedSubtask.status === 'merged'}
                onClick={() => {
                  void handlePauseSubtask(selectedSubtask.id);
                }}
              >
                <Pause size={12} />
                <span>Pause Subtask</span>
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
                <span>Continue Subtask</span>
              </Button>
              <Button
                size="sm"
                disabled={subtaskBusy || selectedSubtask.status === 'merged'}
                onClick={() => setReassignOpen((prev) => !prev)}
              >
                <UserCheck size={12} />
                <span>Reassign</span>
              </Button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <input
                aria-label="Continue feedback"
                className="input"
                placeholder="Optional feedback for Continue..."
                value={continueFeedback}
                onChange={(e) => setContinueFeedback(e.target.value)}
              />
              <input
                aria-label="Continue prompt override"
                className="input"
                placeholder="Optional prompt override..."
                value={continuePrompt}
                onChange={(e) => setContinuePrompt(e.target.value)}
              />
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
              <input
                type="checkbox"
                checked={resetSession}
                onChange={(e) => setResetSession(e.target.checked)}
              />
              <span>Reset CLI session on continue</span>
            </label>

            {reassignOpen ? (
              <form
                onSubmit={(e) => {
                  void handleReassignSubmit(e);
                }}
                style={{
                  padding: 10,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-default)',
                  background: 'var(--bg-elevated)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div className="tabs-row">
                  <button
                    type="button"
                    className={`tab-pill${reassignKind === 'roster' ? ' active' : ''}`}
                    onClick={() => setReassignKind('roster')}
                  >
                    Roster Agent
                  </button>
                  <button
                    type="button"
                    className={`tab-pill${reassignKind === 'ephemeral' ? ' active' : ''}`}
                    onClick={() => setReassignKind('ephemeral')}
                  >
                    Ephemeral Spec
                  </button>
                </div>

                {reassignKind === 'roster' ? (
                  <select
                    aria-label="Reassign roster agent"
                    className="select"
                    value={reassignRosterId}
                    onChange={(e) => setReassignRosterId(e.target.value)}
                  >
                    {enabledRoster.length === 0 ? (
                      <option value="">No enabled roster agents</option>
                    ) : (
                      enabledRoster.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.displayName} ({agent.adapterId})
                        </option>
                      ))
                    )}
                  </select>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 130px', gap: 6 }}>
                      <input
                        aria-label="Ephemeral display name"
                        className="input"
                        placeholder="Specialist name"
                        value={ephName}
                        onChange={(e) => setEphName(e.target.value)}
                      />
                      <select
                        aria-label="Ephemeral adapter"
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
                      aria-label="Ephemeral model"
                      className="input mono"
                      placeholder="Model (optional)"
                      value={ephModel}
                      onChange={(e) => setEphModel(e.target.value)}
                    />
                    <textarea
                      aria-label="Ephemeral persona prompt"
                      className="textarea"
                      placeholder="Ephemeral persona prompt..."
                      value={ephPersona}
                      onChange={(e) => setEphPersona(e.target.value)}
                    />
                  </div>
                )}

                <input
                  aria-label="Reassign feedback"
                  className="input"
                  placeholder="Optional handoff feedback..."
                  value={reassignFeedback}
                  onChange={(e) => setReassignFeedback(e.target.value)}
                />

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                    <input
                      type="checkbox"
                      checked={keepChanges}
                      onChange={(e) => setKeepChanges(e.target.checked)}
                    />
                    <span>Keep existing worktree changes</span>
                  </label>
                  <Button type="submit" size="sm" variant="primary" loading={subtaskBusy}>
                    Confirm Reassign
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
