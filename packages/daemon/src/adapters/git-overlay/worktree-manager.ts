import type { EvaluateHighRiskDiffInput } from '@agent-delegate/contracts';
import type {
  SilentGitInitInput,
  SilentGitInitResult,
  WorktreeManagerErrorCode,
} from '../../ports/workspace-vcs.js';
import {
  getPlanDiffImpl,
  getSubtaskDiffImpl,
  inspectPlanRefHighRiskInputImpl,
  inspectWorkingTreeHighRiskInputImpl,
  verifySubtaskAllowPathsImpl,
} from './diff-inspector.js';
import { runCharacterizationImpl } from './characterization-runner.js';
import { runHoldoutSuiteImpl } from './holdout-suite-runner.js';
import { runRedCheckImpl } from './red-check-runner.js';
import {
  createDirectChannelPrImpl,
  ensureDirectChannelWorktreeImpl,
  mergeDirectChannelWorktreeImpl,
  removeDirectChannelWorktreeImpl,
} from './worktree-direct-channel.js';
import { validateSafeEntityId } from './worktree-git-parsers.js';
import { createWorktreeRuntimeContext, runSilentGitInit } from './worktree-git-runner.js';
import {
  createIntegrationWorktreeImpl,
  createSubtaskWorktreeImpl,
  resetSubtaskWorktreeImpl,
} from './worktree-lifecycle.js';
import {
  acceptAndMergeSubtaskImpl,
  runIntegrationVerifyGateImpl,
  syncSubtaskWorktreeWithIntegrationImpl,
} from './worktree-merge-integrator.js';
import {
  archiveWorktreeToSnapshotRefImpl,
  cleanupPlanWorktreesUnlocked,
  cleanupSubtaskWorktreeUnlocked,
  restoreWorktreeFromSnapshotRefImpl,
  syncWorktreeIncludesSync,
} from './worktree-snapshot-gc.js';
import { buildDeliveryCommitWithSkippedHunksImpl } from './worktree-delivery-commit.js';
import {
  createPullRequestImpl,
  getMergeReadinessImpl,
  mergeIntegrationToTargetImpl,
} from './worktree-target-delivery.js';
import type {
  AcceptAndMergeSubtaskInput,
  AcceptAndMergeSubtaskResult,
  ArchiveWorktreeToSnapshotRefInput,
  ArchiveWorktreeToSnapshotRefResult,
  CleanupPlanWorktreesInput,
  CleanupSubtaskWorktreeInput,
  CleanupWorktreesResult,
  CreateDirectChannelPrInput,
  CreateIntegrationWorktreeInput,
  CreateIntegrationWorktreeResult,
  CreatePullRequestInput,
  CreatePullRequestResult,
  CreateSubtaskWorktreeInput,
  CreateSubtaskWorktreeResult,
  EnsureDirectChannelWorktreeInput,
  EnsureDirectChannelWorktreeResult,
  GetPlanDiffInput,
  GetSubtaskDiffInput,
  MergeDirectChannelWorktreeInput,
  MergeDirectChannelWorktreeResult,
  MergeIntegrationToTargetInput,
  MergeIntegrationToTargetResult,
  PlanDiffResult,
  RemoveDirectChannelWorktreeInput,
  RepoStateInspection,
  ResetSubtaskWorktreeInput,
  RestoreWorktreeFromSnapshotRefInput,
  RestoreWorktreeFromSnapshotRefResult,
  SubtaskDiffResult,
  SyncSubtaskWorktreeWithIntegrationInput,
  SyncSubtaskWorktreeWithIntegrationResult,
  VerifySubtaskAllowPathsInput,
  VerifySubtaskAllowPathsResult,
} from '../../ports/worktree.js';
import type {
  IntegrationVerifyGatePort,
  RunIntegrationVerifyGateInput,
  RunIntegrationVerifyGateResult,
  WorktreeSlotEnv,
  WorktreeSlotIsolationPort,
} from '../../ports/worktree-isolation.js';
import type {
  RunCharacterizationInput,
  RunHoldoutSuiteInput,
  RunRedCheckInput,
  VerificationRunnerPort,
} from '../../ports/verification.js';
import type {
  GitExecResult,
  WorktreeManagerOptions,
  WorktreeRuntimeContext,
} from './worktree-types.js';

export class WorktreeManager
  implements WorktreeSlotIsolationPort, IntegrationVerifyGatePort, VerificationRunnerPort
{
  private readonly ctx: WorktreeRuntimeContext;

  constructor(options: WorktreeManagerOptions) {
    this.ctx = createWorktreeRuntimeContext(options);
  }

  getWorktreeSlotEnv(worktreePath: string): WorktreeSlotEnv {
    return this.ctx.getWorktreeSlotEnv(worktreePath);
  }

  async acquireWorkspaceCompileLock(workspaceId: string): Promise<() => void> {
    return this.ctx.acquireWorkspaceCompileLock(workspaceId);
  }

  async runIntegrationVerifyGate(
    input: RunIntegrationVerifyGateInput,
  ): Promise<RunIntegrationVerifyGateResult> {
    return runIntegrationVerifyGateImpl(this.ctx, input);
  }

  async runRedCheck(input: RunRedCheckInput) {
    return runRedCheckImpl(this.ctx, input);
  }

  async runHoldoutSuite(input: RunHoldoutSuiteInput) {
    return runHoldoutSuiteImpl(this.ctx, input);
  }

  async runCharacterization(input: RunCharacterizationInput) {
    return runCharacterizationImpl(this.ctx, input);
  }

  async withPlanLock<T>(planId: string, fn: () => Promise<T>): Promise<T> {
    return this.ctx.withPlanLock(planId, fn);
  }

  async runGit(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<GitExecResult> {
    return this.ctx.execGit(cwd, args, envOverrides);
  }

  async runGitOrThrow(
    cwd: string,
    args: readonly string[],
    code: WorktreeManagerErrorCode = 'GIT_COMMAND_FAILED',
    statusCode = 500,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<string> {
    return this.ctx.execGitOrThrow(cwd, args, code, statusCode, envOverrides);
  }

  async execGitBuffer(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<Buffer> {
    return this.ctx.execGitBuffer(cwd, args, envOverrides);
  }

  async inspectRepoState(repoPath: string, targetBranch?: string): Promise<RepoStateInspection> {
    return this.ctx.inspectRepoState(repoPath, targetBranch);
  }

  async syncWorktreeIncludes(
    repoRoot: string,
    targetDir: string,
    extraPatterns?: readonly string[],
  ): Promise<readonly string[]> {
    return syncWorktreeIncludesSync(repoRoot, targetDir, extraPatterns);
  }

  async resolvePlanRefOrHead(
    repoDir: string,
    preferredWorktreeDir: string | null | undefined,
    refNames: readonly string[],
  ): Promise<string | null> {
    return this.ctx.resolvePlanRefOrHead(repoDir, preferredWorktreeDir, refNames);
  }

  async createIntegrationWorktree(
    input: CreateIntegrationWorktreeInput,
  ): Promise<CreateIntegrationWorktreeResult> {
    return createIntegrationWorktreeImpl(this.ctx, input);
  }

  async createSubtaskWorktree(
    input: CreateSubtaskWorktreeInput,
  ): Promise<CreateSubtaskWorktreeResult> {
    return createSubtaskWorktreeImpl(this.ctx, input);
  }

  async resetSubtaskWorktree(
    input: ResetSubtaskWorktreeInput,
  ): Promise<CreateSubtaskWorktreeResult> {
    return resetSubtaskWorktreeImpl(this.ctx, input);
  }

  async verifySubtaskAllowPaths(
    input: VerifySubtaskAllowPathsInput,
  ): Promise<VerifySubtaskAllowPathsResult> {
    return verifySubtaskAllowPathsImpl(this.ctx, input);
  }

  async acceptAndMergeSubtask(
    input: AcceptAndMergeSubtaskInput,
  ): Promise<AcceptAndMergeSubtaskResult> {
    return acceptAndMergeSubtaskImpl(this.ctx, input);
  }

  async syncSubtaskWorktreeWithIntegration(
    input: SyncSubtaskWorktreeWithIntegrationInput,
  ): Promise<SyncSubtaskWorktreeWithIntegrationResult> {
    return syncSubtaskWorktreeWithIntegrationImpl(this.ctx, input);
  }

  async getPlanDiff(input: GetPlanDiffInput): Promise<PlanDiffResult> {
    return getPlanDiffImpl(this.ctx, input);
  }

  async getSubtaskDiff(input: GetSubtaskDiffInput): Promise<SubtaskDiffResult> {
    return getSubtaskDiffImpl(this.ctx, input);
  }

  async getPlanRefHighRiskInput(input: {
    readonly gitCwd: string;
    readonly fromRef: string;
    readonly toRef: string;
  }): Promise<EvaluateHighRiskDiffInput> {
    return inspectPlanRefHighRiskInputImpl(this.ctx, input);
  }

  async getWorkingTreeHighRiskInput(input: {
    readonly cwd: string;
    readonly baseCommit: string;
    readonly planId?: string;
    readonly subtaskId?: string;
  }): Promise<EvaluateHighRiskDiffInput> {
    return inspectWorkingTreeHighRiskInputImpl(this.ctx, input);
  }

  async mergeIntegrationToTarget(
    input: MergeIntegrationToTargetInput,
  ): Promise<MergeIntegrationToTargetResult> {
    return mergeIntegrationToTargetImpl(this.ctx, input);
  }

  async getMergeReadiness(input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly integrationBranch: string;
    readonly integrationWorktreePath?: string | null;
  }): Promise<{ mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean }> {
    return getMergeReadinessImpl(this.ctx, input);
  }

  async buildDeliveryCommitWithSkippedHunks(input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly integrationHeadSha: string;
    readonly patchText: string;
    readonly commitMessage?: string;
  }): Promise<{ deliveryHeadSha: string }> {
    return buildDeliveryCommitWithSkippedHunksImpl(this.ctx, input);
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<CreatePullRequestResult> {
    return createPullRequestImpl(this.ctx, input);
  }

  async cleanupSubtaskWorktree(
    input: CleanupSubtaskWorktreeInput,
  ): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    return this.ctx.withPlanLock(validPlanId, () =>
      cleanupSubtaskWorktreeUnlocked(this.ctx, input),
    );
  }

  async cleanupPlanWorktrees(input: CleanupPlanWorktreesInput): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    return this.ctx.withPlanLock(validPlanId, () => cleanupPlanWorktreesUnlocked(this.ctx, input));
  }

  async ensureDirectChannelWorktree(
    input: EnsureDirectChannelWorktreeInput,
  ): Promise<EnsureDirectChannelWorktreeResult> {
    return ensureDirectChannelWorktreeImpl(this.ctx, input);
  }

  async removeDirectChannelWorktree(
    input: RemoveDirectChannelWorktreeInput,
  ): Promise<CleanupWorktreesResult> {
    return removeDirectChannelWorktreeImpl(this.ctx, input);
  }

  async archiveWorktreeToSnapshotRef(
    input: ArchiveWorktreeToSnapshotRefInput,
  ): Promise<ArchiveWorktreeToSnapshotRefResult> {
    return archiveWorktreeToSnapshotRefImpl(this.ctx, input);
  }

  async restoreWorktreeFromSnapshotRef(
    input: RestoreWorktreeFromSnapshotRefInput,
  ): Promise<RestoreWorktreeFromSnapshotRefResult> {
    return restoreWorktreeFromSnapshotRefImpl(this.ctx, input);
  }

  async silentGitInit(input: SilentGitInitInput): Promise<SilentGitInitResult> {
    return runSilentGitInit(input);
  }

  async mergeDirectChannelWorktree(
    input: MergeDirectChannelWorktreeInput,
  ): Promise<MergeDirectChannelWorktreeResult> {
    return mergeDirectChannelWorktreeImpl(this.ctx, input);
  }

  async createDirectChannelPr(input: CreateDirectChannelPrInput): Promise<CreatePullRequestResult> {
    return createDirectChannelPrImpl(this.ctx, input);
  }
}
