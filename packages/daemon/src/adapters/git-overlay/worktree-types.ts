import type { DiffFileStatus } from '@agent-delegate/contracts';
import type { StatePaths } from '../../config/index.js';
import type { WorktreeManagerErrorCode } from '../../ports/workspace-vcs.js';
import type { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import type {
  PrCommandInvocation,
  PrCommandResult,
  PrCommandRunner,
  RepoStateInspection,
} from '../../ports/worktree.js';
import type { WorktreeSlotEnv } from '../../ports/worktree-isolation.js';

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

export interface WorktreeManagerOptions {
  readonly statePaths: StatePaths;
  readonly now?: () => string;
  readonly hookTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxDiffBytes?: number;
  readonly maxCompileConcurrencyPerWorkspace?: number;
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
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  }) => Promise<void>;
  readonly runShellCommandCapture: (input: {
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
  }) => Promise<{ readonly exitCode: number; readonly outputTail: string }>;
  readonly getWorktreeSlotEnv: (worktreePath: string) => WorktreeSlotEnv;
  readonly acquireWorkspaceCompileLock: (workspaceId: string) => Promise<() => void>;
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
