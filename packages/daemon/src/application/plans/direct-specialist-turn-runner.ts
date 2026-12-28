import path from 'node:path';
import type { LocalFsPort } from '../../ports/local-fs.js';
import {
  type IsolationMode,
  type Message,
  type MessageChangedFileRef,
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
import { assertPathContained, resolveSessionOverlayDir } from '../../config/index.js';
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
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from './turn-timeline.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

function consumePendingForkMarker(
  sessionsDir: string,
  sandboxDir: string,
  localFs: LocalFsPort,
): { nativeSessionId?: string } | null {
  try {
    const resolvedRoot = localFs.realpath(path.resolve(sessionsDir));
    const resolvedSandbox = path.resolve(sandboxDir);
    const sbStat = localFs.lstat(resolvedSandbox);
    if (sbStat.isSymbolicLink || !sbStat.isDirectory) {
      return null;
    }
    const realSandbox = localFs.realpath(resolvedSandbox);
    assertPathContained(resolvedRoot, realSandbox);
    const markerPath = path.join(realSandbox, 'pending-fork.json');
    const markerStat = localFs.lstat(markerPath);
    if (markerStat.isSymbolicLink || !markerStat.isFile) {
      return null;
    }
    const raw = localFs.readFileUtf8(markerPath);
    localFs.unlink(markerPath);
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return typeof rec['nativeSessionId'] === 'string' && rec['nativeSessionId'].trim().length > 0
        ? { nativeSessionId: rec['nativeSessionId'].trim() }
        : {};
    }
    return {};
  } catch {
    return null;
  }
}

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
    const cleanDetail =
      detail.trim().length > 0 ? detail.trim() : 'Specialist run did not complete.';
    const metadata: MessageMetadata = {
      adapterId: agent.adapterId,
      ...(runId !== null ? { runId } : {}),
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(effectiveReceipt !== undefined ? { routingReceipt: effectiveReceipt } : {}),
    };
    const sysMessage = ctx.messagesRepo.create({
      channelId: rawChannel.id,
      senderType: 'system',
      senderAgentId: null,
      content: `[system] ${agent.displayName} (${agent.adapterId}) failed: ${cleanDetail}`,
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

  const isFreshCleanSession = input.req.freshCleanSession === true;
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
  const promptMessages = hadPriorSession
    ? unseenMessages.filter((m) => !(m.senderType === 'agent' && m.senderAgentId === agent.id))
    : unseenMessages;

  const agentNamesById = new Map(ctx.rosterAgentsRepo.list().map((a) => [a.id, a.displayName]));
  const buildDirectPrompt = (messages: readonly Message[]): string => {
    if (input.req.overridePrompt !== undefined && input.req.overridePrompt.trim().length > 0) {
      return input.req.overridePrompt;
    }
    if (messages.length === 1 && messages[0]!.senderType === 'user') {
      return messages[0]!.content;
    }
    if (messages.length > 0) {
      return buildDeltaTranscript(messages, agentNamesById);
    }
    return input.req.message?.content ?? 'Continue.';
  };

  const skillIds = input.req.skillIds ?? input.req.message?.metadata.mentionedSkillIds ?? [];
  const workspaceBound = effectiveCwd !== undefined;

  const runDirectAttempt = async (
    prompt: string,
    resumeNativeSessionId: string | undefined,
    forkSession?: boolean,
    images?: readonly DriverImageAttachment[],
  ): Promise<{
    completion: DriverRunCompletion | null;
    runId: string | null;
    error: string | null;
  }> => {
    let runId: string;
    try {
      const created = await ctx.driverRunService.create(
        {
          workspaceId: rawChannel.workspaceId,
          channelId: rawChannel.id,
          rosterAgentId: agent.id,
          adapterId: agent.adapterId,
          sessionId,
          prompt,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(skillIds.length > 0 ? { skillIds } : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          ...(forkSession === true ? { forkSession: true } : {}),
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          readOnly: directReadOnly,
          workspaceBound,
        },
        {
          mcpSessionRole: 'executor',
          allowWholeWorkspace: !directReadOnly,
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
      input.state.activeRunId = runId;
    } catch (err) {
      return {
        completion: null,
        runId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let onAbort: (() => void) | undefined;
    if (input.controller.signal.aborted) {
      void ctx.driverRunService.abort(runId).catch(() => {});
    } else {
      onAbort = () => {
        void ctx.driverRunService.abort(runId).catch(() => {});
      };
      input.controller.signal.addEventListener('abort', onAbort, { once: true });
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
        input.controller.signal.removeEventListener('abort', onAbort);
      }
    }
  };

  let recoveredFromStaleSession = false;
  const directTurnImages = resolveTurnImagesFromAttachments(
    ctx.channelAttachments,
    rawChannel.id,
    promptMessages,
  );
  let attempt = await runDirectAttempt(
    buildDirectPrompt(promptMessages),
    effectiveInitialResumeId,
    pendingFork,
    directTurnImages,
  );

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
    persistAbortedNativeSession(attempt.completion);
    return;
  }
  if (attempt.completion === null) {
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
    const fullMessages = loadMessagesAfter(ctx.messagesRepo, rawChannel.id, 0);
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
  const traceRepoPath = effectiveCwd ?? workspace.repoPath ?? null;
  const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
  const { timeline, durationMs } = extractTurnTimeline(completion.events, {
    repoPath: traceRepoPath,
  });
  let createdMessageId: number | null = null;
  if (trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0) {
    const thinking = extractThinkingText(completion.events);
    const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
    const roleCode = agent.monogram?.trim() ? agent.monogram.trim() : null;
    const lastTurnChangedFilesGetter = ctx.getLastTurnChangedFiles();
    let changedFiles: readonly MessageChangedFileRef[] = [];
    if (
      !directReadOnly &&
      lastTurnChangedFilesGetter !== undefined &&
      workspace.kind !== 'virtual'
    ) {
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
    } else if (!directReadOnly && workspace.kind !== 'virtual') {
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
    const resolvedModelMeta = effectiveModel ?? agent.model ?? undefined;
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

    if (
      !directReadOnly &&
      !input.req.isVerificationTurn &&
      input.req.verifyReviewerAgent !== undefined &&
      input.req.verifyReviewerAgent !== null &&
      input.req.verifyReviewerAgent.id !== agent.id
    ) {
      const freshReviewer = ctx.rosterAgentsRepo.findById(input.req.verifyReviewerAgent.id);
      if (freshReviewer !== null && freshReviewer.enabled) {
        const changedListText =
          changedFiles.length > 0
            ? changedFiles
                .map((f) => `- [${f.status}] ${f.path} (+${f.added}/-${f.removed})`)
                .join('\n')
            : '- （本轮未检测到工作区 Git Diff 变更，请结合执行摘要审阅）';
        const verifyPrompt = [
          '[Maker-Checker 独立只读代码审核]',
          `请以严格只读视角，独立复核「${agent.displayName}（${agent.adapterId}${resolvedModelMeta ? ` · ${resolvedModelMeta}` : ''}）」刚完成的执行结果。`,
          '',
          '### 原始需求',
          (input.req.message?.content ?? '（见最新变更）').slice(0, 2000),
          '',
          '### 变更文件清单',
          changedListText,
          '',
          '### 执行角色产出摘要',
          finalContent.slice(0, 3000),
          '',
          '### 审核要求',
          '你处于强制只读模式（严禁修改文件）。请检查需求符合度、边界条件、安全隐患、并发竞态与测试覆盖，按 Blocker / Major / Minor 列出具体问题与文件路径行号；若无阻塞缺陷请明确给出「审核通过」。',
        ].join('\n');

        const verifyReceipt = TaskRoutingReceiptSchema.parse({
          routingGroupId: effectiveReceipt?.routingGroupId ?? null,
          tier: effectiveReceipt?.tier ?? 'L1',
          matchedRuleId: effectiveReceipt?.matchedRuleId ?? null,
          matchedRuleIndex: effectiveReceipt?.matchedRuleIndex ?? null,
          matchedRuleName: effectiveReceipt?.matchedRuleName ?? null,
          executionMode: 'direct_specialist',
          selectedRoleId: freshReviewer.id,
          selectedRoleName: freshReviewer.displayName,
          selectedRoleMonogram: freshReviewer.monogram ?? null,
          selectedAdapterId: freshReviewer.adapterId,
          selectedModel: freshReviewer.model ?? null,
          selectedEffort: freshReviewer.reasoningEffort ?? null,
          readOnly: true,
          usedFallbackFromRoleId: null,
          usedFallbackReason: null,
          verifyReviewerRoleId: null,
          verifyReviewerRoleName: null,
          isVerificationTurn: true,
          difficulty: effectiveReceipt?.difficulty ?? null,
          category: 'code_review',
          isCrossDomainMultiStep: false,
          reason: `独立只读代码审核（复核「${agent.displayName}」的改动）`,
          latencyMs: 0,
        });
        ctx.safePublish({
          event_type: 'routing.decided',
          workspace_id: rawChannel.workspaceId,
          channel_id: rawChannel.id,
          payload: {
            workspaceId: rawChannel.workspaceId,
            channelId: rawChannel.id,
            messageId: createdMessageId,
            receipt: verifyReceipt,
          },
        });
        input.state.pendingDirectTurns.unshift({
          channel: rawChannel,
          agent: freshReviewer,
          readOnlyOverride: true,
          isVerificationTurn: true,
          freshCleanSession: true,
          overridePrompt: verifyPrompt,
          routingReceipt: verifyReceipt,
          verifyReviewerAgent: null,
        });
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
