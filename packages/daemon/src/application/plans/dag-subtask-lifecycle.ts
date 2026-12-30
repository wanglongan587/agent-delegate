import {
  beginWorker,
  beforeVerify,
  closeStep,
  retainCurrentStep,
} from './delegation-checkpoint.js';
import type { DelegationStep } from '../../ports/delegation.js';
import { scheduleLocalReview } from './local-delegation-review.js';
import { finalizeSubtaskFailureImpl } from './subtask-failure.js';
import { isExecutionSource } from '../routing/delegation-policy.js';
import { materials, taskBrief } from './task-context.js';
import { resolveTurnImagesFromAttachments } from './planner-wakeup-prompt.js';
import { planReferences } from './executor-record.js';
import {
  CanonicalAgentEventSchema,
  DEFAULT_TRUST_MODE,
  type ExecutionPlan,
  type IsolationMode,
  isTerminalDriverRunStatus,
  parseSafeNativeSessionId,
  type Subtask,
  type SubtaskRun,
} from '@agent-delegate/contracts';
import type { DriverRunCompletion } from '../runs/index.js';
import { resolveSessionOverlayDir } from '../../config/index.js';
import {
  countConsecutiveVerifyFailures,
  MAX_AUTO_VERIFY_FAILURES,
  reduceSubtaskLifecycleOutcome,
} from '../../domain/plan/dag-reducer.js';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../ports/session-overlay.js';
import {
  type ActiveSubtaskExecution,
  type DagOrchestratorContext,
  DEFAULT_SUBTASK_RUN_TIMEOUT_MS,
} from './dag-orchestrator-types.js';
import { emitHighRiskFuseInterrupt } from './high-risk-fuse-interrupt.js';
import { buildSubtaskExecutorPrompt } from './planner-wakeup-prompt.js';
import { DEFAULT_WORKTREE_MAX_SLOTS, summarizeCompletionText } from '../../ports/worktree.js';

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
        });
        return;
      }
    }
  }

  const baseCommit = subtask.baseCommit;
  const priorRuns = ctx.subtaskRunsRepo
    .listBySubtask(subtask.id)
    .filter((r) => r.id !== subtaskRun.id);
  const latestPriorRun = priorRuns.at(-1) ?? null;
  const hasPriorFailure = Boolean(
    latestPriorRun &&
    (latestPriorRun.status === 'failed' ||
      latestPriorRun.status === 'timed_out' ||
      (latestPriorRun.verifyExitCode !== null && latestPriorRun.verifyExitCode !== 0)),
  );
  const isFreshContextReset =
    priorRuns.length > 0 && (Boolean(subtask.latestReviewFeedback?.trim()) || hasPriorFailure);
  let effectiveCliSessionId = subtask.cliSessionId;
  let diffStatLines: string[] = [];
  if (isFreshContextReset) {
    effectiveCliSessionId = null;
    ctx.subtasksRepo.update(subtask.id, { cliSessionId: null, updatedAt: ctx.now() });
    ctx.subtaskRunsRepo.update(subtaskRun.id, { cliSessionId: null });
    await ctx.driverRunService.disposeSession(exec.sessionId).catch(() => {});
    if (
      isSubtaskWorktreeMode &&
      subtask.subtaskBranch &&
      subtask.subtaskWorktreePath &&
      baseCommit
    ) {
      try {
        const diffStat = await ctx.worktreeManager.getSubtaskDiff({
          repoPath: workspaceRepoPath,
          subtaskId: subtask.id,
          integrationWorktreePath: plan.integrationWorktreePath,
          subtaskWorktreePath: subtask.subtaskWorktreePath,
          subtaskBranch: subtask.subtaskBranch,
          baseCommit,
          mergedCommit: subtask.mergedCommit,
          ...(plan.integrationBranch ? { integrationBranch: plan.integrationBranch } : {}),
          statOnly: true,
        });
        diffStatLines = diffStat.files.map(
          (f) => `- ${f.path} (${f.status}, +${f.additions} -${f.deletions})`,
        );
      } catch {
        diffStatLines = [];
      }
    }
  }

  const requirementCard =
    plan.requirementCardId !== null
      ? (ctx.requirementCardsRepo?.findById(plan.requirementCardId) ?? null)
      : null;
  const references = ctx.currentGroup?.(plan.workspaceId)?.classifierConfig.sources
    ? planReferences(ctx.messagesRepo, plan)
    : [];
  const images = resolveTurnImagesFromAttachments(
    ctx.channelAttachments,
    plan.plannerChannelId,
    references,
  );
  const prompt =
    buildSubtaskExecutorPrompt({
      subtask,
      requirementCard,
      isFreshContextReset,
      diffStatLines,
      latestPriorRun,
    }) +
    (references.length ? '\n' + taskBrief(references, true) + materials(references, images) : '');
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
        cliSessionId: effectiveCliSessionId,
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

  let step: DelegationStep | undefined;
  let createdRunId: string;
  try {
    const current = ctx.currentGroup?.(plan.workspaceId);
    if (
      current?.classifierConfig.sources &&
      (isEphemeral ||
        !assigneeAgent ||
        !isExecutionSource(current, assigneeAgent) ||
        assigneeAgent.adapterId !== exec.adapterId ||
        (assigneeAgent.model ?? null) !== (model ?? null) ||
        ctx.getRateLimitedRoleIds?.().has(assigneeAgent.id) ||
        ctx.subtasksRepo.findById(subtask.id)?.assigneeRosterId !== assigneeAgent.id)
    )
      throw new Error('执行前分工或模型已变化，请检查授权名单。');
    if (!subtaskReadOnly)
      step = beginWorker(ctx, plan, subtask, subtaskRun.id, assigneeAgent, effectiveCwd);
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
        ...(effectiveCliSessionId !== null ? { resumeNativeSessionId: effectiveCliSessionId } : {}),
      },
      {
        mcpSessionRole: 'executor',
        ...(images.length ? { images } : {}),
        allowedMcpTools: ['report_subtask_impediment', 'read_task_record'],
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
            if (step) ctx.ledger?.advance(step, { processId: info.processRunId });
            ctx.subtaskRunsRepo.update(subtaskRun.id, { processRunId: info.processRunId });
          } catch {
            // Best-effort live persistence; terminal finalization also records processRunId.
          }
        },
      },
    );
    createdRunId = created.runId;
    exec.runId = createdRunId;
    if (step) ctx.ledger?.advance(step, { driverRunId: createdRunId });
  } catch (err) {
    closeStep(ctx, step);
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
      cliSessionId: effectiveCliSessionId,
    });
    return;
  }

  if (exec.abortController.signal.aborted) {
    void ctx.driverRunService.abort(createdRunId).catch(() => {
      // Ignore abort errors when run already settled.
    });
  }

  const budgetMs = ctx.runTimeoutMs ?? DEFAULT_SUBTASK_RUN_TIMEOUT_MS;
  let remMs = budgetMs;
  let startedAtMs: number | null = null;
  let runTimer: NodeJS.Timeout | null = null;
  let settled = false;
  const canTick = () =>
    !settled &&
    !exec.awaitingPermission &&
    !exec.escalatedImpediment &&
    exec.controlAction === null;
  const pauseOrClearRunTimer = (): void => {
    if (runTimer !== null) {
      clearTimeout(runTimer);
      runTimer = null;
    }
    if (startedAtMs !== null) {
      remMs = Math.max(0, remMs - (Date.now() - startedAtMs));
      startedAtMs = null;
    }
  };
  const onRunTimeout = (): void => {
    if (!canTick()) return;
    settled = true;
    pauseOrClearRunTimer();
    exec.timedOut = true;
    void ctx.driverRunService.abort(createdRunId).catch(() => {});
  };
  const armRunTimer = (): void => {
    if (!canTick()) return;
    pauseOrClearRunTimer();
    if (remMs <= 0) return onRunTimeout();
    startedAtMs = Date.now();
    runTimer = setTimeout(onRunTimeout, remMs);
    runTimer.unref?.();
  };
  const onExecAbort = () => {
    settled = true;
    pauseOrClearRunTimer();
  };
  exec.abortController.signal.addEventListener('abort', onExecAbort, { once: true });
  armRunTimer();

  const unsubscribe = ctx.eventBus.addListener((envelope) => {
    if (envelope.run_id !== createdRunId) return;
    if (envelope.event_type === 'run.awaiting_permission') {
      exec.awaitingPermission = true;
      pauseOrClearRunTimer();
      return;
    }
    if (envelope.event_type === 'run.running') {
      exec.awaitingPermission = false;
      armRunTimer();
    } else if (
      isTerminalDriverRunStatus(envelope.event_type.replace(/^run\./, '') as 'completed')
    ) {
      exec.awaitingPermission = false;
      settled = true;
      pauseOrClearRunTimer();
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
    settled = true;
    pauseOrClearRunTimer();
    exec.abortController.signal.removeEventListener('abort', onExecAbort);
    exec.awaitingPermission = false;
    unsubscribe();
  }

  if (ctx.isDisposed() || !ctx.isStoreOpen()) {
    return;
  }

  if (step && !retainCurrentStep(ctx, step)) return;
  if (
    completion.status !== 'completed' ||
    exec.controlAction ||
    exec.timedOut ||
    exec.escalatedImpediment
  )
    closeStep(ctx, step, exec.controlAction === 'pause');
  const validProcessRunId =
    completion.processRunId !== null &&
    ctx.processRunsRepo !== undefined &&
    ctx.processRunsRepo.findById(completion.processRunId) !== null
      ? completion.processRunId
      : null;
  const nextCliSessionId =
    parseSafeNativeSessionId(completion.nativeSessionId) ?? effectiveCliSessionId;
  const sandboxDir = resolveSessionOverlayDir(ctx.statePaths, exec.sessionId);
  const nextSandboxPath = ctx.localFs.exists(sandboxDir) ? sandboxDir : subtask.sandboxPath;

  if (
    exec.escalatedImpediment ||
    ctx.subtasksRepo.findById(subtask.id)?.status === 'blocked_escalated'
  ) {
    const summary = completion.text.trim() ? summarizeCompletionText(completion.text) : null;
    const err = exec.escalatedReason ?? 'Subtask escalated impediment.';
    const run =
      ctx.subtaskRunsRepo.update(subtaskRun.id, {
        processRunId: validProcessRunId,
        cliSessionId: null,
        status: 'aborted',
        summary,
        failureReason: 'aborted',
        errorMessage: err,
        finishedAt: ctx.now(),
      }) ?? subtaskRun;
    ctx.safePublish({
      event_type: 'subtask_run.finished',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: { planId: plan.id, subtaskId: subtask.id, run },
    });
    return;
  }

  if (completion.status !== 'completed' || exec.timedOut === true) {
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

    const nonSuccessStatus = completion.status === 'completed' ? 'timed_out' : completion.status;
    const errMsg =
      exec.timedOut && !exec.controlAction
        ? `Subtask run exceeded runTimeoutMs (${budgetMs}ms).`
        : completion.error;
    const nonSuccessReduction = reduceSubtaskLifecycleOutcome({
      kind: 'completion_non_success',
      completionStatus: nonSuccessStatus,
      failureReason: completion.failureReason,
      errorMessage: errMsg,
      controlAction: exec.controlAction,
      timedOut: exec.timedOut === true,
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

  await beforeVerify(ctx, step);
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
        subtaskRunId: subtaskRun.id,
        workspaceId: plan.workspaceId,
      },
    );
    exec.verifyAbortController = null;

    if (ctx.isDisposed() || !ctx.isStoreOpen()) {
      return;
    }
    if (step && !retainCurrentStep(ctx, step)) return;
    if (verifyResult.fuseReport?.triggered === true) {
      closeStep(ctx, step);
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
      closeStep(ctx, step, exec.controlAction === 'pause');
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

  let localChanges: readonly string[] = [];
  if (step) ctx.ledger?.advance(step, { phase: 'verified', exitCode: verifyExitCode });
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
      localChanges = allowResult.changedPaths;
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

  if (step && !retainCurrentStep(ctx, step)) return;
  if (postTurnOutcome.outcome === 'finalize_failure') {
    closeStep(ctx, step);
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

  const scheduled = scheduleLocalReview(
    ctx,
    plan,
    updatedSubtask,
    updatedRun,
    assigneeAgent,
    effectiveCwd,
    localChanges,
  );
  closeStep(ctx, step);
  if (scheduled) return;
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
