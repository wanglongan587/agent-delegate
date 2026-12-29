import {
  CanonicalAgentEventSchema,
  DEFAULT_TRUST_MODE,
  type ExecutionPlan,
  type IsolationMode,
  isTerminalDriverRunStatus,
  parseSafeNativeSessionId,
  type RequirementCard,
  type Subtask,
  type SubtaskRun,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import type { DriverRunCompletion } from '../runs/index.js';
import { resolveSessionOverlayDir } from '../../config/index.js';
import {
  countConsecutiveVerifyFailures,
  MAX_AUTO_VERIFY_FAILURES,
  reduceSubtaskLifecycleOutcome,
} from '../../domain/plan/dag-reducer.js';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../ports/session-overlay.js';
import type { ActiveSubtaskExecution, DagOrchestratorContext } from './dag-orchestrator-types.js';
import { emitHighRiskFuseInterrupt } from './high-risk-fuse-interrupt.js';
import { summarizeCompletionText } from '../../ports/worktree.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

function buildSubtaskExecutorPrompt(
  subtask: Subtask,
  requirementCard: RequirementCard | null = null,
): string {
  const sections: string[] = [
    `Subtask ID: ${subtask.id}`,
    `Title: ${subtask.title}`,
    '',
    '### Task Instructions',
    subtask.prompt,
    '',
    '### Scope & Verification Constraints',
    subtask.allowPaths.length > 0
      ? `- You MUST only create, modify, or delete files within allowPaths: ${subtask.allowPaths.join(', ')}. Any edit outside these paths will fail verification.`
      : subtask.subtaskWorktreePath !== null
        ? '- No allowPaths restriction is set; keep all edits confined to this subtask worktree.'
        : '- No allowPaths restriction is set; keep all edits confined to the workspace directory.',
  ];

  if (subtask.verifyCommand !== null) {
    sections.push(
      `- Verification command that will run on completion: \`${subtask.verifyCommand}\``,
    );
  }
  if (
    requirementCard !== null &&
    (requirementCard.agreedDecisions.length > 0 || requirementCard.excludedScope.length > 0)
  ) {
    sections.push('', `### Linked Requirement Card Constraints (${requirementCard.title})`);
    if (requirementCard.agreedDecisions.length > 0) {
      sections.push('Agreed decisions (must preserve):');
      for (const decision of requirementCard.agreedDecisions) {
        sections.push(`- ${decision}`);
      }
    }
    if (requirementCard.excludedScope.length > 0) {
      sections.push('Excluded scope (do NOT implement or expand into):');
      for (const item of requirementCard.excludedScope) {
        sections.push(`- ${item}`);
      }
    }
  }
  if (subtask.latestReviewFeedback !== null && subtask.latestReviewFeedback.trim().length > 0) {
    sections.push('', '### Reviewer Feedback to Address', subtask.latestReviewFeedback.trim());
  }
  return sections.join('\n');
}

function finalizeSubtaskFailureImpl(
  ctx: DagOrchestratorContext,
  input: {
    readonly plan: ExecutionPlan;
    readonly subtask: Subtask;
    readonly subtaskRun: SubtaskRun;
    readonly exec: ActiveSubtaskExecution;
    readonly subtaskStatus: SubtaskStatus;
    readonly runStatus: SubtaskRun['status'];
    readonly failureReason: SubtaskRun['failureReason'];
    readonly errorMessage: string | null;
    readonly cliSessionId: string | null;
    readonly sandboxPath?: string | null;
    readonly processRunId: string | null;
    readonly outOfScopePaths: string[];
    readonly verifyExitCode: number | null;
    readonly verifyOutputTail: string | null;
    readonly summary: string | null;
    readonly suppressWakeup?: boolean;
  },
): void {
  if (ctx.isDisposed() || !ctx.isStoreOpen()) {
    return;
  }
  const finishedAt = ctx.now();
  const updatedRun =
    ctx.subtaskRunsRepo.update(input.subtaskRun.id, {
      processRunId: input.processRunId,
      cliSessionId: input.cliSessionId,
      status: input.runStatus,
      summary: input.summary,
      verifyExitCode: input.verifyExitCode,
      verifyOutputTail: input.verifyOutputTail,
      outOfScopePaths: input.outOfScopePaths,
      failureReason: input.failureReason,
      errorMessage: input.errorMessage,
      finishedAt,
    }) ?? input.subtaskRun;

  const latestSubtask = ctx.subtasksRepo.findById(input.subtask.id) ?? input.subtask;
  const prevStatus = latestSubtask.status;
  const updatedSubtask =
    ctx.subtasksRepo.update(input.subtask.id, {
      status: input.subtaskStatus,
      cliSessionId: input.cliSessionId,
      ...(input.sandboxPath !== undefined ? { sandboxPath: input.sandboxPath } : {}),
      ...(input.summary !== null ? { latestSummary: input.summary } : {}),
      updatedAt: finishedAt,
    }) ?? latestSubtask;

  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: input.plan.workspaceId,
    channel_id: input.plan.plannerChannelId,
    payload: {
      planId: input.plan.id,
      subtask: updatedSubtask,
      previousStatus: prevStatus,
    },
  });
  ctx.safePublish({
    event_type: 'subtask_run.finished',
    workspace_id: input.plan.workspaceId,
    channel_id: input.plan.plannerChannelId,
    payload: {
      planId: input.plan.id,
      subtaskId: updatedSubtask.id,
      run: updatedRun,
    },
  });

  if (!input.suppressWakeup) {
    ctx.enqueueWakeup({
      plannerChannelId: input.plan.plannerChannelId,
      planId: input.plan.id,
      subtaskId: updatedSubtask.id,
      trigger: 'merge_conflict_or_error',
      note: `Subtask "${updatedSubtask.title}" ended with status "${updatedSubtask.status}"${input.errorMessage ? `: ${input.errorMessage}` : '.'}`,
    });
  }
}

export async function runSubtaskLifecycleImpl(
  ctx: DagOrchestratorContext,
  plan: ExecutionPlan,
  subtask: Subtask,
  subtaskRun: SubtaskRun,
  exec: ActiveSubtaskExecution,
  model: string | undefined,
  workspaceRepoPath: string,
  roleCode: string | null = null,
  worktreeSnapshotId: string | null = null,
): Promise<void> {
  const plannerChannel = ctx.channelsRepo.findById(plan.plannerChannelId);
  const isSubtaskWorktreeMode =
    subtask.subtaskWorktreePath !== null &&
    subtask.baseCommit !== null &&
    plan.integrationWorktreePath !== null;
  const isChannelWorktreeMode =
    !isSubtaskWorktreeMode &&
    plan.integrationWorktreePath === null &&
    plannerChannel?.type === 'planner' &&
    plannerChannel.isolationMode === 'worktree';

  let effectiveCwd = isSubtaskWorktreeMode ? subtask.subtaskWorktreePath! : workspaceRepoPath;
  let effectiveIsolationMode: IsolationMode = isSubtaskWorktreeMode ? 'worktree' : 'local';
  let effectiveWorktreePath: string | null = isSubtaskWorktreeMode
    ? subtask.subtaskWorktreePath
    : null;
  let effectiveWorktreeSnapshotId: string | null = worktreeSnapshotId;

  if (isChannelWorktreeMode && plannerChannel !== null) {
    const workspace = ctx.workspacesRepo.findById(plan.workspaceId);
    if (workspace !== null && workspace.kind === 'git' && workspace.repoPath !== null) {
      try {
        const wt = await ctx.worktreeManager.ensureDirectChannelWorktree({
          workspaceId: workspace.id,
          workspace,
          channelId: plannerChannel.id,
          worktreeInclude: workspace.worktreeInclude,
        });
        effectiveCwd = wt.worktreePath;
        effectiveIsolationMode = 'worktree';
        effectiveWorktreePath = wt.worktreePath;
        if (ctx.worktreeSnapshotService !== undefined) {
          const snap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
            workspaceId: workspace.id,
            channelId: plannerChannel.id,
            worktreePath: wt.worktreePath,
            baseCommit: wt.baseCommit,
            headCommit: wt.baseCommit,
            branchName: `refs/delegate/channels/${plannerChannel.id}`,
            state: 'active',
          });
          effectiveWorktreeSnapshotId = snap.id;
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
        finalizeSubtaskFailureImpl(ctx, {
          plan,
          subtask,
          subtaskRun,
          exec,
          subtaskStatus: 'failed',
          runStatus: 'failed',
          failureReason: 'error',
          errorMessage: `Failed to prepare direct channel worktree: ${msg}`,
          cliSessionId: subtask.cliSessionId,
          processRunId: null,
          outOfScopePaths: [],
          verifyExitCode: null,
          verifyOutputTail: null,
          summary: null,
        });
        return;
      }
    }
  }

  const baseCommit = subtask.baseCommit;
  const requirementCard =
    plan.requirementCardId !== null
      ? (ctx.requirementCardsRepo?.findById(plan.requirementCardId) ?? null)
      : null;
  const prompt = buildSubtaskExecutorPrompt(subtask, requirementCard);
  const isEphemeral = subtask.ephemeralSpec !== null;

  let localBaseline: WorkspaceBaseline | null = null;
  if (!isSubtaskWorktreeMode && subtask.allowPaths.length > 0) {
    try {
      localBaseline = await ctx.mounter.captureWorkspaceBaseline(effectiveCwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finalizeSubtaskFailureImpl(ctx, {
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: 'failed',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: `Failed to capture workspace baseline: ${msg}`,
        cliSessionId: subtask.cliSessionId,
        processRunId: null,
        outOfScopePaths: [],
        verifyExitCode: null,
        verifyOutputTail: null,
        summary: null,
      });
      return;
    }
  }

  const assigneeAgent =
    subtask.assigneeRosterId !== null
      ? ctx.rosterAgentsRepo.findById(subtask.assigneeRosterId)
      : null;
  const subtaskReadOnly =
    (assigneeAgent?.permissionMode ?? 'workspace_write') === 'readonly_review';

  let createdRunId: string;
  try {
    const created = await ctx.driverRunService.create(
      {
        workspaceId: plan.workspaceId,
        channelId: plan.plannerChannelId,
        ...(subtask.assigneeRosterId !== null ? { rosterAgentId: subtask.assigneeRosterId } : {}),
        adapterId: exec.adapterId,
        ...(model !== undefined ? { model } : {}),
        ...(isEphemeral && subtask.ephemeralSpec!.skillIds.length > 0
          ? { skillIds: subtask.ephemeralSpec!.skillIds }
          : {}),
        sessionId: exec.sessionId,
        prompt,
        cwd: effectiveCwd,
        workspaceBound: true,
        readOnly: subtaskReadOnly,
        allowPaths: subtask.allowPaths,
        trustMode: isEphemeral
          ? (ctx.workspacesRepo.findById(plan.workspaceId)?.defaultTrustMode ?? DEFAULT_TRUST_MODE)
          : undefined,
        ...(subtask.cliSessionId !== null ? { resumeNativeSessionId: subtask.cliSessionId } : {}),
      },
      {
        mcpSessionRole: 'executor',
        subtaskId: subtask.id,
        planId: plan.id,
        roleCode,
        worktreeSnapshotId: effectiveWorktreeSnapshotId,
        ...(effectiveWorktreeSnapshotId !== null
          ? { snapshotId: effectiveWorktreeSnapshotId }
          : {}),
        allowWholeWorkspace: subtask.allowPaths.length === 0,
        isolationMode: effectiveIsolationMode,
        worktreePath: effectiveWorktreePath,
        ...(isEphemeral ? { personaPromptOverride: subtask.ephemeralSpec!.personaPrompt } : {}),
        onProcessSpawned: (info) => {
          if (!ctx.isStoreOpen()) {
            return;
          }
          try {
            ctx.subtaskRunsRepo.update(subtaskRun.id, { processRunId: info.processRunId });
          } catch {
            // Best-effort live persistence; terminal finalization also records processRunId.
          }
        },
      },
    );
    createdRunId = created.runId;
    exec.runId = createdRunId;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    finalizeSubtaskFailureImpl(ctx, {
      plan,
      subtask,
      subtaskRun,
      exec,
      subtaskStatus:
        exec.controlAction === 'cancel'
          ? 'cancelled'
          : exec.controlAction === 'pause'
            ? 'paused'
            : 'failed',
      runStatus: exec.controlAction !== null ? 'aborted' : 'failed',
      failureReason: exec.controlAction !== null ? 'aborted' : 'error',
      errorMessage: msg,
      cliSessionId: subtask.cliSessionId,
      processRunId: null,
      outOfScopePaths: [],
      verifyExitCode: null,
      verifyOutputTail: null,
      summary: null,
    });
    return;
  }

  if (exec.abortController.signal.aborted) {
    void ctx.driverRunService.abort(createdRunId).catch(() => {
      // Ignore abort errors when run already settled.
    });
  }

  const unsubscribe = ctx.eventBus.addListener((envelope) => {
    if (envelope.run_id !== createdRunId) {
      return;
    }
    if (envelope.event_type === 'run.awaiting_permission') {
      exec.awaitingPermission = true;
      return;
    }
    if (
      envelope.event_type === 'run.running' ||
      isTerminalDriverRunStatus(envelope.event_type.replace(/^run\./, '') as 'completed')
    ) {
      exec.awaitingPermission = false;
    }
    if (envelope.event_type.startsWith('agent.')) {
      const parsedEv = CanonicalAgentEventSchema.safeParse(envelope.payload);
      if (parsedEv.success) {
        ctx.safePublish({
          event_type: 'subtask_run.output',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          run_id: createdRunId,
          payload: {
            planId: plan.id,
            subtaskId: subtask.id,
            runId: subtaskRun.id,
            event: parsedEv.data,
          },
        });
      }
    }
  });

  let completion: DriverRunCompletion;
  try {
    completion = await ctx.driverRunService.waitForRun(createdRunId);
  } finally {
    exec.awaitingPermission = false;
    unsubscribe();
  }

  if (ctx.isDisposed() || !ctx.isStoreOpen()) {
    return;
  }

  const validProcessRunId =
    completion.processRunId !== null &&
    ctx.processRunsRepo !== undefined &&
    ctx.processRunsRepo.findById(completion.processRunId) !== null
      ? completion.processRunId
      : null;
  const nextCliSessionId =
    parseSafeNativeSessionId(completion.nativeSessionId) ?? subtask.cliSessionId;
  const sandboxDir = resolveSessionOverlayDir(ctx.statePaths, exec.sessionId);
  const nextSandboxPath = ctx.localFs.exists(sandboxDir) ? sandboxDir : subtask.sandboxPath;

  if (completion.status !== 'completed') {
    if (
      completion.status === 'failed' &&
      completion.failureReason === 'rate_limited' &&
      exec.adapterId === 'codex'
    ) {
      ctx.invalidateCodexQuotaCache();
    }

    let outOfScopePaths: string[] = [];
    if (
      !(completion.status === 'failed' && completion.failureReason === 'rate_limited') &&
      completion.policyFailureKind === 'allow_paths_violation'
    ) {
      try {
        if (isSubtaskWorktreeMode && baseCommit !== null) {
          const check = await ctx.worktreeManager.verifySubtaskAllowPaths({
            subtaskWorktreePath: effectiveCwd,
            baseCommit,
            allowPaths: subtask.allowPaths,
            ...(plan.integrationBranch !== null
              ? { integrationBranch: plan.integrationBranch }
              : {}),
            planId: plan.id,
            subtaskId: subtask.id,
          });
          outOfScopePaths = [...check.outOfScopePaths];
        } else if (localBaseline !== null && subtask.allowPaths.length > 0) {
          const check = await ctx.mounter.verifyAllowPaths(
            effectiveCwd,
            localBaseline,
            subtask.allowPaths,
            { readOnly: false, allowWholeWorkspace: false },
          );
          outOfScopePaths = [...check.outOfScopePaths];
        }
      } catch {
        // Best-effort collection of outOfScopePaths.
      }
    }

    const nonSuccessReduction = reduceSubtaskLifecycleOutcome({
      kind: 'completion_non_success',
      completionStatus: completion.status,
      failureReason: completion.failureReason,
      errorMessage: completion.error,
      controlAction: exec.controlAction,
    });
    if (nonSuccessReduction.outcome === 'finalize_failure') {
      finalizeSubtaskFailureImpl(ctx, {
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: nonSuccessReduction.subtaskStatus,
        runStatus: nonSuccessReduction.runStatus,
        failureReason: nonSuccessReduction.failureReason,
        errorMessage: nonSuccessReduction.errorMessage,
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        processRunId: validProcessRunId,
        outOfScopePaths,
        verifyExitCode: null,
        verifyOutputTail: null,
        summary:
          completion.text.trim().length > 0 ? summarizeCompletionText(completion.text) : null,
        suppressWakeup: nonSuccessReduction.suppressWakeup,
      });
    }
    return;
  }

  let verifyExitCode: number | null = null;
  let verifyOutputTail: string | null = null;

  if (subtask.verifyCommand !== null && subtask.verifyCommand.trim().length > 0) {
    const verifyAbort = new AbortController();
    exec.verifyAbortController = verifyAbort;
    const combinedVerifySignal = AbortSignal.any([exec.abortController.signal, verifyAbort.signal]);
    const verifyResult = await ctx.runVerifyCommand(
      subtask.verifyCommand,
      effectiveCwd,
      combinedVerifySignal,
      {
        baseCommit: baseCommit ?? 'HEAD',
        planId: plan.id,
        subtaskId: subtask.id,
      },
    );
    exec.verifyAbortController = null;

    if (ctx.isDisposed() || !ctx.isStoreOpen()) {
      return;
    }
    if (verifyResult.fuseReport?.triggered === true) {
      const fuseReport = verifyResult.fuseReport;
      const desc = `[${fuseReport.fingerprint}] High-risk diff fuse blocked verifyCommand (${fuseReport.hits.map((h) => `${h.category}:${h.filePath}`).join(', ')}).`;
      const permRepo =
        ctx.permissionRequestsRepo ??
        (
          ctx.store as {
            repos?: { permissionRequests?: DagOrchestratorContext['permissionRequestsRepo'] };
          }
        )?.repos?.permissionRequests;
      emitHighRiskFuseInterrupt({
        report: fuseReport,
        stage: 'pre_verify',
        planId: plan.id,
        workspaceId: plan.workspaceId,
        channelId: plan.plannerChannelId,
        subtaskId: subtask.id,
        runId: createdRunId,
        sessionId: exec.sessionId,
        processRunId: validProcessRunId,
        agentId: subtask.assigneeRosterId ?? plan.plannerAgentId ?? null,
        adapterId: exec.adapterId,
        command: subtask.verifyCommand,
        now: ctx.now(),
        ...(permRepo !== undefined ? { permissionRequestsRepo: permRepo } : {}),
        eventBus: ctx.eventBus,
      });
      finalizeSubtaskFailureImpl(ctx, {
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: 'paused',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: desc,
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        processRunId: validProcessRunId,
        outOfScopePaths: [],
        verifyExitCode: verifyResult.exitCode,
        verifyOutputTail: verifyResult.outputTail,
        summary: summarizeCompletionText(completion.text),
        suppressWakeup: false,
      });
      return;
    }
    if (exec.controlAction !== null || exec.abortController.signal.aborted) {
      const verifyAborted = reduceSubtaskLifecycleOutcome({
        kind: 'verify_aborted',
        controlAction: exec.controlAction,
      });
      if (verifyAborted.outcome === 'finalize_failure') {
        finalizeSubtaskFailureImpl(ctx, {
          plan,
          subtask,
          subtaskRun,
          exec,
          subtaskStatus: verifyAborted.subtaskStatus,
          runStatus: verifyAborted.runStatus,
          failureReason: verifyAborted.failureReason,
          errorMessage: verifyAborted.errorMessage,
          cliSessionId: nextCliSessionId,
          sandboxPath: nextSandboxPath,
          processRunId: validProcessRunId,
          outOfScopePaths: [],
          verifyExitCode: verifyResult.exitCode,
          verifyOutputTail: verifyResult.outputTail,
          summary: summarizeCompletionText(completion.text),
          suppressWakeup: verifyAborted.suppressWakeup,
        });
      }
      return;
    }
    verifyExitCode = verifyResult.exitCode;
    verifyOutputTail = verifyResult.outputTail;
  }

  let allowCheckOk = true;
  let outOfScopePaths: string[] = [];
  let allowErrorMessage: string | null = null;
  let effectiveBaseCommit = baseCommit;
  try {
    if (isSubtaskWorktreeMode && baseCommit !== null) {
      const allowResult = await ctx.worktreeManager.verifySubtaskAllowPaths({
        subtaskWorktreePath: effectiveCwd,
        baseCommit,
        allowPaths: subtask.allowPaths,
        ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
        planId: plan.id,
        subtaskId: subtask.id,
      });
      effectiveBaseCommit = allowResult.effectiveBaseCommit;
      allowCheckOk = allowResult.ok;
      outOfScopePaths = [...allowResult.outOfScopePaths];
      if (!allowCheckOk) {
        allowErrorMessage = `Out-of-scope edits detected: ${outOfScopePaths.join(', ')}`;
      }
    } else if (subtask.allowPaths.length > 0 && localBaseline !== null) {
      const allowResult = await ctx.mounter.verifyAllowPaths(
        effectiveCwd,
        localBaseline,
        subtask.allowPaths,
        { readOnly: false, allowWholeWorkspace: false },
      );
      allowCheckOk = allowResult.ok;
      outOfScopePaths = [...allowResult.outOfScopePaths];
      if (!allowCheckOk) {
        allowErrorMessage = `Out-of-scope edits detected: ${outOfScopePaths.join(', ')}`;
      }
    }
  } catch (err) {
    allowCheckOk = false;
    allowErrorMessage = err instanceof Error ? err.message : String(err);
  }

  if (ctx.isDisposed() || !ctx.isStoreOpen()) {
    return;
  }

  const summary = summarizeCompletionText(completion.text);
  const finishedAt = ctx.now();
  const consecutiveVerifyFailures =
    verifyExitCode !== null && verifyExitCode !== 0
      ? countConsecutiveVerifyFailures(ctx.subtaskRunsRepo.listBySubtask(subtask.id), subtaskRun.id)
      : 0;

  const postTurnOutcome = reduceSubtaskLifecycleOutcome({
    kind: 'post_turn_evaluated',
    allowCheckOk,
    allowErrorMessage,
    verifyExitCode,
    consecutiveVerifyFailures,
    maxAutoVerifyFailures: MAX_AUTO_VERIFY_FAILURES,
  });

  if (postTurnOutcome.outcome === 'finalize_failure') {
    finalizeSubtaskFailureImpl(ctx, {
      plan,
      subtask,
      subtaskRun,
      exec,
      subtaskStatus: postTurnOutcome.subtaskStatus,
      runStatus: postTurnOutcome.runStatus,
      failureReason: postTurnOutcome.failureReason,
      errorMessage: postTurnOutcome.errorMessage,
      cliSessionId: nextCliSessionId,
      sandboxPath: nextSandboxPath,
      processRunId: validProcessRunId,
      outOfScopePaths: allowCheckOk ? [] : outOfScopePaths,
      verifyExitCode,
      verifyOutputTail,
      summary,
      suppressWakeup: postTurnOutcome.suppressWakeup,
    });
    return;
  }

  const updatedRun =
    ctx.subtaskRunsRepo.update(subtaskRun.id, {
      processRunId: validProcessRunId,
      cliSessionId: nextCliSessionId,
      status: postTurnOutcome.runStatus,
      summary,
      verifyExitCode,
      verifyOutputTail,
      outOfScopePaths: [],
      failureReason: null,
      errorMessage: null,
      finishedAt,
    }) ?? subtaskRun;

  const latestSubtask = ctx.subtasksRepo.findById(subtask.id) ?? subtask;
  const prevStatus = latestSubtask.status;
  const updatedSubtask =
    ctx.subtasksRepo.update(subtask.id, {
      status: postTurnOutcome.subtaskStatus,
      cliSessionId: nextCliSessionId,
      sandboxPath: nextSandboxPath,
      ...(effectiveBaseCommit !== null && effectiveBaseCommit !== baseCommit
        ? { baseCommit: effectiveBaseCommit }
        : {}),
      latestSummary: summary,
      updatedAt: finishedAt,
    }) ?? latestSubtask;

  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtask: updatedSubtask,
      previousStatus: prevStatus,
    },
  });
  ctx.safePublish({
    event_type: 'subtask_run.finished',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtaskId: updatedSubtask.id,
      run: updatedRun,
    },
  });

  ctx.enqueueWakeup({
    plannerChannelId: plan.plannerChannelId,
    planId: plan.id,
    subtaskId: updatedSubtask.id,
    trigger: 'subtask_finished',
    note:
      postTurnOutcome.wakeupNoteKind === 'verify_failed_soft'
        ? `Subtask "${updatedSubtask.title}" completed with verifyExitCode=${verifyExitCode}.`
        : `Subtask "${updatedSubtask.title}" completed and awaits review.`,
  });
}
