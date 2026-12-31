import {
  waitForSpecialist,
  recordSpecialistFailure,
  specialistChanges,
} from './specialist-result.js';
import { reviewEvidence, isDocumentTypo } from './review-evidence.js';
import { assessReview, repairReview, repairScope } from './review-repair.js';
import { beginStep, closeStep, combinedFiles, currentStep } from './delegation-checkpoint.js';
import type { DelegationStep } from '../../ports/delegation.js';
import { completeLocalReview } from './local-delegation-review.js';
import { buildVerificationReviewContext, independentReview } from './independent-review.js';
import { changeDigest } from './delegation-record.js';
import { matchesSource, reviewCandidates } from '../routing/delegation-policy.js';
import { consumePendingForkMarker } from './direct-session-fork.js';
import { taskMessagesFor, materials } from './task-context.js';
import {
  type IsolationMode,
  type Message,
  type MessageMetadata,
  parseSafeNativeSessionId,
  type RosterAgent,
  type TaskRoutingReceipt,
  TaskRoutingReceiptSchema,
} from '@agent-delegate/contracts';
import {
  type DriverRunCompletion,
  hasPiSessionFile,
  safeUnlinkPiSessionFile,
} from '../runs/index.js';
import { resolveSessionOverlayDir } from '../../config/index.js';
import { buildDeltaTranscript } from '../../domain/room/room-turn-prompt.js';
import {
  extractInspectedFiles,
  extractThinkingText,
  isPolicyFailureCompletion,
} from '../../domain/runs/turn-event-projection.js';
import type { DriverImageAttachment } from '../../ports/agent-driver.js';
import {
  buildDirectSpecialistSessionId,
  buildVerificationSessionId,
  type DagOrchestratorContext,
  type DirectSpecialistTurnInput,
  type WakeupChannelState,
} from './dag-orchestrator-types.js';
import {
  loadMessagesAfter,
  maybeAutoTitlePlannerChannel,
  resolveTurnImagesFromAttachments,
} from './planner-wakeup-prompt.js';
import {
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from './turn-timeline.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export async function executeDirectSpecialistTurnImpl(
  ctx: DagOrchestratorContext,
  input: {
    readonly req: DirectSpecialistTurnInput;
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

  const rawChannel = ctx.channelsRepo.findById(input.req.channel.id);
  if (rawChannel === null || rawChannel.type !== 'planner') {
    return;
  }
  const workspace = ctx.workspacesRepo.findById(rawChannel.workspaceId);
  if (workspace === null) {
    return;
  }
  const rosterAgent = ctx.rosterAgentsRepo.findById(input.req.agent.id);
  if (rosterAgent === null || !rosterAgent.enabled) {
    return;
  }

  const applyChannelOverrides =
    input.req.isVerificationTurn !== true &&
    (input.req.routingReceipt === undefined ||
      (rawChannel.defaultRoleId !== null && rawChannel.defaultRoleId === rosterAgent.id));
  const adapterOverride =
    input.req.isVerificationTurn !== true
      ? (input.req.adapterOverride ??
        (applyChannelOverrides ? rawChannel.sessionAdapterOverride : null))
      : null;
  const agent: RosterAgent =
    adapterOverride == null || adapterOverride === rosterAgent.adapterId
      ? rosterAgent
      : {
          ...rosterAgent,
          adapterId: adapterOverride,
          model: null,
          reasoningEffort: null,
          executionTarget:
            adapterOverride === 'antigravity' ? rosterAgent.executionTarget : 'headless_cli',
        };

  const effectiveModel =
    input.req.modelOverride ??
    (applyChannelOverrides ? rawChannel.sessionModelOverride : null) ??
    agent.model ??
    undefined;
  const effectiveEffort =
    input.req.effortOverride ??
    (applyChannelOverrides ? rawChannel.sessionEffortOverride : null) ??
    agent.reasoningEffort ??
    undefined;

  const directReadOnly =
    input.req.readOnlyOverride === true ||
    input.req.isVerificationTurn === true ||
    (agent.permissionMode ?? 'workspace_write') === 'readonly_review';
  let effectiveReceipt: TaskRoutingReceipt | undefined =
    input.req.routingReceipt !== undefined
      ? { ...input.req.routingReceipt, readOnly: directReadOnly }
      : undefined;

  const publishSpecialistFailure = (detail: string, runId: string | null): void => {
    if (isCancelled() || !ctx.isStoreOpen()) {
      return;
    }
    recordSpecialistFailure(
      ctx,
      rawChannel,
      agent,
      detail,
      runId,
      effectiveReceipt,
      effectiveModel,
      effectiveEffort,
    );
  };

  const group = ctx.currentGroup?.(rawChannel.workspaceId);
  const managed = group?.classifierConfig.sources !== undefined;
  if (
    effectiveReceipt &&
    (effectiveReceipt.selectedAdapterId !== agent.adapterId ||
      effectiveReceipt.selectedModel !== (effectiveModel ?? null) ||
      (managed &&
        (group.revision !== effectiveReceipt.routingRevision ||
          group.id !== effectiveReceipt.routingGroupId ||
          (!effectiveReceipt.manualOverride && !matchesSource(group, agent)))))
  ) {
    publishSpecialistFailure('已暂停，模型或分工已更改，请确认后继续。', null);
    return;
  }
  let step: DelegationStep | undefined;
  const stillAuthorized = () => {
    if (!managed) return true;
    if (step && !currentStep(ctx, step) && !effectiveReceipt?.manualOverride) return false;
    const now = ctx.currentGroup?.(rawChannel.workspaceId);
    const fresh = ctx.rosterAgentsRepo.findById(agent.id);
    return (
      !!fresh?.enabled &&
      now?.id === group.id &&
      now.revision === group.revision &&
      fresh.permissionMode === rosterAgent.permissionMode &&
      fresh.model === rosterAgent.model &&
      fresh.adapterId === rosterAgent.adapterId &&
      (effectiveReceipt?.manualOverride || matchesSource(now, fresh)) &&
      (!input.req.isVerificationTurn ||
        reviewCandidates(now, [fresh], ctx.doctorSnapshot?.() ?? null).length > 0)
    );
  };
  const useWorktree =
    input.req.cwdOverride === undefined &&
    rawChannel.isolationMode === 'worktree' &&
    workspace.kind === 'git' &&
    workspace.repoPath !== null;
  let effectiveCwd: string | undefined = input.req.cwdOverride ?? workspace.repoPath ?? undefined;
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
      publishSpecialistFailure(`Failed to prepare direct channel worktree: ${msg}`, null);
      return;
    }
  }

  if (
    agent.executionTarget === 'antigravity_ide' &&
    !directReadOnly &&
    !input.req.isVerificationTurn &&
    effectiveCwd !== undefined
  ) {
    const handoff = await ctx.antigravityCompanionHandoff({
      cwd: effectiveCwd,
      channelTitle: rawChannel.title,
      roleDisplayName: agent.displayName,
      prompt: input.req.overridePrompt ?? input.req.message?.content ?? '请完成当前前端开发任务。',
    });
    if (isCancelled()) {
      return;
    }
    if (handoff.handedOff) {
      const handoffReceipt = effectiveReceipt
        ? TaskRoutingReceiptSchema.parse({
            ...effectiveReceipt,
            reason: handoff.reason,
          })
        : undefined;
      const handoffContent = [
        `已移交至本机 Antigravity IDE 伴生窗口处理（工作目录：\`${effectiveCwd}\`）。`,
        '',
        handoff.briefMarkdown,
      ].join('\n');
      const agentMessage = ctx.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: handoffContent,
        metadata: {
          adapterId: agent.adapterId,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(handoffReceipt !== undefined ? { routingReceipt: handoffReceipt } : {}),
        },
        createdAt: ctx.now(),
      });
      ctx.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        created_at: agentMessage.createdAt,
        payload: { message: agentMessage },
      });
      maybeAutoTitlePlannerChannel(ctx, rawChannel.id);
      return;
    }
    if (effectiveReceipt !== undefined) {
      effectiveReceipt = TaskRoutingReceiptSchema.parse({
        ...effectiveReceipt,
        usedFallbackReason: effectiveReceipt.usedFallbackReason ?? handoff.reason,
      });
    }
  }

  const isFreshCleanSession =
    input.req.freshCleanSession === true ||
    (managed && effectiveReceipt?.taskMessageId !== undefined);
  const sessionId = isFreshCleanSession
    ? buildVerificationSessionId(rawChannel.id, agent.id, ctx.idGenerator().slice(0, 12))
    : buildDirectSpecialistSessionId(rawChannel.id, agent.id, adapterOverride);
  const storedSession = isFreshCleanSession
    ? null
    : ctx.roomAgentSessionsRepo.find(rawChannel.id, agent.id);
  const defaultSandboxPath = resolveSessionOverlayDir(ctx.statePaths, sessionId);
  const existingSession =
    isFreshCleanSession ||
    (adapterOverride != null && storedSession?.sandboxPath !== defaultSandboxPath)
      ? null
      : storedSession;
  const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;

  const pendingForkMarker = isFreshCleanSession
    ? null
    : (consumePendingForkMarker(ctx.statePaths.sessionsDir, knownSandboxPath, ctx.localFs) ??
      (knownSandboxPath !== defaultSandboxPath
        ? consumePendingForkMarker(ctx.statePaths.sessionsDir, defaultSandboxPath, ctx.localFs)
        : null));
  const pendingFork = pendingForkMarker !== null;
  const effectiveInitialResumeId = isFreshCleanSession
    ? undefined
    : (existingSession?.cliSessionId ??
      parseSafeNativeSessionId(pendingForkMarker?.nativeSessionId) ??
      undefined);
  const hadPriorSession =
    !isFreshCleanSession &&
    (Boolean(effectiveInitialResumeId) ||
      hasPiSessionFile(knownSandboxPath, ctx.statePaths.sessionsDir, ctx.localFs));

  const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
  const unseenMessages = isFreshCleanSession
    ? []
    : loadMessagesAfter(ctx.messagesRepo, rawChannel.id, lastSeenMsgId);
  let maxInputMsgId =
    unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
  const taskId = effectiveReceipt?.taskMessageId;
  const taskMessages =
    managed && taskId ? taskMessagesFor(ctx.messagesRepo, rawChannel.id, taskId) : [];
  if (managed && taskId && !taskMessages.some((m) => m.id === taskId)) {
    publishSpecialistFailure('尚未找回原始任务，已暂停。', null);
    return;
  }
  if (managed && input.req.isVerificationTurn && effectiveReceipt?.changeDigest) {
    const source = taskMessages.find((m) => m.metadata.runId === effectiveReceipt?.reviewedRunId);
    if (
      changeDigest(ctx.localFs, effectiveCwd, source?.metadata.changedFiles ?? []) !==
      effectiveReceipt.changeDigest
    ) {
      effectiveReceipt = { ...effectiveReceipt, reviewState: 'pending' };
      publishSpecialistFailure('文件已变化，需要重新验证后复核。', null);
      return;
    }
  }
  const promptMessages = taskMessages.length
    ? taskMessages
    : hadPriorSession
      ? unseenMessages.filter((m) => !(m.senderType === 'agent' && m.senderAgentId === agent.id))
      : unseenMessages;

  const agentNamesById = new Map(ctx.rosterAgentsRepo.list().map((a) => [a.id, a.displayName]));
  const buildDirectPrompt = (messages: readonly Message[]) =>
    input.req.overridePrompt?.trim()
      ? input.req.overridePrompt
      : messages.length === 1 && messages[0]?.senderType === 'user'
        ? messages[0].content
        : messages.length
          ? buildDeltaTranscript(messages, agentNamesById)
          : (input.req.message?.content ?? 'Continue.');
  const skillIds = input.req.skillIds ?? input.req.message?.metadata.mentionedSkillIds ?? [];
  const workspaceBound = effectiveCwd !== undefined;
  const hasReadReviewFileTool = directReadOnly && workspaceBound;
  const verificationReviewContext = buildVerificationReviewContext(
    managed,
    input.req.isVerificationTurn,
    effectiveReceipt,
    taskMessages,
  );

  const runDirectAttempt = async (
    prompt: string,
    resumeNativeSessionId: string | undefined,
    forkSession?: boolean,
    images?: readonly DriverImageAttachment[],
    textOnly = false,
  ): Promise<{
    completion: DriverRunCompletion | null;
    runId: string | null;
    error: string | null;
  }> => {
    let runId: string;
    try {
      if (!stillAuthorized() || (managed && ctx.getRateLimitedRoleIds?.().has(agent.id)))
        throw new Error('分工或可用状态已变化，请确认后继续。');
      const scope = repairScope(ctx, input.req, taskMessages, effectiveCwd);
      if (!directReadOnly)
        step = beginStep(ctx, rawChannel.id, workspace.id, effectiveCwd, effectiveReceipt);
      const created = await ctx.driverRunService.create(
        {
          workspaceId: rawChannel.workspaceId,
          channelId: rawChannel.id,
          rosterAgentId: agent.id,
          adapterId: agent.adapterId,
          sessionId: textOnly
            ? buildVerificationSessionId(rawChannel.id, agent.id, ctx.idGenerator().slice(0, 12))
            : sessionId,
          ...(textOnly ? { disableAllTools: true } : {}),
          prompt,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(!textOnly && skillIds.length > 0 ? { skillIds } : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          ...(forkSession === true ? { forkSession: true } : {}),
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          readOnly: directReadOnly,
          ...(scope ? { allowPaths: scope } : {}),
          workspaceBound,
        },
        {
          mcpSessionRole: 'executor',
          ...(verificationReviewContext !== undefined
            ? { reviewContext: verificationReviewContext }
            : {}),
          onProcessSpawned: (info) => {
            if (step && ctx.isStoreOpen())
              ctx.ledger?.advance(step, { processId: info.processRunId });
          },
          allowWholeWorkspace: !directReadOnly && !scope,
          isolationMode: effectiveIsolationMode,
          roleCode: agent.monogram ?? null,
          worktreeSnapshotId: directWorktreeSnapshotId,
          ...(directWorktreeSnapshotId !== null ? { snapshotId: directWorktreeSnapshotId } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(forkSession === true ? { forkSession: true } : {}),
          ...(images !== undefined && images.length > 0 ? { images } : {}),
          worktreePath: effectiveWorktreePath,
        },
      );
      runId = created.runId;
      if (step) ctx.ledger?.advance(step, { driverRunId: runId });
      input.state.activeRunId = runId;
    } catch (err) {
      closeStep(ctx, step);
      return {
        completion: null,
        runId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return waitForSpecialist(ctx, runId, input.state, input.controller.signal);
  };

  let recoveredFromStaleSession = false;
  const directTurnImages = resolveTurnImagesFromAttachments(
    ctx.channelAttachments,
    rawChannel.id,
    promptMessages,
  );
  const evidence =
    managed && input.req.isVerificationTurn && effectiveReceipt
      ? await reviewEvidence(
          ctx,
          workspace.id,
          rawChannel.id,
          effectiveCwd,
          effectiveReceipt,
          taskMessages,
          'review',
          { hasReadReviewFileTool },
        )
      : '';
  if (isCancelled()) return;
  const design =
    managed &&
    directReadOnly &&
    effectiveReceipt?.matchedRuleId === 'team_design' &&
    !input.req.isVerificationTurn;
  const prompt =
    buildDirectPrompt(promptMessages) +
    materials(promptMessages, directTurnImages) +
    evidence +
    (managed && !directReadOnly
      ? '\n本轮只负责执行和自测。历史审核记录只作参考，独立复核由系统另行派发。不要代替复核者给出结论或输出审核状态标记。验证命令请单独运行，以便保留本轮证据。'
      : '');
  let attempt = await runDirectAttempt(
    design
      ? prompt +
          '\n请交付可直接转交的方案正文。已有信息足够时直接回答，不必浏览工作区。如果工具被拒绝，不重试被拒操作。'
      : prompt,
    effectiveInitialResumeId,
    pendingFork,
    directTurnImages,
  );

  if (
    design &&
    !isCancelled() &&
    attempt.completion?.status === 'completed' &&
    !attempt.completion.text.trim()
  ) {
    // No executable work is replayed. The second turn has neither tools nor the first turn's private reasoning.
    attempt = await runDirectAttempt(
      prompt +
        '\n上一轮没有输出方案正文。只根据用户已提供的内容给出可交接的方案，禁止使用工具或尝试被拒绝的操作。缺少必要信息时只回复 NEEDS_CONTEXT。',
      undefined,
      undefined,
      directTurnImages,
      true,
    );
  }

  const persistAbortedNativeSession = (completion: DriverRunCompletion | null): void => {
    if (ctx.isDisposed() || !ctx.isStoreOpen() || completion === null) {
      return;
    }
    const abortedNativeId = parseSafeNativeSessionId(completion.nativeSessionId);
    if (abortedNativeId !== null || existingSession !== null) {
      ctx.roomAgentSessionsRepo.upsert({
        channelId: rawChannel.id,
        rosterAgentId: agent.id,
        cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
        sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
        lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
        updatedAt: ctx.now(),
      });
    }
  };

  if (isCancelled()) {
    closeStep(ctx, step, true);
    persistAbortedNativeSession(attempt.completion);
    return;
  }
  if (attempt.completion === null) {
    closeStep(ctx, step, true);
    publishSpecialistFailure(attempt.error ?? 'Failed to start Specialist CLI run.', attempt.runId);
    return;
  }

  if (
    hadPriorSession &&
    !pendingFork &&
    attempt.completion.status === 'failed' &&
    attempt.completion.failureReason === 'error' &&
    !isPolicyFailureCompletion(attempt.completion) &&
    !isCancelled()
  ) {
    ctx.roomAgentSessionsRepo.clearCliSession(rawChannel.id, agent.id, {
      resetLastSeen: true,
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
    const fullMessages = managed
      ? taskMessages
      : loadMessagesAfter(ctx.messagesRepo, rawChannel.id, 0);
    maxInputMsgId = fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
    const fullDirectImages = resolveTurnImagesFromAttachments(
      ctx.channelAttachments,
      rawChannel.id,
      fullMessages,
    );
    attempt = await runDirectAttempt(
      buildDirectPrompt(fullMessages),
      undefined,
      undefined,
      fullDirectImages,
    );

    if (isCancelled()) {
      closeStep(ctx, step, true);
      persistAbortedNativeSession(attempt.completion);
      return;
    }
    if (attempt.completion === null) {
      publishSpecialistFailure(
        attempt.error ?? 'Failed to restart Specialist CLI run.',
        attempt.runId,
      );
      return;
    }
  }

  const completion = attempt.completion;
  if (completion.status !== 'completed')
    closeStep(
      ctx,
      step,
      ctx.channelsRepo.findById(rawChannel.id)?.type === 'planner' &&
        input.controller.signal.aborted,
    );
  if (completion.status !== 'completed') {
    if (completion.failureReason === 'rate_limited') {
      ctx.recordRateLimitedRole(agent.id);
    }
    if (completion.status === 'aborted' || completion.status === 'stopped') {
      persistAbortedNativeSession(completion);
    }
    if (!isCancelled()) {
      const reason =
        completion.error ??
        (completion.status === 'timed_out'
          ? 'Specialist turn timed out.'
          : completion.status === 'aborted'
            ? 'Specialist turn was aborted.'
            : `Specialist exited with status "${completion.status}".`);
      publishSpecialistFailure(reason, completion.runId);
    }
    return;
  }

  const trimmedText = completion.text.trim();
  if (design && (!trimmedText || /^NEEDS_CONTEXT\b/.test(trimmedText))) {
    publishSpecialistFailure(
      '没有获得方案正文。请补充信息或重新生成方案后再继续。',
      completion.runId,
    );
    return;
  }
  const traceRepoPath = effectiveCwd ?? workspace.repoPath ?? null;
  const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
  const { timeline, durationMs } = extractTurnTimeline(completion.events, {
    repoPath: traceRepoPath,
  });
  let createdMessageId: number | null = null;
  if (managed || trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0) {
    const thinking = extractThinkingText(completion.events);
    const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
    let changedFiles = await specialistChanges(
      ctx,
      rawChannel,
      workspace,
      agent,
      completion,
      traceRepoPath,
      directReadOnly,
    );
    if (isCancelled()) {
      closeStep(ctx, step, true);
      return;
    }
    if (!stillAuthorized()) {
      if (effectiveReceipt) effectiveReceipt = { ...effectiveReceipt, reviewState: 'pending' };
      closeStep(ctx, step, true);
      publishSpecialistFailure('分工已变化，本次结果未确认。请检查当前文件。', completion.runId);
      return;
    }
    const isToolOnly = trimmedText.length === 0;
    const toolCallCount =
      timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
    const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedText;
    const resolvedModelMeta = effectiveModel ?? agent.model ?? undefined;
    if (managed && effectiveReceipt) {
      effectiveReceipt = { ...effectiveReceipt, evidenceIds: taskMessages.map((m) => m.id) };
      if (effectiveReceipt.repairOf)
        changedFiles = combinedFiles(
          changedFiles,
          taskMessages.find((m) => m.metadata.runId === effectiveReceipt?.repairOf)?.metadata
            .changedFiles,
        );
      if (input.req.isVerificationTurn) {
        effectiveReceipt = assessReview(
          ctx,
          effectiveReceipt,
          taskMessages,
          trimmedText,
          effectiveCwd,
        );
      } else if (!directReadOnly) {
        const digest = changeDigest(ctx.localFs, effectiveCwd, changedFiles);
        const typo = isDocumentTypo(changedFiles, input.req.message?.content);
        effectiveReceipt = {
          ...effectiveReceipt,
          reviewState: typo && digest && !effectiveReceipt.repairOf ? 'exempt' : 'pending',
          verification: effectiveReceipt.repairOf ? 'unknown' : effectiveReceipt.verification,
          changeDigest: digest,
        };
      }
    }
    const legacyBase: MessageMetadata = {
      runId: completion.runId,
      adapterId: completion.adapterId,
      ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
      ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
      ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
      ...(isToolOnly ? { toolOnlyTurn: true } : {}),
      ...(effectiveReceipt !== undefined ? { routingReceipt: effectiveReceipt } : {}),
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
      senderAgentId: agent.id,
      content: finalContent,
      metadata,
      createdAt: ctx.now(),
    });
    closeStep(ctx, step);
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
    if (managed && effectiveReceipt?.isVerificationTurn)
      repairReview(ctx, rawChannel, taskMessages, agentMessage, effectiveCwd);
    if (managed && effectiveReceipt)
      completeLocalReview(ctx, rawChannel, taskMessages, effectiveReceipt);

    if (
      !directReadOnly &&
      !input.req.isVerificationTurn &&
      effectiveReceipt?.reviewState !== 'exempt' &&
      (managed || (input.req.verifyReviewerAgent && input.req.verifyReviewerAgent.id !== agent.id))
    ) {
      const chosen = input.req.verifyReviewerAgent;
      const freshReviewer = managed
        ? reviewCandidates(
            group,
            ctx.rosterAgentsRepo.list(),
            ctx.doctorSnapshot?.() ?? null,
            ctx.getRateLimitedRoleIds?.(),
          ).find((a) => a.id !== agent.id)
        : chosen
          ? ctx.rosterAgentsRepo.findById(chosen.id)
          : null;
      if (
        freshReviewer?.enabled &&
        (managed ||
          (freshReviewer.adapterId === chosen?.adapterId && freshReviewer.model === chosen.model))
      ) {
        const review = independentReview(
          rawChannel,
          freshReviewer,
          agentMessage,
          input.req.message,
          taskMessages,
          managed,
        );
        ctx.safePublish({
          event_type: 'routing.decided',
          workspace_id: rawChannel.workspaceId,
          channel_id: rawChannel.id,
          payload: {
            workspaceId: rawChannel.workspaceId,
            channelId: rawChannel.id,
            messageId: createdMessageId,
            receipt: review.routingReceipt,
          },
        });
        input.state.pendingDirectTurns.unshift(review);
      }
    }
  }

  if (!isFreshCleanSession) {
    const nextCliSessionId =
      parseSafeNativeSessionId(completion.nativeSessionId) ??
      (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

    const concurrentUnseen = loadMessagesAfter(
      ctx.messagesRepo,
      rawChannel.id,
      maxInputMsgId,
    ).filter(
      (m) => createdMessageId === null || (m.id !== createdMessageId && m.id < createdMessageId),
    );
    const nextLastSeenMsgId =
      concurrentUnseen.length === 0
        ? (createdMessageId ?? maxInputMsgId)
        : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

    ctx.roomAgentSessionsRepo.upsert({
      channelId: rawChannel.id,
      rosterAgentId: agent.id,
      cliSessionId: nextCliSessionId,
      sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
      lastSeenMsgId: nextLastSeenMsgId,
      updatedAt: ctx.now(),
    });
  }
}
