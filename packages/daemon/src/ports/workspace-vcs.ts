import type {
  AdapterId,
  McpServerRef,
  McpSessionRole,
  ScopedDiffResponse,
  TrustMode,
} from '@agent-delegate/contracts';

export type WorktreeManagerErrorCode =
  | 'NOT_GIT_BOUND'
  | 'INVALID_TARGET_BRANCH'
  | 'DIRTY_WORKING_TREE'
  | 'MERGE_CONFLICT'
  | 'WORKTREE_INIT_HOOK_FAILED'
  | 'VERIFY_COMMAND_FAILED'
  | 'PR_CREATION_FAILED'
  | 'INVALID_PATH'
  | 'GIT_COMMAND_FAILED'
  | 'GIT_NOT_INSTALLED'
  | 'ALREADY_GIT_REPO'
  | 'SNAPSHOT_NOT_FOUND'
  | 'HUNK_SKIP_APPLY_FAILED';

export class WorktreeManagerError extends Error {
  readonly statusCode: number;
  readonly code: WorktreeManagerErrorCode;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: WorktreeManagerErrorCode,
    message: string,
    details?: unknown,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'WorktreeManagerError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface SilentGitInitInput {
  readonly dirPath: string;
  readonly defaultBranch?: string;
  readonly initialCommitMessage?: string;
}

export interface SilentGitInitResult {
  readonly gitTopLevel: string;
  readonly defaultBranch: string;
  readonly initialCommit: string;
}

export interface CleanupPlanWorktreesPortInput {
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

export interface CleanupWorktreesPortResult {
  readonly cleanedWorktreePaths: readonly string[];
}

export interface GitCommandExecPortResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errnoCode?: string;
}

export interface WorkspaceWorktreePort {
  cleanupPlanWorktrees(input: CleanupPlanWorktreesPortInput): Promise<CleanupWorktreesPortResult>;
  silentGitInit?(input: SilentGitInitInput): Promise<SilentGitInitResult>;
}

export interface WorkspaceGitCommandPort {
  runGit(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<GitCommandExecPortResult>;
}

export interface ScopedDiffLookupPort {
  getScopedDiff(workspaceId: string, rawQuery?: unknown): Promise<ScopedDiffResponse>;
}

export interface MountOverlayPortInput {
  readonly sessionId: string;
  readonly adapterId?: AdapterId;
  readonly cwd?: string;
  readonly systemPrompt?: string;
  readonly personaPrompt?: string;
  readonly workspaceId?: string;
  readonly workspaceMemoryPath?: string;
  readonly workspaceMemory?: string;
  readonly rosterAgentId?: string;
  readonly agentMemoPath?: string;
  readonly agentMemo?: string;
  readonly extraInstructions?: readonly string[];
  readonly skillPaths?: readonly string[];
  readonly mcpRefs?: readonly McpServerRef[];
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
  readonly mcpUrl?: string;
  readonly sessionMcpToken?: string;
  readonly mcpServerName?: string;
  readonly mcpSessionRole?: McpSessionRole;
  readonly daemonToken?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
}

export interface MountedOverlayPortResult {
  readonly sandboxDir: string;
  readonly skillsDir: string;
  readonly claudeConfigDir: string | null;
  readonly systemPromptContent: string;
  readonly mcpConfigPath: string;
  readonly sessionMcpToken: string;
  readonly mcpUrl?: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface AllowPathsVerificationPortResult {
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
}

export interface SessionOverlayPort<TBaseline = unknown> {
  mountOverlay(input: MountOverlayPortInput): Promise<MountedOverlayPortResult>;
  captureWorkspaceBaseline(
    cwd: string,
    options?: { readonly skipNestedGitScan?: boolean },
  ): Promise<TBaseline>;
  verifyAllowPaths(
    cwd: string,
    baseline: TBaseline,
    allowPaths: readonly string[],
    options?: {
      readonly readOnly?: boolean;
      readonly allowWholeWorkspace?: boolean;
      readonly skipNestedGitScan?: boolean;
    },
  ): Promise<AllowPathsVerificationPortResult>;
}
