import type {
  DiffFileStat,
  DiffFileStatus,
  MergeStrategy,
  Workspace,
  WorktreeBaselineMode,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../../config/index.js';
import type { WorktreeManagerErrorCode } from '../../ports/workspace-vcs.js';
import type { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';

export const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_HOOK_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
export const MAX_CAPTURE_OUTPUT_BYTES = 64 * 1024;
export const OUTPUT_TAIL_CHARS = 8192;
export const EMPTY_GIT_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const WORKTREE_INCLUDE_MAX_FILE_BYTES = 1024 * 1024;
export const WORKTREE_INCLUDE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const WORKTREE_INCLUDE_MAX_FILES = 200;
export const WORKTREE_INCLUDE_PATTERN_MAX_BYTES = 64 * 1024;

export const FALLBACK_GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=agent-delegate',
  '-c',
  'user.email=agent-delegate@local',
] as const;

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

export interface WorktreeManagerOptions {
  readonly statePaths: StatePaths;
  readonly now?: () => string;
  readonly hookTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxDiffBytes?: number;
  readonly prCommandRunner?: PrCommandRunner;
  readonly stopWin32ProcessTreeFn?: typeof stopWin32ProcessTree;
}

export interface GitExecResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errnoCode?: string;
}

export interface ParsedStatusRecord {
  readonly path: string;
  readonly origPath?: string;
  readonly xy: string;
  readonly rawPath: string;
}

export interface GitWorktreeEntry {
  readonly worktreePath: string;
  readonly branchRef: string | null;
}

export interface ParsedNameStatusEntry {
  readonly path: string;
  readonly previousPath: string | null;
  readonly status: DiffFileStatus;
}

export interface WorktreeRuntimeContext {
  readonly statePaths: StatePaths;
  readonly now: () => string;
  readonly hookTimeoutMs: number;
  readonly commandTimeoutMs: number;
  readonly maxDiffBytes: number;
  readonly defaultPrRunner: PrCommandRunner | undefined;
  readonly withPlanLock: <T>(planId: string, fn: () => Promise<T>) => Promise<T>;
  readonly execGit: (
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ) => Promise<GitExecResult>;
  readonly execGitOrThrow: (
    cwd: string,
    args: readonly string[],
    code?: WorktreeManagerErrorCode,
    statusCode?: number,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ) => Promise<string>;
  readonly execGitBuffer: (
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ) => Promise<Buffer>;
  readonly runShellHookOrCommand: (input: {
    readonly command: string;
    readonly cwd: string;
    readonly errorCode: 'WORKTREE_INIT_HOOK_FAILED' | 'VERIFY_COMMAND_FAILED';
    readonly statusCode: number;
    readonly label: string;
  }) => Promise<void>;
  readonly runPrCommandDefault: (invocation: PrCommandInvocation) => Promise<PrCommandResult>;
  readonly resolvePlanRefOrHead: (
    repoDir: string,
    preferredWorktreeDir: string | null | undefined,
    refNames: readonly string[],
  ) => Promise<string | null>;
  readonly deleteRefBestEffort: (repoDir: string, fullRefName: string) => Promise<void>;
  readonly inspectRepoState: (
    repoPath: string,
    targetBranch?: string,
  ) => Promise<RepoStateInspection>;
  readonly collectConflictFiles: (worktreeDir: string) => Promise<string[]>;
}
