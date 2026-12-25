import type { AdapterId, McpServerRef, McpSessionRole, TrustMode } from '@agent-delegate/contracts';
import type { SessionOverlayRootKind, StatePaths } from '../config/index.js';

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

export type OverlayErrorCode = SandboxErrorCode;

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

export { SandboxError as OverlayError };

export type OverlaySkillInput =
  | string
  | {
      readonly sourcePath: string;
      readonly name?: string;
    };

export type SandboxSkillInput = OverlaySkillInput;

export interface MountedSkill {
  readonly name: string;
  readonly sourceDir: string;
  readonly skillMdPath: string;
  readonly sandboxSkillDir: string;
  readonly sandboxSkillMdPath: string;
}

export interface SymlinkedAuthFile {
  readonly adapter: 'codex' | 'pi' | 'opencode';
  readonly relativeHomePath: string;
  readonly sourcePath: string;
  readonly symlinkPath: string;
}

export interface SkippedAuthFile {
  readonly adapter: 'codex' | 'pi' | 'opencode';
  readonly relativeHomePath: string;
  readonly sourcePath: string;
  readonly reason: 'missing' | 'not_applicable_for_adapter';
}

export interface OverlayMemoryBlock {
  readonly name: string;
  readonly contentMd: string;
  readonly title?: string;
}

export type OverlayMcpServerRef = McpServerRef & {
  readonly runToken?: string;
};

export interface ClaudeConfigOverlayResult {
  readonly claudeConfigDir: string;
  readonly skillsDir: string;
  readonly hydratedAuthFiles: readonly string[];
  readonly skippedAuthFiles: readonly string[];
}

export interface MountOverlayInput {
  readonly sessionId: string;
  readonly rootKind?: SessionOverlayRootKind;
  readonly adapterId?: AdapterId;
  /** Optional business cwd — NEVER written to by mountOverlay/mountSession. */
  readonly cwd?: string;
  readonly systemPrompt?: string;
  readonly personaPrompt?: string;
  readonly workspaceId?: string;
  readonly workspaceMemory?: string;
  readonly workspaceMemoryPath?: string;
  readonly rosterAgentId?: string;
  readonly agentMemo?: string;
  readonly agentMemoPath?: string;
  readonly memoryBlocks?: readonly OverlayMemoryBlock[];
  readonly extraInstructions?: readonly string[];
  readonly skillPaths?: readonly OverlaySkillInput[];
  readonly allowedSkillRoots?: readonly string[];
  readonly mcpUrl?: string;
  readonly mcpServerName?: string;
  readonly mcpSessionRole?: McpSessionRole;
  readonly mcpRefs?: readonly OverlayMcpServerRef[];
  /** Optional Delegate MCP Hub Streamable HTTP endpoint URL for scenario-mounted Hub tools. */
  readonly mcpHubUrl?: string;
  /** Optional per-run Delegate MCP Hub token (`X-Delegate-Run-Token`). */
  readonly runToken?: string;
  /** Transport mode for the daemon's own MCP endpoint (defaults to 'streamable_http'; 'stdio' uses mcp-stdio-bridge.mjs). */
  readonly daemonMcpTransport?: 'streamable_http' | 'stdio';
  /** Optional pre-generated 64-char hex session token (must differ from daemonToken). */
  readonly sessionMcpToken?: string;
  /** Master daemon token to guarantee non-equality and scrub from child env & configs. */
  readonly daemonToken?: string;
  readonly additionalSecretsToScrub?: readonly string[];
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  /** Additional directories (e.g. `<stateDir>/worktrees`) allowed for read-only inspection outside cwd. */
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
  /** Override os.homedir() for deterministic auth-symlinking tests. */
  readonly userHomeDir?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: NodeJS.ProcessEnv;
}

export type SandboxMountSpec = MountOverlayInput;

export interface MountedOverlay {
  readonly sessionId: string;
  readonly rootKind: SessionOverlayRootKind;
  readonly adapterId?: AdapterId;
  readonly overlayDir: string;
  readonly sandboxDir: string;
  readonly scratchDir: string;
  readonly skillsDir: string;
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly mcpConfigPath: string;
  readonly claudeConfigDir: string | null;
  readonly codexHomeDir: string;
  readonly codexConfigPath: string;
  readonly opencodeConfigDir: string;
  readonly opencodeConfigPath: string;
  readonly piAgentDir: string;
  readonly piMcpConfigPath: string;
  readonly piSessionPath: string;
  readonly sessionMcpToken: string;
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly mountedSkills: readonly MountedSkill[];
  readonly symlinkedAuthFiles: readonly SymlinkedAuthFile[];
  readonly skippedAuthFiles: readonly SkippedAuthFile[];
  readonly env: NodeJS.ProcessEnv;
}

export type MountedSandbox = MountedOverlay;

export type WorkspaceBaselineMode = 'git' | 'directory_snapshot' | 'none';

export type WorktreeEntryFingerprint =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'file';
      readonly size: number;
      readonly execMode: number;
      readonly sha256: string;
    }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'dir'; readonly nestedGitHead?: string | null }
  | { readonly kind: 'special' };

export interface GitStatusEntryFingerprint {
  readonly path: string;
  readonly origPath?: string;
  readonly xy: string;
  readonly indexMode?: string;
  readonly indexSha?: string;
  readonly worktree: WorktreeEntryFingerprint;
}

export interface WorkspaceBaseline {
  readonly mode: WorkspaceBaselineMode;
  readonly cwd: string | null;
  readonly realCwd: string | null;
  readonly gitTopLevel: string | null;
  readonly gitDir: string | null;
  readonly gitCommonDir: string | null;
  readonly headCommit: string | null;
  readonly headRef: string | null;
  readonly refsDigest: string | null;
  readonly gitStatusClean: boolean | null;
  readonly gitEntries: ReadonlyMap<string, GitStatusEntryFingerprint>;
  readonly gitMetadataHashes: ReadonlyMap<string, string>;
  readonly nestedGitEntries: ReadonlyMap<string, string>;
  readonly nestedGitScanTruncated: boolean;
  readonly nestedGitNonNodeModulesTruncated: boolean;
  readonly skipNestedGitScan?: boolean;
  readonly directoryEntries: ReadonlyMap<string, WorktreeEntryFingerprint>;
  readonly capturedAt: string;
}

export type AllowPathViolationReason =
  | 'outside_allow_paths'
  | 'read_only_violation'
  | 'git_metadata_protected'
  | 'symlink_escape';

export interface AllowPathViolation {
  readonly path: string;
  readonly reason: AllowPathViolationReason;
  readonly message: string;
  readonly symlinkTarget?: string;
}

export interface VerifyAllowPathsOptions {
  readonly readOnly?: boolean;
  readonly allowWholeWorkspace?: boolean;
  readonly skipNestedGitScan?: boolean;
  readonly requireGitRepo?: boolean;
  readonly maxSnapshotFiles?: number;
  readonly maxSnapshotDepth?: number;
  readonly maxNestedGitScanDirs?: number;
  readonly maxNestedGitScanEntries?: number;
  readonly maxNestedGitScanDepth?: number;
}

export interface CaptureBaselineOptions {
  readonly skipNestedGitScan?: boolean;
  readonly requireGitRepo?: boolean;
  readonly maxSnapshotFiles?: number;
  readonly maxSnapshotDepth?: number;
  readonly maxNestedGitScanDirs?: number;
  readonly maxNestedGitScanEntries?: number;
  readonly maxNestedGitScanDepth?: number;
}

export interface AllowPathsVerificationResult {
  readonly ok: boolean;
  readonly mode: WorkspaceBaselineMode;
  readonly gitStatusClean: boolean | null;
  readonly headChanged: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
  readonly violations: readonly AllowPathViolation[];
}

export interface SessionOverlayOptions {
  readonly statePaths: StatePaths;
  readonly daemonToken?: string;
  readonly userHomeDir?: string;
  readonly allowedSkillRoots?: readonly string[];
  readonly defaultRootKind?: SessionOverlayRootKind;
}

export type SandboxMounterOptions = SessionOverlayOptions;
