import type {
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  Subtask,
  WorkspaceLesson,
} from '@agent-delegate/contracts';
import {
  BRO_HIGH_NET_CHURN_THRESHOLD,
  deriveBroMorningBrief,
  hasBroBriefContent,
} from './bro-brief.js';
import { adapterDisplayName } from './engine-availability.js';
import { INBOX_KIND_SPECS, type PresenceState } from './inbox-kinds.js';
import {
  type ActiveRunFact,
  type BriefFact,
  type BriefLine,
  type BroMorningBrief,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  EMPTY_INBOX_MODEL,
  type EscapeInboxCard,
  INBOX_MINUTE_MS,
  type InboxCard,
  inboxIsoToEpoch,
  type InboxModel,
  type InboxModelInput,
  isStalled,
  isTerminalRunStatus,
  type PermissionInboxCard,
  type PlanInboxCard,
  type PlanStepFact,
  type RunningRow,
  STALLED_THRESHOLD_MS,
  type StalledInboxCard,
} from './inbox-types.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  getLatestSubtaskRun,
  verifySummaryLabel,
} from './merge-gate.js';
import {
  deriveBlockedReason,
  deriveBlockedReasonFallback,
  derivePermissionConsequence,
  derivePermissionImpact,
  derivePermissionPathCheck,
  describePermissionCommand,
  formatTrustModeLabel,
  permissionCategoryLabel,
  type PermissionPathCheckFact,
  permissionWhatRepeatsCommand,
} from './permission-policy.js';
import { planStatusWord } from './status-dict.js';

export {
  type ActiveRunFact,
  BRO_HIGH_NET_CHURN_THRESHOLD,
  type BriefFact,
  type BriefLine,
  type BroMorningBrief,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  deriveBlockedReason,
  deriveBlockedReasonFallback,
  deriveBroMorningBrief,
  derivePermissionConsequence,
  derivePermissionImpact,
  derivePermissionPathCheck,
  describePermissionCommand,
  EMPTY_INBOX_MODEL,
  type EscapeInboxCard,
  formatTrustModeLabel,
  hasBroBriefContent,
  type InboxCard,
  type InboxModel,
  type InboxModelInput,
  isStalled,
  isTerminalRunStatus,
  permissionCategoryLabel,
  type PermissionInboxCard,
  type PermissionPathCheckFact,
  permissionWhatRepeatsCommand,
  type PlanInboxCard,
  type PlanStepFact,
  type RunningRow,
  STALLED_THRESHOLD_MS,
  type StalledInboxCard,
};

function idleMinutesOf(lastOutputAt: string, now: string): number {
  return Math.max(
    0,
    Math.floor((inboxIsoToEpoch(now) - inboxIsoToEpoch(lastOutputAt)) / INBOX_MINUTE_MS),
  );
}

function toolCategoryVerb(category: string | null): string | null {
  switch (category) {
    case 'read':
      return '读取';
    case 'edit':
      return '编辑';
    case 'write':
      return '写入';
    case 'bash':
    case 'shell':
      return '执行命令';
    case 'search':
      return '搜索';
    case 'mcp':
      return '调用外部工具';
    case 'other':
      return '处理';
    default:
      return null;
  }
}

function agentLabelOfSubtask(
  subtask: Subtask,
  rosterById: ReadonlyMap<string, RosterAgent>,
): string | null {
  if (subtask.assigneeRosterId !== null) {
    return rosterById.get(subtask.assigneeRosterId)?.displayName ?? null;
  }
  return subtask.ephemeralSpec?.displayName ?? null;
}

function channelAgentLabel(
  channel: Channel | undefined,
  rosterById: ReadonlyMap<string, RosterAgent>,
): string | null {
  if (channel === undefined) {
    return null;
  }
  const agentId =
    channel.type === 'planner'
      ? (channel.plannerAgentId ?? channel.defaultRoleId)
      : channel.defaultRoleId;
  return agentId !== null ? (rosterById.get(agentId)?.displayName ?? null) : null;
}

function compareCards(a: InboxCard, b: InboxCard): number {
  const orderA = INBOX_KIND_SPECS[a.kind].order;
  const orderB = INBOX_KIND_SPECS[b.kind].order;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  const timeDiff = inboxIsoToEpoch(a.createdAt) - inboxIsoToEpoch(b.createdAt);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  return a.id.localeCompare(b.id);
}

export function deriveInbox(input: InboxModelInput): InboxModel {
  const channelsById = new Map(input.channels.map((c) => [c.id, c]));
  const plansById = new Map(input.plans.map((p) => [p.id, p]));
  const rosterById = new Map(input.rosterAgents.map((a) => [a.id, a]));

  const subtaskById = new Map<string, { subtask: Subtask; plan: ExecutionPlan }>();
  for (const detail of Object.values(input.planDetails)) {
    const subtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    for (const subtask of subtasks) {
      subtaskById.set(subtask.id, { subtask, plan: detail.plan });
    }
  }

  const cards: InboxCard[] = [];

  for (const perm of input.permissions) {
    if (perm.status !== 'pending') {
      continue;
    }
    const rawLinked =
      perm.subtaskId !== null && perm.subtaskId !== undefined
        ? subtaskById.get(perm.subtaskId)
        : undefined;
    const permChannelId = perm.channelId ?? null;
    const permWorkspaceId = perm.workspaceId ?? null;
    const channel = permChannelId !== null ? channelsById.get(permChannelId) : undefined;
    const linked =
      rawLinked !== undefined &&
      (permWorkspaceId === null || rawLinked.plan.workspaceId === permWorkspaceId) &&
      (permChannelId === null ||
        (channel !== undefined &&
          channel.type === 'planner' &&
          channel.id === permChannelId &&
          rawLinked.plan.plannerChannelId === channel.id &&
          rawLinked.plan.workspaceId === channel.workspaceId &&
          (permWorkspaceId === null || channel.workspaceId === permWorkspaceId)))
        ? rawLinked
        : undefined;
    const fusePlanId =
      typeof perm.runId === 'string' && perm.runId.startsWith('fuse_')
        ? perm.runId.slice('fuse_'.length)
        : null;
    const fusePlanCandidate =
      fusePlanId !== null && fusePlanId.length > 0 ? plansById.get(fusePlanId) : undefined;
    const fusePlan =
      fusePlanCandidate !== undefined &&
      (permWorkspaceId === null || fusePlanCandidate.workspaceId === permWorkspaceId)
        ? fusePlanCandidate
        : undefined;
    const fallbackCandidate =
      channel !== undefined && channel.type === 'planner' && channel.activePlanId !== null
        ? plansById.get(channel.activePlanId)
        : undefined;
    const fallbackPlan =
      fallbackCandidate !== undefined &&
      channel !== undefined &&
      fallbackCandidate.workspaceId === channel.workspaceId &&
      fallbackCandidate.plannerChannelId === channel.id &&
      (perm.workspaceId === null ||
        perm.workspaceId === undefined ||
        fallbackCandidate.workspaceId === perm.workspaceId)
        ? fallbackCandidate
        : undefined;
    const plan = linked?.plan ?? fusePlan ?? fallbackPlan;
    const allowPaths = linked !== undefined ? linked.subtask.allowPaths : null;
    const targetPaths = perm.targetPaths ?? [];
    const workspaceIdForPath = perm.workspaceId ?? plan?.workspaceId ?? null;
    const repoPath =
      workspaceIdForPath !== null
        ? (input.repoPathByWorkspaceId?.[workspaceIdForPath] ?? null)
        : null;
    const blockedReason = deriveBlockedReason(targetPaths, allowPaths, repoPath);
    const impact = derivePermissionImpact({
      targetPaths,
      command: perm.command ?? null,
      repoPath,
    });
    const linkedAgent =
      perm.agentId !== null && perm.agentId !== undefined
        ? rosterById.get(perm.agentId)
        : undefined;
    cards.push({
      id: `permission:${perm.requestId}`,
      kind: 'permission',
      blocking: INBOX_KIND_SPECS.permission.blocking,
      createdAt: perm.createdAt,
      workspaceId: perm.workspaceId ?? plan?.workspaceId ?? null,
      channelId: perm.channelId ?? plan?.plannerChannelId ?? null,
      planId: plan?.id ?? null,
      subtaskId: perm.subtaskId ?? null,
      agentLabel: linkedAgent?.displayName ?? null,
      threadTitle: channel?.title ?? null,
      requestId: perm.requestId,
      what: perm.description,
      toolName: perm.toolName,
      categoryLabel: permissionCategoryLabel(perm.category),
      command: perm.command ?? null,
      targetPaths,
      allowPaths,
      blockedReason,
      trustModeLabel: formatTrustModeLabel(linkedAgent?.defaultTrustMode),
      impact,
      planTitle: plan?.title ?? null,
      planStatusWord: plan !== undefined ? planStatusWord(plan.status) : null,
    });
  }

  for (const plan of input.plans) {
    const detail = input.planDetails[plan.id];
    const channel = channelsById.get(plan.plannerChannelId);
    const subtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    const runs = Array.isArray(detail?.runs) ? detail.runs : [];
    const base = {
      createdAt: plan.createdAt,
      workspaceId: plan.workspaceId,
      channelId: plan.plannerChannelId,
      planId: plan.id,
      subtaskId: null,
      agentLabel: channelAgentLabel(channel, rosterById),
      threadTitle: channel?.title ?? null,
    };

    if (plan.status === 'awaiting_approval') {
      cards.push({
        ...base,
        id: `plan:${plan.id}`,
        kind: 'plan',
        blocking: INBOX_KIND_SPECS.plan.blocking,
        title: plan.title,
        summary: plan.summary,
        autoApprovePlans: channel?.autoApprovePlans ?? false,
        steps: subtasks.map((st) => ({
          subtaskId: st.id,
          title: st.title,
          agentLabel: agentLabelOfSubtask(st, rosterById),
          allowPaths: st.allowPaths,
          verifyCommand: st.verifyCommand,
        })),
      });
      continue;
    }

    if (plan.status !== 'ready_to_merge') {
      continue;
    }

    const review = input.reviewByPlanId[plan.id];
    const diffFiles = input.diffFilesByPlanId[plan.id];
    const decisions: Record<string, 'accepted' | 'rejected'> = {};
    for (const d of review?.decisions ?? []) {
      decisions[d.hunkKey] = d.decision;
    }
    const totals = computeReviewTotals(diffFiles ?? [], decisions);
    const verifyFailedCount = countVerifyFailures(subtasks, runs);
    const subtaskDone = subtasks.filter((s) => s.status === 'merged').length;
    const verifyLabel = verifySummaryLabel(subtasks, runs);
    const conflictFiles = review?.mergeReadiness?.conflictFiles ?? [];
    const subtaskIds = new Set(subtasks.map((s) => s.id));
    const permissionCalls = input.permissions.filter(
      (p) => p.subtaskId !== null && p.subtaskId !== undefined && subtaskIds.has(p.subtaskId),
    ).length;
    const calledCount = (plan.approvedAt !== null ? 1 : 0) + permissionCalls + 1;
    const integrationBranch = plan.integrationBranch ?? `integration/${plan.id}`;

    cards.push({
      ...base,
      createdAt: plan.updatedAt,
      id: `delivery:${plan.id}`,
      kind: 'delivery',
      blocking: INBOX_KIND_SPECS.delivery.blocking,
      title: plan.title,
      totals,
      subtaskDone,
      subtaskTotal: subtasks.length,
      verifyLabel,
      verifyFailedCount,
      conflictFiles,
      calledCount,
      integrationBranch,
      evidenceReady: diffFiles !== undefined && review !== undefined,
    });

    const readiness = review?.mergeReadiness;
    if (
      readiness !== null &&
      readiness !== undefined &&
      readiness.conflictCheckSupported &&
      readiness.conflictFiles.length > 0
    ) {
      cards.push({
        ...base,
        createdAt: readiness.checkedAt,
        id: `conflict:${plan.id}`,
        kind: 'conflict',
        blocking: INBOX_KIND_SPECS.conflict.blocking,
        title: plan.title,
        conflictFiles: readiness.conflictFiles,
        mainAhead: readiness.mainAhead,
        integrationBranch,
      });
    }
  }

  const pendingPermissions = input.permissions.filter((p) => p.status === 'pending');
  const running: RunningRow[] = [];
  for (const fact of input.activeRuns) {
    if (isTerminalRunStatus(fact.status)) {
      continue;
    }
    const channel = fact.channelId !== null ? channelsById.get(fact.channelId) : undefined;
    const linked = fact.subtaskId !== null ? subtaskById.get(fact.subtaskId) : undefined;
    const agentLabel =
      (linked !== undefined ? agentLabelOfSubtask(linked.subtask, rosterById) : null) ??
      (fact.subtaskId === null ? channelAgentLabel(channel, rosterById) : null) ??
      (fact.adapterId !== null ? adapterDisplayName(fact.adapterId) : null) ??
      '未指派智能体';
    const threadTitle = channel?.title ?? '未知线程';
    const stalled = isStalled(fact, input.now);
    const idleMinutes =
      fact.lastOutputAt !== null ? idleMinutesOf(fact.lastOutputAt, input.now) : 0;
    const verbPrefix = toolCategoryVerb(fact.lastToolCategory);
    const awaitingPermission =
      pendingPermissions.find((p) => p.runId === fact.runId) ??
      (fact.channelId !== null
        ? pendingPermissions.find((p) => (p.channelId ?? null) === fact.channelId)
        : undefined);
    const awaitingLabel =
      awaitingPermission === undefined
        ? null
        : awaitingPermission.command !== undefined &&
            awaitingPermission.command !== null &&
            awaitingPermission.command.trim().length > 0
          ? awaitingPermission.command
          : awaitingPermission.toolName;
    const verb =
      awaitingLabel !== null
        ? `等待授权：${awaitingLabel}`
        : stalled
          ? `已 ${idleMinutes} 分钟没有输出`
          : verbPrefix !== null
            ? `正在${verbPrefix}${fact.lastToolTarget !== null && fact.lastToolTarget.length > 0 ? ` ${fact.lastToolTarget}` : ''}`
            : '正在启动回合';

    running.push({
      id: `run:${fact.runId}`,
      runId: fact.runId,
      workspaceId: linked?.plan.workspaceId ?? channel?.workspaceId ?? null,
      channelId: fact.channelId,
      planId: fact.planId ?? linked?.plan.id ?? null,
      subtaskId: fact.subtaskId,
      agentLabel,
      threadTitle,
      verb,
      startedAt: fact.startedAt,
      elapsedMs: Math.max(0, inboxIsoToEpoch(input.now) - inboxIsoToEpoch(fact.startedAt)),
      stalled,
      idleMinutes,
      awaitingPermission: awaitingPermission !== undefined,
    });

    if (stalled && fact.lastOutputAt !== null) {
      cards.push({
        id: `stalled:${fact.runId}`,
        kind: 'stalled',
        blocking: INBOX_KIND_SPECS.stalled.blocking,
        createdAt: fact.lastOutputAt,
        workspaceId: linked?.plan.workspaceId ?? channel?.workspaceId ?? null,
        channelId: fact.channelId,
        planId: fact.planId ?? linked?.plan.id ?? null,
        subtaskId: fact.subtaskId,
        agentLabel,
        threadTitle,
        runId: fact.runId,
        lastOutputAt: fact.lastOutputAt,
        idleMinutes,
      });
    }
  }

  for (const detail of Object.values(input.planDetails)) {
    const detailRuns = Array.isArray(detail?.runs) ? detail.runs : [];
    const detailSubtasks = Array.isArray(detail?.subtasks) ? detail.subtasks : [];
    for (const run of detailRuns) {
      if (run.adapterId !== 'pi' || run.outOfScopePaths.length === 0) {
        continue;
      }
      if (input.interactiveApprovalByAdapter?.[run.adapterId] !== false) {
        continue;
      }
      const subtask = detailSubtasks.find((s) => s.id === run.subtaskId);
      if (subtask === undefined) {
        continue;
      }
      const latestRun = getLatestSubtaskRun(detailRuns, run.subtaskId);
      if (latestRun?.id !== run.id || subtask.status !== 'failed') {
        continue;
      }
      const channel = channelsById.get(detail.plan.plannerChannelId);
      cards.push({
        id: `escape:${run.id}`,
        kind: 'escape',
        blocking: INBOX_KIND_SPECS.escape.blocking,
        createdAt: run.finishedAt ?? run.startedAt,
        workspaceId: detail.plan.workspaceId,
        channelId: detail.plan.plannerChannelId,
        planId: detail.plan.id,
        subtaskId: run.subtaskId,
        agentLabel: agentLabelOfSubtask(subtask, rosterById),
        threadTitle: channel?.title ?? null,
        runId: run.id,
        adapterLabel: adapterDisplayName(run.adapterId),
        planTitle: detail.plan.title,
        subtaskTitle: subtask.title,
        paths: run.outOfScopePaths,
      });
    }
  }

  const dismissed = new Set(input.dismissed);
  const visible = cards.filter((c) => !dismissed.has(c.id)).sort(compareCards);
  const blocking = visible.filter((c) => c.blocking);
  const later = visible.filter((c) => !c.blocking);

  const presenceByChannelId: Record<string, PresenceState> = {};
  for (const channel of input.channels) {
    const needsYou = blocking.some((c) => c.channelId === channel.id);
    const isRunning = running.some((r) => r.channelId === channel.id);
    presenceByChannelId[channel.id] = needsYou ? 'attend' : isRunning ? 'run' : 'done';
  }

  return {
    cards: visible,
    blocking,
    later,
    running,
    presenceByChannelId,
    attentionCount: blocking.length,
  };
}

export function deriveBrief(args: {
  readonly now: string;
  readonly awaySince: string;
  readonly model: InboxModel;
  readonly plans?: readonly ExecutionPlan[];
  readonly planDetails?: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId?: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId?: Readonly<Record<string, readonly DiffFileEntry[]>>;
  readonly permissions?: readonly PermissionRequestRecord[];
  readonly lessonsByWorkspaceId?: Readonly<Record<string, readonly WorkspaceLesson[]>>;
  readonly adversarialConflictPlanIds?: readonly string[];
}): BriefFact | null {
  const awayMs = inboxIsoToEpoch(args.now) - inboxIsoToEpoch(args.awaySince);
  if (awayMs < 30 * INBOX_MINUTE_MS) {
    return null;
  }
  const awaySinceEpoch = inboxIsoToEpoch(args.awaySince);
  const bro = deriveBroMorningBrief(args);
  const produced =
    args.model.cards.some((c) => inboxIsoToEpoch(c.createdAt) >= awaySinceEpoch) ||
    args.model.running.some((r) => inboxIsoToEpoch(r.startedAt) >= awaySinceEpoch) ||
    hasBroBriefContent(bro);
  if (!produced) {
    return null;
  }
  const deliveredCount = args.model.cards.filter(
    (c) => c.kind === 'delivery' && inboxIsoToEpoch(c.createdAt) >= awaySinceEpoch,
  ).length;
  const waitingCount = args.model.blocking.length;
  const stalledCount = args.model.cards.filter((c) => c.kind === 'stalled').length;

  const lines: BriefLine[] = [];
  if (deliveredCount > 0) {
    lines.push({ kind: 'delivered', text: `你离开期间有 ${deliveredCount} 个交付待你验收` });
  }
  if (waitingCount > 0) {
    lines.push({ kind: 'waiting', text: `${waitingCount} 件事在等你` });
  }
  if (stalledCount > 0) {
    lines.push({ kind: 'stalled', text: `${stalledCount} 个 agent 无进展` });
  }

  return {
    awayMinutes: Math.floor(awayMs / INBOX_MINUTE_MS),
    deliveredCount,
    waitingCount,
    stalledCount,
    lines,
    ...(bro !== null ? { bro } : {}),
  };
}
