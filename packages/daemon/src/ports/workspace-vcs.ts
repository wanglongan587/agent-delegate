import { PERMISSION_MCP_TOOL_NAME } from '@agent-delegate/contracts';
import type { PromptBudgetReport } from '../domain/workspaces/prompt-budget-policy.js';
import { type DaemonMcpTransport, resolveMcpStdioBridgePath } from './mcp-bridge-paths.js';
import type { VerifyReadonlyPathsOptions } from './verification.js';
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
  readonly memoryBlocks?: readonly { name: string; contentMd: string }[];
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
  readonly softBudgetBytes?: number;
  readonly onDemandDocs?: readonly string[];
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
  readonly budgetReport?: PromptBudgetReport;
  readonly mountedSkillPaths?: readonly string[];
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
    options?: VerifyReadonlyPathsOptions & {
      readonly readOnly?: boolean;
      readonly allowWholeWorkspace?: boolean;
      readonly skipNestedGitScan?: boolean;
    },
  ): Promise<AllowPathsVerificationPortResult>;
}

export type SandboxErrorCode =
  | 'INVALID_SKILL'
  | 'MISSING_SKILL_MD'
  | 'INVALID_SKILL_NAME'
  | 'DUPLICATE_SKILL_NAME'
  | 'SKILL_PATH_ESCAPE'
  | 'INVALID_SESSION_TOKEN'
  | 'INVALID_MCP_URL'
  | 'RESERVED_MCP_SERVER_NAME'
  | 'DUPLICATE_MCP_SERVER_NAME'
  | 'SECRET_LEAK_DETECTED'
  | 'MEMORY_FILE_TOO_LARGE'
  | 'SANDBOX_CORRUPTED'
  | 'NOT_A_GIT_REPOSITORY'
  | 'GIT_COMMAND_FAILED'
  | 'GIT_STATUS_PARSE_ERROR'
  | 'BASELINE_MISMATCH'
  | 'SNAPSHOT_LIMIT_EXCEEDED';

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  readonly targetPath?: string;

  constructor(
    code: SandboxErrorCode,
    message: string,
    options?: { targetPath?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SandboxError';
    this.code = code;
    if (options?.targetPath !== undefined) {
      this.targetPath = options.targetPath;
    }
  }
}

export const MAX_SKILL_SCAN_DEPTH = 16;
export const MAX_SKILL_SCAN_ENTRIES = 1_000;

export type CodexApprovalPolicy = 'on-request' | 'never';
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export function resolveCodexSandboxPolicy(input: {
  readonly disableAllTools?: boolean;
  readonly workspaceBound?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
}): { readonly approvalPolicy: CodexApprovalPolicy; readonly sandboxMode: CodexSandboxMode } {
  if (input.disableAllTools === true || input.workspaceBound === false || input.readOnly === true) {
    return { approvalPolicy: 'on-request', sandboxMode: 'read-only' };
  }
  return { approvalPolicy: 'on-request', sandboxMode: 'workspace-write' };
}

export function buildPiMcpConfig(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly daemonMcpTransport?: DaemonMcpTransport;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly includeDaemonMcp?: boolean;
  readonly disableAllTools?: boolean;
}): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  if (!input.disableAllTools) {
    if (input.includeDaemonMcp !== false && input.mcpUrl !== undefined) {
      if (input.daemonMcpTransport === 'stdio') {
        mcpServers[input.mcpServerName] = {
          type: 'stdio',
          command: process.execPath,
          args: [resolveMcpStdioBridgePath()],
          env: {
            AGENT_DELEGATE_MCP_URL: input.mcpUrl,
            AGENT_DELEGATE_MCP_TOKEN: input.sessionMcpToken,
          },
          exposure: 'direct',
          toolExposure: { [PERMISSION_MCP_TOOL_NAME]: 'hidden' },
        };
      } else {
        mcpServers[input.mcpServerName] = {
          type: 'http',
          url: input.mcpUrl,
          headers: { Authorization: `Bearer ${input.sessionMcpToken}` },
          exposure: 'direct',
          toolExposure: { [PERMISSION_MCP_TOOL_NAME]: 'hidden' },
        };
      }
    }
    for (const ref of input.mcpRefs) {
      if (ref.transport === 'streamable_http') {
        const entry: Record<string, unknown> = { type: 'http', url: ref.url, exposure: 'direct' };
        if (ref.headers !== undefined && Object.keys(ref.headers).length > 0) {
          entry['headers'] = { ...ref.headers };
        }
        mcpServers[ref.id] = entry;
      } else {
        const entry: Record<string, unknown> = {
          type: 'stdio',
          command: ref.command,
          args: [...ref.args],
          exposure: 'direct',
        };
        if (ref.env !== undefined && Object.keys(ref.env).length > 0) {
          entry['env'] = { ...ref.env };
        }
        mcpServers[ref.id] = entry;
      }
    }
  }
  return { autoEnableCodemode: false, mcpServers };
}
