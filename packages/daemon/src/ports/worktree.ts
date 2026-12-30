import type {
  DiffDecisionResponse,
  DiffFileStat,
  DiffRevertResponse,
  DiffUndoResponse,
  DiscardChannelWorktreeResponse,
  EvaluateHighRiskDiffInput,
  HighRiskDiffFuseReport,
  MergeStrategy,
  PromoteTournamentRequest,
  RestoreWorktreeSnapshotResponse,
  ScopedDiffResponse,
  SubtaskLogEntry,
  SubtaskRun,
  TournamentCandidate,
  Workspace,
  WorkspaceApplyResponse,
  WorkspaceWorktreesResponse,
  WorktreeBaselineMode,
  WorktreeSnapshot,
  WorktreeSnapshotState,
} from '@agent-delegate/contracts';
import type { ProcessRunsRepositoryPort } from './repositories.js';
import type { DaemonServiceError } from './service-errors.js';
import type { WorktreeManagerErrorCode } from './workspace-vcs.js';
import type { WorktreeSlotIsolationPort } from './worktree-isolation.js';

export const DEFAULT_WORKTREE_MAX_SLOTS = 15;
const MAX_SUBTASK_SUMMARY_CHARS = 2000;

export function summarizeCompletionText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SUBTASK_SUMMARY_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_SUBTASK_SUMMARY_CHARS - 3)}...`;
}

export interface WorktreeStatePathsPort {
  readonly stateDir: string;
  readonly memoriesDir: string;
  readonly workspaceMemoriesDir: string;
  readonly logsDir: string;
  readonly worktreesDir: string;
}

export interface PlanDeliveryActionsPort {
  mergePlan(
    planId: string,
    rawInput?: unknown,
  ): Promise<{
    readonly mergedCommit: string;
    readonly targetBranch: string;
    readonly cleanedWorktreePaths: readonly string[];
  }>;
  createPlanPr(
    planId: string,
    rawInput?: unknown,
  ): Promise<{
    readonly prUrl: string | null;
    readonly prNumber: number | null;
    readonly baseBranch: string;
  }>;
}

export interface RepoStateInspection {
  readonly gitTopLevel: string;
  readonly gitDir: string;
  readonly targetBranch: string;
  readonly baseCommit: string;
  readonly changedFiles: readonly string[];
}

export interface CreateIntegrationWorktreeInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch?: string;
  readonly baselineMode?: WorktreeBaselineMode;
  readonly worktreeInitHook?: string | null;
  readonly worktreeInclude?: readonly string[];
}

export interface CreateIntegrationWorktreeResult {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly baseCommit: string;
  readonly baselineMode: WorktreeBaselineMode;
  readonly dirtySnapshotCommit: string | null;
  readonly integrationBranch: string;
  readonly integrationWorktreePath: string;
  readonly createdAt: string;
}

export interface CreateSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly worktreeInitHook?: string | null;
  readonly worktreeInclude?: readonly string[];
}

export interface CreateSubtaskWorktreeResult {
  readonly planId: string;
  readonly subtaskId: string;
  readonly integrationBranch: string;
  readonly baseCommit: string;
  readonly subtaskBranch: string;
  readonly subtaskWorktreePath: string;
  readonly createdAt: string;
}

export interface ResetSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly worktreeInitHook?: string | null;
  readonly worktreeInclude?: readonly string[];
}

export interface VerifySubtaskAllowPathsInput {
  readonly subtaskWorktreePath: string;
  readonly baseCommit: string;
  readonly allowPaths: readonly string[];
  readonly readonlyPaths?: readonly string[];
  readonly integrationBranch?: string;
  readonly planId?: string;
  readonly subtaskId?: string;
}

export interface VerifySubtaskAllowPathsResult {
  readonly ok: boolean;
  readonly outOfScopePaths: readonly string[];
  readonly changedPaths: readonly string[];
  readonly effectiveBaseCommit: string;
}

export interface AcceptAndMergeSubtaskInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly baseCommit: string;
  readonly allowPaths: readonly string[];
  readonly readonlyPaths?: readonly string[];
  readonly commitMessage?: string;
  readonly verifyFirstCommand?: string | null;
  readonly cleanupSubtaskWorktree?: boolean;
}

export type AcceptAndMergeSubtaskResult =
  | {
      readonly outcome: 'merged';
      readonly mergedCommit: string;
      readonly worktreeCleaned: boolean;
    }
  | {
      readonly outcome: 'allow_paths_violation';
      readonly outOfScopePaths: readonly string[];
    }
  | {
      readonly outcome: 'merge_conflict';
      readonly conflictFiles: readonly string[];
      readonly conflictDetails: string;
    };

export interface GetPlanDiffInput {
  readonly repoPath: string;
  readonly integrationWorktreePath?: string | null;
  readonly baseRef: string;
  readonly dirtySnapshotCommit?: string | null;
  readonly integrationBranch: string;
  readonly statOnly?: boolean;
}

export interface PlanDiffResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly dirtySnapshotCommit: string | null;
  readonly files: readonly DiffFileStat[];
  readonly unifiedDiff: string | null;
  readonly truncated: boolean;
}

export interface SyncSubtaskWorktreeWithIntegrationInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly allowPaths: readonly string[];
}

export interface SyncSubtaskWorktreeWithIntegrationResult {
  readonly outcome: 'merged_clean' | 'conflict_marked' | 'out_of_scope_conflict';
  readonly newBaseCommit: string;
  readonly conflictFiles: readonly string[];
  readonly conflictDetails: string;
}

export interface GetSubtaskDiffInput {
  readonly repoPath?: string;
  readonly subtaskId?: string;
  readonly integrationWorktreePath?: string | null;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly baseCommit: string;
  readonly mergedCommit?: string | null;
  readonly integrationBranch?: string;
  readonly statOnly?: boolean;
}

export interface SubtaskDiffResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly files: readonly DiffFileStat[];
  readonly unifiedDiff: string | null;
  readonly truncated: boolean;
}

export interface MergeIntegrationToTargetInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly integrationBranch: string;
  readonly integrationWorktreePath: string;
  readonly dirtySnapshotCommit?: string | null;
  readonly strategy?: MergeStrategy;
  readonly commitMessage?: string;
  readonly cleanupWorktrees?: boolean;
  readonly deliveryHeadSha?: string;
  readonly retainIntegrationWorktree?: boolean;
}

export interface MergeIntegrationToTargetResult {
  readonly mergedCommit: string;
  readonly targetBranch: string;
  readonly cleanedWorktreePaths: readonly string[];
}

export interface PrCommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface PrCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PrCommandRunner = (invocation: PrCommandInvocation) => Promise<PrCommandResult>;

export interface CreatePullRequestInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly integrationBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly remote?: string;
  readonly draft?: boolean;
  readonly cleanupWorktrees?: boolean;
  readonly commandRunner?: PrCommandRunner;
}

export interface CreatePullRequestResult {
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly remote: string;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly commandRan: string;
  readonly cleanedWorktreePaths: readonly string[];
}

export interface CleanupSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
}

export interface CleanupPlanWorktreesInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath?: string | null;
  readonly integrationBranch?: string | null;
  readonly subtaskWorktrees?: ReadonlyArray<{
    readonly subtaskWorktreePath: string;
    readonly subtaskBranch: string;
  }>;
  readonly retainIntegrationWorktree?: boolean;
}

export interface CleanupWorktreesResult {
  readonly cleanedWorktreePaths: readonly string[];
}

export interface EnsureDirectChannelWorktreeInput {
  readonly channelId: string;
  readonly workspace?: Pick<Workspace, 'id' | 'repoPath'>;
  readonly workspaceId?: string;
  readonly repoPath?: string | null;
  readonly baseCommit?: string;
  readonly worktreeInclude?: readonly string[];
}

export interface EnsureDirectChannelWorktreeResult {
  readonly channelId: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly created: boolean;
}

export interface RemoveDirectChannelWorktreeInput {
  readonly channelId: string;
  readonly workspace?: Pick<Workspace, 'id' | 'repoPath'> | null;
  readonly workspaceId?: string;
  readonly repoPath?: string | null;
}

export interface ArchiveWorktreeToSnapshotRefInput {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly snapshotId: string;
  readonly baseCommit?: string | null;
}

export interface ArchiveWorktreeToSnapshotRefResult {
  readonly headCommit: string;
  readonly snapshotRef: string;
}

export interface RestoreWorktreeFromSnapshotRefInput {
  readonly repoPath: string;
  readonly snapshotRef: string;
  readonly targetWorktreePath: string;
  readonly worktreeInclude?: readonly string[];
}

export interface RestoreWorktreeFromSnapshotRefResult {
  readonly worktreePath: string;
  readonly headCommit: string;
}

export interface MergeDirectChannelWorktreeInput {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly strategy?: MergeStrategy;
  readonly commitMessage?: string;
  readonly cleanupWorktrees?: boolean;
}

export interface MergeDirectChannelWorktreeResult {
  readonly mergedCommit: string;
  readonly targetBranch: string;
  readonly cleanedWorktreePaths: readonly string[];
}

export interface CreateDirectChannelPrInput {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly remote?: string;
  readonly draft?: boolean;
  readonly cleanupWorktrees?: boolean;
  readonly commandRunner?: PrCommandRunner;
}

export interface GitExecPortResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errnoCode?: string;
}

export interface WorktreeManagerPort {
  withPlanLock<T>(planId: string, fn: () => Promise<T>): Promise<T>;
  runGit(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<GitExecPortResult>;
  runGitOrThrow(
    cwd: string,
    args: readonly string[],
    code?: WorktreeManagerErrorCode,
    statusCode?: number,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<string>;
  execGitBuffer(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<Buffer>;
  inspectRepoState(repoPath: string, targetBranch?: string): Promise<RepoStateInspection>;
  syncWorktreeIncludes(
    repoRoot: string,
    targetDir: string,
    extraPatterns?: readonly string[],
  ): Promise<readonly string[]>;
  resolvePlanRefOrHead(
    repoDir: string,
    preferredWorktreeDir: string | null | undefined,
    refNames: readonly string[],
  ): Promise<string | null>;
  createIntegrationWorktree(
    input: CreateIntegrationWorktreeInput,
  ): Promise<CreateIntegrationWorktreeResult>;
  createSubtaskWorktree(input: CreateSubtaskWorktreeInput): Promise<CreateSubtaskWorktreeResult>;
  resetSubtaskWorktree(input: ResetSubtaskWorktreeInput): Promise<CreateSubtaskWorktreeResult>;
  verifySubtaskAllowPaths(
    input: VerifySubtaskAllowPathsInput,
  ): Promise<VerifySubtaskAllowPathsResult>;
  acceptAndMergeSubtask(input: AcceptAndMergeSubtaskInput): Promise<AcceptAndMergeSubtaskResult>;
  syncSubtaskWorktreeWithIntegration(
    input: SyncSubtaskWorktreeWithIntegrationInput,
  ): Promise<SyncSubtaskWorktreeWithIntegrationResult>;
  getPlanDiff(input: GetPlanDiffInput): Promise<PlanDiffResult>;
  getSubtaskDiff(input: GetSubtaskDiffInput): Promise<SubtaskDiffResult>;
  getPlanRefHighRiskInput(input: {
    readonly gitCwd: string;
    readonly fromRef: string;
    readonly toRef: string;
  }): Promise<EvaluateHighRiskDiffInput>;
  getWorkingTreeHighRiskInput(input: {
    readonly cwd: string;
    readonly baseCommit: string;
    readonly planId?: string;
    readonly subtaskId?: string;
  }): Promise<EvaluateHighRiskDiffInput>;
  mergeIntegrationToTarget(
    input: MergeIntegrationToTargetInput,
  ): Promise<MergeIntegrationToTargetResult>;
  getMergeReadiness(input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly integrationBranch: string;
    readonly integrationWorktreePath?: string | null;
  }): Promise<{ mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean }>;
  buildDeliveryCommitWithSkippedHunks(input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly integrationHeadSha: string;
    readonly patchText: string;
    readonly commitMessage?: string;
  }): Promise<{ deliveryHeadSha: string }>;
  createPullRequest(input: CreatePullRequestInput): Promise<CreatePullRequestResult>;
  cleanupSubtaskWorktree(input: CleanupSubtaskWorktreeInput): Promise<CleanupWorktreesResult>;
  cleanupPlanWorktrees(input: CleanupPlanWorktreesInput): Promise<CleanupWorktreesResult>;
  ensureDirectChannelWorktree(
    input: EnsureDirectChannelWorktreeInput,
  ): Promise<EnsureDirectChannelWorktreeResult>;
  removeDirectChannelWorktree(
    input: RemoveDirectChannelWorktreeInput,
  ): Promise<CleanupWorktreesResult>;
  archiveWorktreeToSnapshotRef(
    input: ArchiveWorktreeToSnapshotRefInput,
  ): Promise<ArchiveWorktreeToSnapshotRefResult>;
  restoreWorktreeFromSnapshotRef(
    input: RestoreWorktreeFromSnapshotRefInput,
  ): Promise<RestoreWorktreeFromSnapshotRefResult>;
  silentGitInit(input: {
    readonly dirPath: string;
    readonly defaultBranch?: string;
    readonly initialCommitMessage?: string;
  }): Promise<{
    readonly gitTopLevel: string;
    readonly defaultBranch: string;
    readonly initialCommit: string;
  }>;
  mergeDirectChannelWorktree(
    input: MergeDirectChannelWorktreeInput,
  ): Promise<MergeDirectChannelWorktreeResult>;
  createDirectChannelPr(input: CreateDirectChannelPrInput): Promise<CreatePullRequestResult>;
}

export interface RegisterOrTouchWorktreeSnapshotInput {
  readonly workspaceId: string;
  readonly planId?: string | null;
  readonly channelId?: string | null;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly headCommit?: string | null;
  readonly branchName?: string | null;
  readonly state?: WorktreeSnapshotState;
}

export interface SnapshotProtectionStatus {
  readonly protected: boolean;
  readonly protectedReason: 'running' | 'pinned' | null;
}

export interface WorktreeSnapshotServicePort {
  setOnBeforeArchiveWorktree(
    hook: ((snapshot: WorktreeSnapshot) => Promise<void> | void) | undefined,
  ): void;
  registerOrTouchWorktreeSnapshot(input: RegisterOrTouchWorktreeSnapshotInput): WorktreeSnapshot;
  markWorktreeStateByPath(
    workspaceId: string,
    worktreePath: string,
    state: WorktreeSnapshotState,
    patch?: { readonly headCommit?: string | null; readonly snapshotRef?: string | null },
  ): WorktreeSnapshot | null;
  markPlanWorktreesState(
    workspaceId: string,
    planId: string,
    state: 'merged' | 'abandoned',
  ): number;
  isSnapshotProtected(snapshot: WorktreeSnapshot): SnapshotProtectionStatus;
  enforceRollingRetentionLimit(
    workspaceId: string,
    maxSlots?: number,
    options?: {
      readonly repoPath?: string | null;
      readonly protectedSnapshotIds?: ReadonlySet<string>;
    },
  ): Promise<{ readonly archivedSnapshotIds: readonly string[]; readonly activeCount: number }>;
  listWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse>;
  restoreWorktreeSnapshot(
    workspaceId: string,
    snapshotId: string,
  ): Promise<RestoreWorktreeSnapshotResponse>;
}

export interface DiffRevertServicePort {
  getScopedDiff(workspaceId: string, rawQuery?: unknown): Promise<ScopedDiffResponse>;
  markDecision(workspaceId: string, rawBody: unknown): Promise<DiffDecisionResponse>;
  revertDiff(workspaceId: string, rawBody: unknown): Promise<DiffRevertResponse>;
  undoRevert(workspaceId: string, rawBody: unknown): Promise<DiffUndoResponse>;
  applyWorkspaceChanges(workspaceId: string, rawBody?: unknown): Promise<WorkspaceApplyResponse>;
  discardChannelWorktree(
    channelId: string,
    opts?: {
      readonly onBeforeDiscard?: (workspaceId: string, channelId: string) => Promise<void> | void;
    },
  ): Promise<DiscardChannelWorktreeResponse>;
}

export interface SubtaskRunLogPage {
  readonly entries: SubtaskLogEntry[];
  readonly logPath: string | null;
  readonly totalLines: number;
  readonly hasMore: boolean;
}

export interface VerifyCommandRunnerPort {
  runVerifyCommandProcess(input: {
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly logFilePath?: string;
    readonly subtaskRunId?: string;
    readonly statePaths?: WorktreeStatePathsPort;
    readonly workspaceId?: string;
    readonly worktreeSlotIsolation?: WorktreeSlotIsolationPort;
    readonly stopWin32ProcessTreeFn?: (
      pid: number,
      graceMs: number,
      childClosed: Promise<unknown>,
    ) => Promise<unknown>;
    readonly signal?: AbortSignal;
    readonly preVerifyFuse?: {
      readonly worktreeManager: Pick<WorktreeManagerPort, 'getWorkingTreeHighRiskInput'>;
      readonly baseCommit?: string;
      readonly planId?: string;
      readonly subtaskId?: string;
    };
  }): Promise<{
    readonly exitCode: number;
    readonly outputTail: string;
    readonly logPath?: string | null;
    readonly fuseReport?: HighRiskDiffFuseReport;
  }>;
  readSubtaskRunLogEntriesFromDisk(input: {
    readonly statePaths: WorktreeStatePathsPort;
    readonly processRunsRepo: ProcessRunsRepositoryPort | undefined;
    readonly run: SubtaskRun;
    readonly tailLines: number;
  }): SubtaskLogEntry[];
  readSubtaskRunLogPageFromDisk?(input: {
    readonly statePaths: WorktreeStatePathsPort;
    readonly processRunsRepo: ProcessRunsRepositoryPort | undefined;
    readonly run: SubtaskRun;
    readonly tailLines: number;
    readonly offsetLines?: number;
  }): SubtaskRunLogPage;
}

export interface WorkspaceGitProbePort {
  readonly repoDocFileMode: number;
  ensureWorkspaceMemoryDirectoryHierarchy(statePaths: WorktreeStatePathsPort): void;
  isSameOrContainedDir(parentDir: string, candidatePath: string): boolean;
  formatRedactedPathLabel(targetPath: string): string;
  createRedactedRepoPathError(
    code: 'INVALID_REPO' | 'NOT_A_GIT_REPO',
    reason: string,
    targetPath: string,
    clientMessage: string,
    cause?: unknown,
  ): DaemonServiceError;
  validateAndCanonicalizeDirectory(rawDirPath: string): string;
  isInsideGitWorkTree(realDirPath: string): boolean;
  validateAndCanonicalizeGitRepo(rawRepoPath: string): string;
  validateWorktreeIncludeEntry(entry: string, sourceLabel: string): string;
  parseWorktreeIncludeFile(realRepoRoot: string): string[];
  scanRootDocs(realDirPath: string): string[];
  mergeUniqueStrings(...lists: readonly (readonly string[])[]): string[];
  enrichWorkspaceWithLiveHead(ws: Workspace): Workspace;
  detectGitDefaultBranch(realRepoPath: string): string;
  resolveContainedRepoDocPath(
    realRepoRoot: string,
    repoDocPath: string,
    mode: 'read' | 'write',
  ): string;
  extractOversizedMemoryError(rawInput: unknown): DaemonServiceError | null;
}

export interface TournamentWorktreeSlot {
  candidateId: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}
export interface PrototypeTournamentWorktreePort {
  prepareCandidateWorktrees(
    tid: string,
    repoPath: string,
    candidateIds: readonly string[],
    targetBranch?: string,
    worktreeInclude?: readonly string[],
  ): Promise<readonly TournamentWorktreeSlot[]>;
  evaluateCandidate(
    tid: string,
    slot: TournamentWorktreeSlot,
    verifyCommand?: string | null,
    commandTimeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<Partial<TournamentCandidate> & { headCommit: string }>;
  promoteCandidateToTarget(
    tid: string,
    win: Pick<TournamentCandidate, 'candidateId' | 'baseCommit' | 'headCommit'>,
    repoPath: string,
    baseRef: string,
    targetBranch?: string,
    opts?: Omit<PromoteTournamentRequest, 'candidateId'>,
  ): Promise<{ mergedCommit: string; targetBranch: string }>;
  cleanupTournamentWorktrees(
    tid: string,
    repoPath: string,
    candidates: ReadonlyArray<
      Pick<TournamentCandidate, 'candidateId' | 'worktreePath' | 'branchName'>
    >,
  ): Promise<readonly string[]>;
}
