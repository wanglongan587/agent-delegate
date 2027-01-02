import { reviewEvidence } from './review-evidence.js';
import { latestTask, taskMessagesFor, materials, planTask } from './task-context.js';
import { matchesSource } from '../routing/delegation-policy.js';
import {
  type AdapterId,
  type ExecutionPlan,
  type IsolationMode,
  type MessageChangedFileRef,
  type MessageMetadata,
  parseSafeNativeSessionId,
  type PlannerChannel,
  type PlannerWakeupTrigger,
  type ReasoningEffort,
  type RosterAgent,
  type SafeSessionId,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  type DriverRunCompletion,
  hasPiSessionFile,
  safeUnlinkPiSessionFile,
} from '../runs/index.js';
import { resolveSessionOverlayDir } from '../../config/index.js';
import {
  extractInspectedFiles,
  extractThinkingText,
  isPolicyFailureCompletion,
} from '../../domain/runs/turn-event-projection.js';
import type { DriverImageAttachment } from '../../ports/agent-driver.js';
import {
  buildPlannerSessionId,
  buildVerificationSessionId,
  type DagOrchestratorContext,
  PLANNER_NO_REPO_NOTICE_CODE,
  PLANNER_NO_REPO_NOTICE_CONTENT,
  type WakeupChannelState,
} from './dag-orchestrator-types.js';
import {
  finalizeLocalTier1PlansAfterWakeup,
  schedulePostDeliveryVerificationIfReady,
} from './planner-post-turn-finalizer.js';
import {
  buildPlannerWakeupPrompt,
  loadMessagesAfter,
  maybeAutoTitlePlannerChannel,
  resolveTurnImagesFromAttachments,
} from './planner-wakeup-prompt.js';
import {
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from './turn-timeline.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

async function executePlannerRunImpl(
  ctx: DagOrchestratorContext,
  input: {
    readonly channel: PlannerChannel;
    readonly workspace: Workspace;
    readonly plannerAgent: RosterAgent;
    readonly plan: ExecutionPlan | null;
    readonly taskId?: number | undefined;
    readonly sessionId: SafeSessionId;
    readonly prompt: string;
    readonly images?: readonly DriverImageAttachment[];
    readonly skillIds: readonly string[];
    readonly resumeNativeSessionId: string | undefined;
    readonly effectiveCwd: string | undefined;
    readonly isolationMode: IsolationMode;
    readonly worktreePath: string | null;
    readonly worktreeSnapshotId: string | null;
    readonly hasPlannerMcp: boolean;
    readonly orchestratorReadOnly?: boolean;
    readonly applyChannelOverrides?: boolean;
    readonly modelOverride?: string | null | undefined;
    readonly effortOverride?: ReasoningEffort | null | undefined;
    readonly state: WakeupChannelState;
    readonly abortSignal: AbortSignal;
  },
): Promise<{
  completion: DriverRunCompletion | null;
  runId: string | null;
  error: string | null;
}> {
  const cwd = input.effectiveCwd;
  const workspaceBound = cwd !== undefined;
  const effectiveReadOnly = input.orchestratorReadOnly === true;
  const allowChannelOverrides = input.applyChannelOverrides !== false;
  const effectiveModel =
    input.modelOverride ??
    (allowChannelOverrides ? input.channel.sessionModelOverride : null) ??
    input.plannerAgent.model ??
    undefined;
  const effectiveEffort =
    input.effortOverride ??
    (allowChannelOverrides ? input.channel.sessionEffortOverride : null) ??
    input.plannerAgent.reasoningEffort ??
    undefined;

  let runId: string;
  try {
    const current = ctx.currentGroup?.(input.channel.workspaceId, input.taskId);
    const confirmed = input.state.lastRoutingGroup;
    if (current?.classifierConfig.sources || confirmed?.classifierConfig.sources) {
      const agent = ctx.rosterAgentsRepo.findById(input.plannerAgent.id);
      if (
        !current?.classifierConfig.sources ||
        !agent?.enabled ||
        !agent.canDelegate ||
        ![current.mainPlannerRoleId, ...current.fallbackPlannerRoleIds].includes(agent.id) ||
        !matchesSource(current, agent) ||
        agent.adapterId !== input.plannerAgent.adapterId ||
        (agent.model ?? null) !== (effectiveModel ?? null) ||
        ctx.getRateLimitedRoleIds?.().has(agent.id) ||
        (confirmed && (current.id !== confirmed.id || current.revision !== confirmed.revision))
      )
        throw new Error('主 Agent 已不可用或分工发生变化，请确认后继续。');
    }
    const created = await ctx.driverRunService.create(
      {
        workspaceId: input.channel.workspaceId,
        channelId: input.channel.id,
        rosterAgentId: input.plannerAgent.id,
        adapterId: input.plannerAgent.adapterId,
        sessionId: input.sessionId,
        prompt: input.prompt,
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
        ...(input.resumeNativeSessionId !== undefined
          ? { resumeNativeSessionId: input.resumeNativeSessionId }
          : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        readOnly: effectiveReadOnly,
        workspaceBound,
        ...(!workspaceBound ? { disableAllTools: true } : {}),
      },
      {
        ...(input.hasPlannerMcp ? { mcpSessionRole: 'planner' as const } : {}),
        ...(input.hasPlannerMcp && input.taskId ? { taskMessageId: input.taskId } : {}),
        allowWholeWorkspace: !effectiveReadOnly,
        isolationMode: input.isolationMode,
        roleCode: input.plannerAgent.monogram ?? null,
        planId: input.plan?.id ?? null,
        worktreeSnapshotId: input.worktreeSnapshotId,
        ...(input.worktreeSnapshotId !== null ? { snapshotId: input.worktreeSnapshotId } : {}),
        worktreePath: input.worktreePath,
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(input.images !== undefined && input.images.length > 0 ? { images: input.images } : {}),
      },
    );
    runId = created.runId;
    input.state.activeRunId = runId;
  } catch (err) {
    return {
      completion: null,
      runId: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let onAbort: (() => void) | undefined;
  if (input.abortSignal.aborted) {
    void ctx.driverRunService.abort(runId).catch(() => {
      // Ignore abort errors when planner run already settled.
    });
  } else {
    onAbort = () => {
      void ctx.driverRunService.abort(runId).catch(() => {
        // Ignore abort errors when planner run already settled.
      });
    };
    input.abortSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const completion = await ctx.driverRunService.waitForRun(runId);
    return { completion, runId, error: null };
  } catch (err) {
    return {
      completion: null,
      runId,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    input.state.activeRunId = null;
    if (onAbort !== undefined) {
      input.abortSignal.removeEventListener('abort', onAbort);
    }
  }
}

export async function executePlannerWakeupImpl(
  ctx: DagOrchestratorContext,
  input: {
    readonly plannerChannelId: string;
    readonly handoffOnly?: boolean;
    readonly triggers: readonly PlannerWakeupTrigger[];
    readonly subtaskIds: readonly string[];
    readonly notes: readonly string[];
    readonly skillIds: readonly string[];
    readonly hintedPlanId: string | null;
    readonly plannerAgentIdOverride?: string | null;
    readonly adapterOverride?: AdapterId | null | undefined;
    readonly modelOverride?: string | null | undefined;
    readonly effortOverride?: ReasoningEffort | null | undefined;
    readonly orchestratorReadOnly?: boolean;
    readonly routingGroup?: TaskRoutingGroup | null;
    readonly routingReceipt?: TaskRoutingReceipt | null;
    readonly verifyReviewerAgent?: RosterAgent | null;
    readonly state: WakeupChannelState;
    readonly myGen: number;
    readonly controller: AbortController;
  },
): Promise<void> {
  const isCancelled = (): boolean =>
    ctx.isDisposed() ||
    !ctx.isStoreOpen() ||
    input.myGen !== input.state.generation ||
    input.controller.signal.aborted;

  if (isCancelled()) {
    return;
  }

  const rawChannel = ctx.channelsRepo.findById(input.plannerChannelId);
  if (rawChannel === null || rawChannel.type !== 'planner') {
    return;
  }
  const workspace = ctx.workspacesRepo.findById(rawChannel.workspaceId);
  if (workspace === null) {
    return;
  }

  const planId = rawChannel.activePlanId ?? input.hintedPlanId;
  const plan = planId !== null ? ctx.executionPlansRepo.findById(planId) : null;
  const effectiveAgentId =
    input.plannerAgentIdOverride ??
    rawChannel.defaultRoleId ??
    plan?.plannerAgentId ??
    input.routingGroup?.mainPlannerRoleId ??
    rawChannel.plannerAgentId ??
    null;
  if (effectiveAgentId === null) {
    return;
  }

  const basePlannerAgent = ctx.rosterAgentsRepo.findById(effectiveAgentId);
  if (basePlannerAgent === null || !basePlannerAgent.enabled) {
    return;
  }
  const applyPlannerChannelOverrides = input.routingGroup == null && input.routingReceipt == null;
  const adapterOverride =
    input.adapterOverride ??
    (applyPlannerChannelOverrides ? rawChannel.sessionAdapterOverride : null);
  const plannerAgent: RosterAgent =
    adapterOverride == null || adapterOverride === basePlannerAgent.adapterId
      ? basePlannerAgent
      : {
          ...basePlannerAgent,
          adapterId: adapterOverride,
          model: null,
          reasoningEffort: null,
        };
  if (workspace.repoPath === null) {
    const latestMessage = ctx.messagesRepo.listRecent(rawChannel.id, 1)[0] ?? null;
    if (latestMessage?.metadata.noticeCode === PLANNER_NO_REPO_NOTICE_CODE) {
      return;
    }
    const notice = ctx.messagesRepo.create({
      channelId: rawChannel.id,
      senderType: 'system',
      senderAgentId: null,
      content: PLANNER_NO_REPO_NOTICE_CONTENT,
      metadata: {
        adapterId: plannerAgent.adapterId,
        noticeCode: PLANNER_NO_REPO_NOTICE_CODE,
      },
      createdAt: ctx.now(),
    });
    ctx.safePublish({
      event_type: 'message.created',
      workspace_id: rawChannel.workspaceId,
      channel_id: rawChannel.id,
      created_at: notice.createdAt,
      payload: { message: notice },
    });
    return;
  }

  const hasPlannerMcp =
    ctx.isPlannerCompatibleAdapter(plannerAgent.adapterId) && plannerAgent.canDelegate;

  const effectiveModel =
    input.modelOverride ??
    (applyPlannerChannelOverrides ? rawChannel.sessionModelOverride : null) ??
    plannerAgent.model ??
    undefined;
  const effectiveEffort =
    input.effortOverride ??
    (applyPlannerChannelOverrides ? rawChannel.sessionEffortOverride : null) ??
    plannerAgent.reasoningEffort ??
    undefined;

  const publishPlannerFailure = (detail: string, runId: string | null): void => {
    if (isCancelled() || !ctx.isStoreOpen()) {
      return;
    }
    const latestChannel = ctx.channelsRepo.findById(rawChannel.id);
    if (latestChannel === null || latestChannel.type !== 'planner') {
      return;
    }
    const currentPlanId = latestChannel.activePlanId ?? plan?.id ?? null;
    const cleanDetail = detail.trim().length > 0 ? detail.trim() : 'Planner run did not complete.';
    const metadata: MessageMetadata = {
      adapterId: plannerAgent.adapterId,
      ...(runId !== null ? { runId } : {}),
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(currentPlanId !== null ? { planId: currentPlanId } : {}),
      ...(input.routingReceipt !== undefined && input.routingReceipt !== null
        ? { routingReceipt: input.routingReceipt }
        : {}),
    };
    const sysMessage = ctx.messagesRepo.create({
      channelId: rawChannel.id,
      senderType: 'system',
      senderAgentId: null,
      content: `[system] Planner (${plannerAgent.displayName} / ${plannerAgent.adapterId}) failed: ${cleanDetail}`,
      metadata,
      createdAt: ctx.now(),
    });
    ctx.safePublish({
      event_type: 'message.created',
      workspace_id: rawChannel.workspaceId,
      channel_id: rawChannel.id,
      ...(runId !== null ? { run_id: runId } : {}),
      payload: { message: sysMessage },
    });
  };

  const useWorktree =
    rawChannel.isolationMode === 'worktree' &&
    workspace.kind === 'git' &&
    workspace.repoPath !== null;
  let effectiveCwd: string | undefined = workspace.repoPath ?? undefined;
  let effectiveIsolationMode: IsolationMode = 'local';
  let effectiveWorktreePath: string | null = null;
  let directWorktreeSnapshotId: string | null = null;

  if (useWorktree) {
    try {
      const wt = await ctx.worktreeManager.ensureDirectChannelWorktree({
        workspaceId: workspace.id,
        workspace,
        channelId: rawChannel.id,
        worktreeInclude: workspace.worktreeInclude,
      });
      if (isCancelled()) {
        return;
      }
      effectiveCwd = wt.worktreePath;
      effectiveIsolationMode = 'worktree';
      effectiveWorktreePath = wt.worktreePath;
      if (ctx.worktreeSnapshotService !== undefined) {
        const snap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
          workspaceId: workspace.id,
          channelId: rawChannel.id,
          worktreePath: wt.worktreePath,
          baseCommit: wt.baseCommit,
          headCommit: wt.baseCommit,
          branchName: `refs/delegate/channels/${rawChannel.id}`,
          state: 'active',
        });
        directWorktreeSnapshotId = snap.id;
        if (wt.created) {
          await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
            workspace.id,
            DEFAULT_WORKTREE_MAX_SLOTS,
            {
              repoPath: workspace.repoPath,
              protectedSnapshotIds: new Set([snap.id]),
            },
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      publishPlannerFailure(`Failed to prepare direct channel worktree: ${msg}`, null);
      return;
    }
  }

  const primaryTrigger = input.triggers[0]!;
  const summaryText =
    input.notes.length > 0
      ? input.notes.join(' | ').slice(0, 400)
      : `Triggers: ${input.triggers.join(', ')}`;

  ctx.safePublish({
    event_type: 'plan.planner_wakeup',
    workspace_id: rawChannel.workspaceId,
    channel_id: rawChannel.id,
    payload: {
      workspaceId: rawChannel.workspaceId,
      plannerChannelId: rawChannel.id,
      planId: plan?.id ?? null,
      trigger: primaryTrigger,
      ...(input.subtaskIds.length === 1 ? { subtaskId: input.subtaskIds[0]! } : {}),
      summary: summaryText,
    },
  });

  const boundId =
    input.routingReceipt?.taskMessageId ??
    (plan ? planTask(ctx.messagesRepo, plan)?.metadata.sourceTaskId : undefined);
  const scoped = !!ctx.currentGroup?.(rawChannel.workspaceId, boundId)?.classifierConfig.sources;
  const taskId = scoped
    ? (boundId ?? (!plan ? latestTask(ctx.messagesRepo, rawChannel.id) : undefined))
    : undefined;
  const sessionId = scoped
    ? buildVerificationSessionId(rawChannel.id, plannerAgent.id, ctx.idGenerator().slice(0, 12))
    : buildPlannerSessionId(rawChannel.id, plannerAgent.id, adapterOverride);
  const storedSession = scoped
    ? null
    : ctx.roomAgentSessionsRepo.find(rawChannel.id, plannerAgent.id);
  const defaultSandboxPath = resolveSessionOverlayDir(ctx.statePaths, sessionId);
  const existingSession =
    adapterOverride != null && storedSession?.sandboxPath !== defaultSandboxPath
      ? null
      : storedSession;
  const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
  const hadPriorSession =
    Boolean(existingSession?.cliSessionId) ||
    hasPiSessionFile(knownSandboxPath, ctx.statePaths.sessionsDir, ctx.localFs);

  const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
  const unseenMessages = scoped
    ? taskId
      ? taskMessagesFor(ctx.messagesRepo, rawChannel.id, taskId)
      : []
    : loadMessagesAfter(ctx.messagesRepo, rawChannel.id, lastSeenMsgId);
  let maxInputMsgId =
    unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
  const promptMessages = hadPriorSession
    ? unseenMessages.filter(
        (m) => !(m.senderType === 'agent' && m.senderAgentId === plannerAgent.id),
      )
    : unseenMessages;

  const subtasks = plan !== null ? ctx.subtasksRepo.listByPlan(plan.id) : [];
  const allRosterAgents = ctx.rosterAgentsRepo.list();
  const agentNamesById = new Map(allRosterAgents.map((a) => [a.id, a.displayName]));
  const effectiveOrchestratorReadOnly =
    scoped ||
    input.orchestratorReadOnly === true ||
    (plannerAgent.permissionMode ?? 'workspace_write') === 'readonly_review';
  const firstUserMsg = promptMessages.find((m) => m.senderType === 'user');
  if (firstUserMsg !== undefined) {
    input.state.pendingDeliveryUserRequest = firstUserMsg.content;
  }

  const prompt = buildPlannerWakeupPrompt(ctx.subtaskRunsRepo, {
    channel: rawChannel,
    plan,
    subtasks,
    triggers: input.triggers,
    changedSubtaskIds: input.subtaskIds,
    notes: input.notes,
    unseenMessages: promptMessages,
    agentNamesById,
    hasPlannerMcp,
    effectiveCwd: effectiveCwd ?? null,
    orchestratorReadOnly: effectiveOrchestratorReadOnly,
    routingGroup: input.routingGroup ?? null,
    rosterAgents: allRosterAgents,
    deliberateDecisions: ctx.deliberateDecisionsRepo?.listByWorkspace(rawChannel.workspaceId, {
      status: 'active',
    }),
  });

  let recoveredFromStaleSession = false;
  const plannerTurnImages = resolveTurnImagesFromAttachments(
    ctx.channelAttachments,
    rawChannel.id,
    promptMessages,
  );
  const lastWrite =
    scoped && input.handoffOnly
      ? promptMessages.findLast(
          (m) =>
            m.senderType === 'agent' &&
            m.metadata.runId &&
            m.metadata.changedFiles?.length &&
            m.metadata.routingReceipt?.changeDigest &&
            !m.metadata.routingReceipt.isVerificationTurn,
        )
      : undefined;
  const handoff =
    lastWrite?.metadata.routingReceipt && lastWrite.metadata.runId
      ? await reviewEvidence(
          ctx,
          workspace.id,
          rawChannel.id,
          effectiveCwd,
          { ...lastWrite.metadata.routingReceipt, reviewedRunId: lastWrite.metadata.runId },
          promptMessages,
          'handoff',
        )
      : '';
  if (isCancelled()) return;
  let attempt = await executePlannerRunImpl(ctx, {
    channel: rawChannel,
    workspace,
    plannerAgent,
    plan,
    taskId,
    sessionId,
    prompt: prompt + materials(promptMessages, plannerTurnImages) + handoff,
    ...(plannerTurnImages.length > 0 ? { images: plannerTurnImages } : {}),
    skillIds: input.skillIds,
    resumeNativeSessionId: existingSession?.cliSessionId ?? undefined,
    effectiveCwd,
    isolationMode: effectiveIsolationMode,
    worktreePath: effectiveWorktreePath,
    worktreeSnapshotId: directWorktreeSnapshotId,
    hasPlannerMcp,
    orchestratorReadOnly: effectiveOrchestratorReadOnly,
    applyChannelOverrides: applyPlannerChannelOverrides,
    modelOverride: input.modelOverride,
    effortOverride: input.effortOverride,
    state: input.state,
    abortSignal: input.controller.signal,
  });

  const persistAbortedPlannerSession = (completion: DriverRunCompletion | null): void => {
    if (ctx.isDisposed() || !ctx.isStoreOpen() || completion === null) {
      return;
    }
    const abortedNativeId = parseSafeNativeSessionId(completion.nativeSessionId);
    if (abortedNativeId !== null || existingSession !== null) {
      ctx.roomAgentSessionsRepo.upsert({
        channelId: rawChannel.id,
        rosterAgentId: plannerAgent.id,
        cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
        sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
        lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
        updatedAt: ctx.now(),
      });
    }
  };

  if (isCancelled()) {
    persistAbortedPlannerSession(attempt.completion);
    return;
  }
  if (attempt.completion === null) {
    publishPlannerFailure(attempt.error ?? 'Failed to start Planner CLI run.', attempt.runId);
    return;
  }

  if (
    hadPriorSession &&
    attempt.completion.status === 'failed' &&
    attempt.completion.failureReason === 'error' &&
    !isPolicyFailureCompletion(attempt.completion) &&
    !isCancelled()
  ) {
    ctx.roomAgentSessionsRepo.clearCliSession(rawChannel.id, plannerAgent.id, {
      resetLastSeen: false,
    });
    await ctx.driverRunService.disposeSession(sessionId);
    if (existingSession?.sandboxPath) {
      safeUnlinkPiSessionFile(existingSession.sandboxPath, ctx.statePaths.sessionsDir, ctx.localFs);
    }
    safeUnlinkPiSessionFile(defaultSandboxPath, ctx.statePaths.sessionsDir, ctx.localFs);

    if (isCancelled()) {
      return;
    }

    recoveredFromStaleSession = true;
    const freshPlan = plan !== null ? ctx.executionPlansRepo.findById(plan.id) : null;
    const freshSubtasks = freshPlan !== null ? ctx.subtasksRepo.listByPlan(freshPlan.id) : [];
    const fullPrompt = buildPlannerWakeupPrompt(ctx.subtaskRunsRepo, {
      channel: rawChannel,
      plan: freshPlan,
      subtasks: freshSubtasks,
      triggers: input.triggers,
      changedSubtaskIds: input.subtaskIds,
      notes: input.notes,
      unseenMessages: promptMessages,
      agentNamesById,
      hasPlannerMcp,
      effectiveCwd: effectiveCwd ?? null,
      orchestratorReadOnly: effectiveOrchestratorReadOnly,
      routingGroup: input.routingGroup ?? null,
      rosterAgents: allRosterAgents,
      deliberateDecisions: ctx.deliberateDecisionsRepo?.listByWorkspace(rawChannel.workspaceId, {
        status: 'active',
      }),
      staleSessionRecovery: true,
    });

    const fullPlannerImages = resolveTurnImagesFromAttachments(
      ctx.channelAttachments,
      rawChannel.id,
      promptMessages,
    );
    attempt = await executePlannerRunImpl(ctx, {
      channel: rawChannel,
      workspace,
      plannerAgent,
      plan: freshPlan,
      taskId,
      sessionId,
      prompt: fullPrompt + materials(promptMessages, fullPlannerImages) + handoff,
      ...(fullPlannerImages.length > 0 ? { images: fullPlannerImages } : {}),
      skillIds: input.skillIds,
      resumeNativeSessionId: undefined,
      effectiveCwd,
      isolationMode: effectiveIsolationMode,
      worktreePath: effectiveWorktreePath,
      worktreeSnapshotId: directWorktreeSnapshotId,
      hasPlannerMcp,
      orchestratorReadOnly: effectiveOrchestratorReadOnly,
      applyChannelOverrides: applyPlannerChannelOverrides,
      modelOverride: input.modelOverride,
      effortOverride: input.effortOverride,
      state: input.state,
      abortSignal: input.controller.signal,
    });

    if (isCancelled()) {
      persistAbortedPlannerSession(attempt.completion);
      return;
    }
    if (attempt.completion === null) {
      publishPlannerFailure(attempt.error ?? 'Failed to restart Planner CLI run.', attempt.runId);
      return;
    }
  }

  const completion = attempt.completion;
  if (completion.status !== 'completed') {
    if (completion.failureReason === 'rate_limited') {
      ctx.recordRateLimitedRole(plannerAgent.id);
    }
    if (completion.status === 'aborted' || completion.status === 'stopped') {
      persistAbortedPlannerSession(completion);
    }
    if (!isCancelled()) {
      const reason =
        completion.error ??
        (completion.status === 'timed_out'
          ? 'Planner turn timed out.'
          : completion.status === 'aborted'
            ? 'Planner turn was aborted.'
            : `Planner exited with status "${completion.status}".`);
      publishPlannerFailure(reason, completion.runId);
    }
    return;
  }

  const trimmedText = completion.text.trim();
  const traceRepoPath = effectiveCwd ?? workspace.repoPath ?? null;
  const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
  const { timeline, durationMs } = extractTurnTimeline(completion.events, {
    repoPath: traceRepoPath,
  });
  let createdMessageId: number | null = null;
  if (trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0) {
    const latestChannel = ctx.channelsRepo.findById(rawChannel.id);
    const currentPlanId =
      latestChannel?.type === 'planner' ? (latestChannel.activePlanId ?? plan?.id) : plan?.id;
    const thinking = extractThinkingText(completion.events);
    const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
    const roleCode = plannerAgent.monogram?.trim() ? plannerAgent.monogram.trim() : null;
    const lastTurnChangedFilesGetter = ctx.getLastTurnChangedFiles();
    let changedFiles: readonly MessageChangedFileRef[] = [];
    if (lastTurnChangedFilesGetter !== undefined && workspace.kind !== 'virtual') {
      try {
        changedFiles = await lastTurnChangedFilesGetter({
          workspaceId: rawChannel.workspaceId,
          channelId: rawChannel.id,
          runId: completion.runId,
          roleCode,
        });
      } catch {
        changedFiles = [];
      }
    } else if (workspace.kind !== 'virtual') {
      changedFiles = extractFallbackChangedFilesFromEvents(
        completion.events,
        traceRepoPath,
        roleCode,
      );
    }
    const isToolOnly = trimmedText.length === 0;
    const toolCallCount =
      timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
    const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedText;
    const resolvedModelMeta = effectiveModel ?? plannerAgent.model ?? undefined;
    const legacyBase: MessageMetadata = {
      ...(scoped && taskId ? { sourceTaskId: taskId } : {}),
      runId: completion.runId,
      adapterId: completion.adapterId,
      ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(currentPlanId !== null && currentPlanId !== undefined ? { planId: currentPlanId } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
      ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
      ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
      ...(isToolOnly ? { toolOnlyTurn: true } : {}),
      ...(input.routingReceipt !== undefined && input.routingReceipt !== null
        ? { routingReceipt: input.routingReceipt }
        : {}),
    };
    const metadata = safeBuildTurnMessageMetadata(
      legacyBase,
      {
        ...(timeline.length > 0 ? { timeline } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
      (warn) => {
        process.stderr.write(`[dag-orchestrator] timeline metadata fallback: ${warn}\n`);
      },
    );
    const agentMessage = ctx.messagesRepo.create({
      channelId: rawChannel.id,
      senderType: 'agent',
      senderAgentId: plannerAgent.id,
      content: finalContent,
      metadata,
      createdAt: ctx.now(),
    });
    createdMessageId = agentMessage.id;
    ctx.safePublish({
      event_type: 'message.created',
      workspace_id: rawChannel.workspaceId,
      channel_id: rawChannel.id,
      run_id: completion.runId,
      created_at: agentMessage.createdAt,
      payload: { message: agentMessage },
    });
    maybeAutoTitlePlannerChannel(ctx, rawChannel.id);
  }

  const nextCliSessionId =
    parseSafeNativeSessionId(completion.nativeSessionId) ??
    (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

  const concurrentUnseen = loadMessagesAfter(ctx.messagesRepo, rawChannel.id, maxInputMsgId).filter(
    (m) => createdMessageId === null || (m.id !== createdMessageId && m.id < createdMessageId),
  );
  const nextLastSeenMsgId =
    concurrentUnseen.length === 0
      ? (createdMessageId ?? maxInputMsgId)
      : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

  if (!scoped)
    ctx.roomAgentSessionsRepo.upsert({
      channelId: rawChannel.id,
      rosterAgentId: plannerAgent.id,
      cliSessionId: nextCliSessionId,
      sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
      lastSeenMsgId: nextLastSeenMsgId,
      updatedAt: ctx.now(),
    });

  const completedAnyTier1Plan = finalizeLocalTier1PlansAfterWakeup(ctx, rawChannel, trimmedText);
  schedulePostDeliveryVerificationIfReady(ctx, {
    rawChannel,
    plannerAgent,
    plan,
    state: input.state,
    completedAnyTier1Plan,
    trimmedText,
    createdMessageId,
    routingGroup: input.routingGroup,
    routingReceipt: input.routingReceipt,
  });
}
