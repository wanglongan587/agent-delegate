// M0 / Wave B8 系统日志停靠面板的数据层（07-FINAL-DESIGN §8.2 #14：浮层 → 停靠；S2：内部事件只在这里出现）。
// 同时汇聚：① 对话流/思考流的内部文本分类条目；② 经归属校验并按 seq_id 去重的领域内部事件（不假定 kind=internal），
// 并在具备真实 diff / A6 回执数据时附带同源 +N −M 统计。
import type { EventEnvelope, ExecutionPlan } from '@agent-delegate/contracts';
import { create } from 'zustand';
import type { InternalTextKind } from '../shared/lib/internal-text.js';
import { computeRawDiffTotals, computeReviewTotals } from '../shared/lib/merge-gate.js';
import { registerDomainEventListener } from '../shared/state/app-store.js';
import { getReviewStatsSnapshot } from '../shared/state/review-bridge.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';

export interface SystemLogEntry {
  readonly id: string;
  readonly channelId: string;
  readonly kind: InternalTextKind;
  readonly text: string;
  readonly createdAt: string;
  readonly seqId?: number;
  readonly source?: 'text' | 'domain';
  readonly eventType?: string;
}

export interface SystemLogDiffStats {
  readonly add: number;
  readonly del: number;
  readonly rawAdd?: number;
  readonly rawDel?: number;
  readonly label?: string;
}

export interface SystemLogStore {
  readonly entriesByChannel: Readonly<Record<string, readonly SystemLogEntry[]>>;
  readonly domainEntriesByChannel: Readonly<Record<string, readonly SystemLogEntry[]>>;
  readonly seenSeqIds: Readonly<Record<number, true>>;
  readonly dockOpen: boolean;
  openDock(): void;
  closeDock(): void;
  toggleDock(): void;
  /** 幂等同步某频道文本派生条目；内容未变时不触发订阅。 */
  syncEntries(channelId: string, entries: readonly SystemLogEntry[]): void;
  /** 采纳已校验归属的领域内部事件，按 seq_id 去重（不假定后端支持 kind=internal）。 */
  ingestDomainEvent(event: EventEnvelope): boolean;
  ingestDomainEvents(events: readonly EventEnvelope[]): number;
  reset(): void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadString(payload: Record<string, unknown> | null, key: string): string | null {
  if (payload === null) {
    return null;
  }
  const value = payload[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function findPlanInStores(planId: string): ExecutionPlan | null {
  const planState = usePlanStore.getState();
  const detail = planState.planDetailsById[planId];
  if (detail !== undefined) {
    return detail.plan;
  }
  for (const list of Object.values(planState.plansByWorkspace)) {
    const found = list.find((p) => p.id === planId);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

function resolveVerifiedEventChannel(event: EventEnvelope): string | null {
  const payload = isObjectRecord(event.payload) ? event.payload : null;
  const nestedPlan = payload !== null && isObjectRecord(payload['plan']) ? payload['plan'] : null;
  const nestedIntWt =
    payload !== null && isObjectRecord(payload['integrationWorktree'])
      ? payload['integrationWorktree']
      : null;
  const nestedSubWt =
    payload !== null && isObjectRecord(payload['subtaskWorktree'])
      ? payload['subtaskWorktree']
      : null;
  const nestedSubtask =
    payload !== null && isObjectRecord(payload['subtask']) ? payload['subtask'] : null;

  const planId =
    payloadString(payload, 'planId') ??
    payloadString(nestedPlan, 'id') ??
    payloadString(nestedIntWt, 'planId') ??
    payloadString(nestedSubWt, 'planId') ??
    payloadString(nestedSubtask, 'planId');

  const matchedPlan = planId !== null ? findPlanInStores(planId) : null;

  const explicitChannelId =
    (typeof event.channel_id === 'string' && event.channel_id.trim().length > 0
      ? event.channel_id
      : null) ??
    payloadString(payload, 'channelId') ??
    payloadString(payload, 'plannerChannelId') ??
    payloadString(nestedPlan, 'plannerChannelId');

  const channelId = explicitChannelId ?? matchedPlan?.plannerChannelId ?? null;
  if (channelId === null) {
    return null;
  }

  const eventWorkspaceId =
    (typeof event.workspace_id === 'string' && event.workspace_id.trim().length > 0
      ? event.workspace_id
      : null) ??
    payloadString(payload, 'workspaceId') ??
    payloadString(nestedPlan, 'workspaceId') ??
    payloadString(nestedIntWt, 'workspaceId') ??
    matchedPlan?.workspaceId ??
    null;

  if (matchedPlan !== null) {
    if (matchedPlan.plannerChannelId !== channelId) {
      return null;
    }
    if (eventWorkspaceId !== null && matchedPlan.workspaceId !== eventWorkspaceId) {
      return null;
    }
  }

  const channelsByWorkspace = useChatStore.getState().channelsByWorkspace;
  for (const [wsId, list] of Object.entries(channelsByWorkspace)) {
    if (list.some((c) => c.id === channelId)) {
      if (eventWorkspaceId !== null && wsId !== eventWorkspaceId) {
        return null;
      }
      return channelId;
    }
  }

  if (eventWorkspaceId !== null && channelsByWorkspace[eventWorkspaceId] !== undefined) {
    // 该工作区频道列表已加载但目标频道不存在，拒绝跨区/幽灵归属事件
    return null;
  }

  return channelId;
}

export function resolveTruthfulPlanStats(
  planId: string,
  subtaskId?: string,
): SystemLogDiffStats | null {
  const planState = usePlanStore.getState();
  if (subtaskId === undefined) {
    const review = getReviewStatsSnapshot();
    if (review !== null && review.planId === planId && review.diff !== null) {
      const planned = computeReviewTotals(review.diff.files, review.decisions);
      const raw = computeRawDiffTotals(review.diff.files);
      return {
        add: planned.add,
        del: planned.del,
        rawAdd: raw.add,
        rawDel: raw.del,
        label: review.delivery === 'merged' ? '已合入' : '预计合入',
      };
    }

    const receipt = planState.deliveryReceiptsByPlanId[planId];
    if (receipt !== undefined) {
      const target = receipt.plannedTotals ?? receipt.rawTotals;
      if (target !== null) {
        return {
          add: target.add,
          del: target.del,
          ...(receipt.rawTotals !== null
            ? { rawAdd: receipt.rawTotals.add, rawDel: receipt.rawTotals.del }
            : {}),
          label:
            receipt.kind === 'merged'
              ? '已合入'
              : receipt.kind === 'dropped'
                ? '已放弃'
                : '已取消',
        };
      }
    }
  }

  const diffKey = subtaskId !== undefined ? `${planId}:${subtaskId}` : planId;
  const planDiff = planState.planDiffsByKey[diffKey] ?? planState.planDiffStatsByKey[diffKey];
  if (planDiff !== undefined && Array.isArray(planDiff.files)) {
    let add = 0;
    let del = 0;
    for (const f of planDiff.files) {
      add += f.additions;
      del += f.deletions;
    }
    return { add, del };
  }

  return null;
}

function formatDiffStatsSuffix(stats: SystemLogDiffStats | null): string {
  if (stats === null) {
    return '';
  }
  const main = `+${stats.add} −${stats.del}`;
  if (
    stats.rawAdd !== undefined &&
    stats.rawDel !== undefined &&
    (stats.rawAdd !== stats.add || stats.rawDel !== stats.del)
  ) {
    return `（${main}，原始 +${stats.rawAdd} −${stats.rawDel}）`;
  }
  return `（${main}）`;
}

function buildDomainLogEntry(
  event: EventEnvelope,
  channelId: string,
): SystemLogEntry | null {
  const payload = isObjectRecord(event.payload) ? event.payload : null;
  const seqSuffix = typeof event.seq_id === 'number' && event.seq_id > 0 ? `#${event.seq_id}` : `${Date.now()}`;
  const id = `domain:${event.event_type}:${seqSuffix}`;

  switch (event.event_type) {
    case 'plan.planner_wakeup': {
      const trigger = payloadString(payload, 'trigger') ?? 'wakeup';
      const subtaskId = payloadString(payload, 'subtaskId');
      const summary = payloadString(payload, 'summary');
      return {
        id,
        channelId,
        kind: 'planner_wakeup',
        text: `规划唤醒 (${trigger})${subtaskId !== null ? ` · ${subtaskId}` : ''}${summary !== null ? `: ${summary}` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'plan.proposal_rejected': {
      const msg = payloadString(payload, 'message') ?? '允许路径存在重叠';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `执行计划提案被拦截：${msg}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'plan.created': {
      const plan = payload !== null && isObjectRecord(payload['plan']) ? payload['plan'] : null;
      const title = payloadString(plan, 'title') ?? '执行计划';
      const subtasks = payload !== null && Array.isArray(payload['subtasks']) ? payload['subtasks'] : [];
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `已提交执行计划「${title}」（${subtasks.length} 个子任务）`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'plan.status_changed': {
      const planId = payloadString(payload, 'planId');
      const prev = payloadString(payload, 'previousStatus') ?? '';
      const next = payloadString(payload, 'status') ?? '';
      const reason = payloadString(payload, 'reason');
      const statsSuffix =
        planId !== null && (next === 'ready_to_merge' || next === 'merged' || next === 'cancelled')
          ? formatDiffStatsSuffix(resolveTruthfulPlanStats(planId))
          : '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `计划状态变更：${prev} → ${next}${statsSuffix}${reason !== null ? `（${reason}）` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'plan.merged': {
      const plan = payload !== null && isObjectRecord(payload['plan']) ? payload['plan'] : null;
      const planId = payloadString(plan, 'id');
      const targetBranch = payloadString(payload, 'targetBranch') ?? 'main';
      const commit = payloadString(payload, 'mergedCommit');
      const statsSuffix = planId !== null ? formatDiffStatsSuffix(resolveTruthfulPlanStats(planId)) : '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `计划已合入 ${targetBranch}${commit !== null ? ` (${commit.slice(0, 7)})` : ''}${statsSuffix}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'subtask.status_changed': {
      const planId = payloadString(payload, 'planId');
      const subtask = payload !== null && isObjectRecord(payload['subtask']) ? payload['subtask'] : null;
      const subtaskId = payloadString(subtask, 'id');
      const title = payloadString(subtask, 'title') ?? subtaskId ?? '子任务';
      const prev = payloadString(payload, 'previousStatus') ?? '';
      const next = payloadString(subtask, 'status') ?? '';
      const statsSuffix =
        planId !== null && subtaskId !== null
          ? formatDiffStatsSuffix(resolveTruthfulPlanStats(planId, subtaskId))
          : '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `子任务「${title}」状态：${prev} → ${next}${statsSuffix}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'subtask.review_recorded': {
      const planId = payloadString(payload, 'planId');
      const subtask = payload !== null && isObjectRecord(payload['subtask']) ? payload['subtask'] : null;
      const subtaskId = payloadString(subtask, 'id');
      const title = payloadString(subtask, 'title') ?? subtaskId ?? '子任务';
      const verdict = payloadString(payload, 'verdict') ?? '';
      const statsSuffix =
        planId !== null && subtaskId !== null
          ? formatDiffStatsSuffix(resolveTruthfulPlanStats(planId, subtaskId))
          : '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `子任务「${title}」审阅回执：${verdict}${statsSuffix}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'worktree.integration_created': {
      const wt =
        payload !== null && isObjectRecord(payload['integrationWorktree'])
          ? payload['integrationWorktree']
          : null;
      const branch = payloadString(wt, 'branchName') ?? 'integration';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `创建集成工作树分支 ${branch}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'worktree.subtask_created': {
      const wt =
        payload !== null && isObjectRecord(payload['subtaskWorktree'])
          ? payload['subtaskWorktree']
          : null;
      const subtaskId = payloadString(wt, 'subtaskId') ?? 'subtask';
      const branch = payloadString(wt, 'branchName') ?? '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `创建子任务工作树 ${subtaskId}${branch.length > 0 ? ` (${branch})` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'worktree.merge_conflict': {
      const subtaskId = payloadString(payload, 'subtaskId') ?? 'subtask';
      const files =
        payload !== null && Array.isArray(payload['conflictFiles'])
          ? payload['conflictFiles'].filter((f): f is string => typeof f === 'string')
          : [];
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `工作树合入冲突 (${subtaskId})${files.length > 0 ? `：${files.join('、')}` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'worktree.cleaned': {
      const subtaskId = payloadString(payload, 'subtaskId');
      const branch = payloadString(payload, 'branchName');
      const wtPath = payloadString(payload, 'worktreePath') ?? '';
      return {
        id,
        channelId,
        kind: 'plan_receipt',
        text: `工作树已回收${subtaskId !== null ? ` (${subtaskId})` : ''}${branch !== null ? ` · ${branch}` : wtPath.length > 0 ? ` · ${wtPath}` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'group.routing_decision': {
      const tier = payloadString(payload, 'tier') ?? 'L0';
      const dec = payload !== null && isObjectRecord(payload['decision']) ? payload['decision'] : null;
      const speakers =
        dec !== null && Array.isArray(dec['nextSpeakerIds'])
          ? dec['nextSpeakerIds'].filter((s): s is string => typeof s === 'string')
          : [];
      const reason = payloadString(dec, 'reason');
      return {
        id,
        channelId,
        kind: 'router_marker',
        text: `路由决策 (${tier})：${speakers.length > 0 ? speakers.join('、') : '暂停等待用户'}${reason !== null ? ` — ${reason}` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'agent.permission_requested': {
      const toolName = payloadString(payload, 'toolName') ?? 'tool';
      const reqId = payloadString(payload, 'requestId') ?? '';
      return {
        id,
        channelId,
        kind: 'permission_receipt',
        text: `权限挂起：${toolName}${reqId.length > 0 ? ` (${reqId})` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'agent.permission_resolved': {
      const decision = payloadString(payload, 'decision') ?? 'resolved';
      const reqId = payloadString(payload, 'requestId') ?? '';
      return {
        id,
        channelId,
        kind: 'permission_receipt',
        text: `权限裁决：${decision}${reqId.length > 0 ? ` (${reqId})` : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    case 'workspace.files_changed': {
      const paths =
        payload !== null && Array.isArray(payload['paths'])
          ? payload['paths'].filter((p): p is string => typeof p === 'string')
          : [];
      const sourceTool = payloadString(payload, 'sourceTool');
      if (paths.length === 0) {
        return null;
      }
      return {
        id,
        channelId,
        kind: 'mcp_receipt',
        text: `工作区文件变更 (${paths.length} 个文件${sourceTool !== null ? ` · ${sourceTool}` : ''})：${paths.slice(0, 4).join('、')}${paths.length > 4 ? '…' : ''}`,
        createdAt: event.created_at,
        seqId: event.seq_id,
        source: 'domain',
        eventType: event.event_type,
      };
    }
    default:
      return null;
  }
}

export function mergeSystemLogEntries(
  textEntries: readonly SystemLogEntry[],
  domainEntries: readonly SystemLogEntry[],
): SystemLogEntry[] {
  if (domainEntries.length === 0) {
    return [...textEntries];
  }
  const byId = new Map<string, SystemLogEntry>();
  const seenSeq = new Set<number>();
  for (const entry of textEntries) {
    byId.set(entry.id, entry);
    if (entry.seqId !== undefined) {
      seenSeq.add(entry.seqId);
    }
  }
  for (const entry of domainEntries) {
    if (entry.seqId !== undefined && seenSeq.has(entry.seqId)) {
      continue;
    }
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
      if (entry.seqId !== undefined) {
        seenSeq.add(entry.seqId);
      }
    }
  }
  return Array.from(byId.values()).sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
  );
}

function sameEntries(a: readonly SystemLogEntry[], b: readonly SystemLogEntry[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.kind !== y.kind || x.text !== y.text) {
      return false;
    }
  }
  return true;
}

export const useSystemLogStore = create<SystemLogStore>()((set, get) => ({
  entriesByChannel: {},
  domainEntriesByChannel: {},
  seenSeqIds: {},
  dockOpen: false,
  openDock() {
    set({ dockOpen: true });
  },
  closeDock() {
    set({ dockOpen: false });
  },
  toggleDock() {
    set((s) => ({ dockOpen: !s.dockOpen }));
  },
  syncEntries(channelId, entries) {
    const prev = get().entriesByChannel[channelId] ?? [];
    if (sameEntries(prev, entries)) {
      return;
    }
    set((s) => ({
      entriesByChannel: { ...s.entriesByChannel, [channelId]: entries },
    }));
  },
  ingestDomainEvent(event) {
    const hasValidSeq = typeof event.seq_id === 'number' && Number.isFinite(event.seq_id) && event.seq_id > 0;
    if (hasValidSeq && get().seenSeqIds[event.seq_id] === true) {
      return false;
    }
    const channelId = resolveVerifiedEventChannel(event);
    if (channelId === null) {
      return false;
    }
    const entry = buildDomainLogEntry(event, channelId);
    if (entry === null) {
      return false;
    }
    set((s) => {
      if (hasValidSeq && s.seenSeqIds[event.seq_id] === true) {
        return s;
      }
      const existing = s.domainEntriesByChannel[channelId] ?? [];
      if (existing.some((e) => e.id === entry.id)) {
        return hasValidSeq
          ? { seenSeqIds: { ...s.seenSeqIds, [event.seq_id]: true } }
          : s;
      }
      return {
        domainEntriesByChannel: {
          ...s.domainEntriesByChannel,
          [channelId]: [...existing, entry],
        },
        ...(hasValidSeq
          ? { seenSeqIds: { ...s.seenSeqIds, [event.seq_id]: true } }
          : {}),
      };
    });
    return true;
  },
  ingestDomainEvents(events) {
    let added = 0;
    for (const event of events) {
      if (get().ingestDomainEvent(event)) {
        added += 1;
      }
    }
    return added;
  },
  reset() {
    set({ entriesByChannel: {}, domainEntriesByChannel: {}, seenSeqIds: {}, dockOpen: false });
  },
}));

registerDomainEventListener((event) => {
  useSystemLogStore.getState().ingestDomainEvent(event);
});
