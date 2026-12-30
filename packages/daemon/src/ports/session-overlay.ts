import type { AdapterId, McpServerRef, McpSessionRole, TrustMode } from '@agent-delegate/contracts';
import type { AllowPathsVerifierLike } from '../domain/allow-paths/path-policy.js';
import type { SessionOverlayRootKind, StatePaths } from '../domain/paths/state-paths-policy.js';
import type { PromptBudgetReport } from '../domain/workspaces/prompt-budget-policy.js';

export type OverlaySkillInputPort =
  | string
  | {
      readonly sourcePath: string;
      readonly name?: string;
    };

export interface MountedSkillPort {
  readonly name: string;
  readonly sourceDir: string;
  readonly skillMdPath: string;
  readonly sandboxSkillDir: string;
  readonly sandboxSkillMdPath: string;
}

export interface SymlinkedAuthFilePort {
  readonly adapter: 'codex' | 'pi' | 'opencode';
  readonly relativeHomePath: string;
  readonly sourcePath: string;
  readonly symlinkPath: string;
}

export interface SkippedAuthFilePort {
  readonly adapter: 'codex' | 'pi' | 'opencode';
  readonly relativeHomePath: string;
  readonly sourcePath: string;
  readonly reason: 'missing' | 'not_applicable_for_adapter';
}

export interface OverlayMemoryBlockPort {
  readonly name: string;
  readonly contentMd: string;
  readonly title?: string;
}

export type OverlayMcpServerRefPort = McpServerRef & {
  readonly runToken?: string;
};

export interface MountOverlayInputPort {
  readonly sessionId: string;
  readonly rootKind?: SessionOverlayRootKind;
  readonly adapterId?: AdapterId;
  readonly cwd?: string;
  readonly systemPrompt?: string;
  readonly personaPrompt?: string;
  readonly workspaceId?: string;
  readonly workspaceMemory?: string;
  readonly workspaceMemoryPath?: string;
  readonly rosterAgentId?: string;
  readonly agentMemo?: string;
  readonly agentMemoPath?: string;
  readonly memoryBlocks?: readonly OverlayMemoryBlockPort[];
  readonly extraInstructions?: readonly string[];
  readonly skillPaths?: readonly OverlaySkillInputPort[];
  readonly allowedSkillRoots?: readonly string[];
  readonly mcpUrl?: string;
  readonly mcpServerName?: string;
  readonly mcpSessionRole?: McpSessionRole;
  readonly mcpRefs?: readonly OverlayMcpServerRefPort[];
  readonly mcpHubUrl?: string;
  readonly runToken?: string;
  readonly daemonMcpTransport?: 'streamable_http' | 'stdio';
  readonly sessionMcpToken?: string;
  readonly daemonToken?: string;
  readonly additionalSecretsToScrub?: readonly string[];
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
  readonly userHomeDir?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly softBudgetBytes?: number;
  readonly onDemandDocs?: readonly string[];
}

export interface MountedOverlayPort {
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
  readonly mountedSkills: readonly MountedSkillPort[];
  readonly mountedSkillPaths: readonly string[];
  readonly budgetReport: PromptBudgetReport;
  readonly symlinkedAuthFiles: readonly SymlinkedAuthFilePort[];
  readonly skippedAuthFiles: readonly SkippedAuthFilePort[];
  readonly env: NodeJS.ProcessEnv;
}

export type WorkspaceBaselineModePort = 'git' | 'directory_snapshot' | 'none';

export type WorktreeEntryFingerprintPort =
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

export interface GitStatusEntryFingerprintPort {
  readonly path: string;
  readonly origPath?: string;
  readonly xy: string;
  readonly indexMode?: string;
  readonly indexSha?: string;
  readonly worktree: WorktreeEntryFingerprintPort;
}

export interface WorkspaceBaselinePort {
  readonly mode: WorkspaceBaselineModePort;
  readonly cwd: string | null;
  readonly realCwd: string | null;
  readonly gitTopLevel: string | null;
  readonly gitDir: string | null;
  readonly gitCommonDir: string | null;
  readonly headCommit: string | null;
  readonly headRef: string | null;
  readonly refsDigest: string | null;
  readonly gitStatusClean: boolean | null;
  readonly gitEntries: ReadonlyMap<string, GitStatusEntryFingerprintPort>;
  readonly gitMetadataHashes: ReadonlyMap<string, string>;
  readonly nestedGitEntries: ReadonlyMap<string, string>;
  readonly nestedGitScanTruncated: boolean;
  readonly nestedGitNonNodeModulesTruncated: boolean;
  readonly skipNestedGitScan?: boolean;
  readonly directoryEntries: ReadonlyMap<string, WorktreeEntryFingerprintPort>;
  readonly capturedAt: string;
}

export type AllowPathViolationReasonPort =
  | 'outside_allow_paths'
  | 'read_only_violation'
  | 'git_metadata_protected'
  | 'symlink_escape'
  | 'readonly_path_locked';

export interface AllowPathViolationPort {
  readonly path: string;
  readonly reason: AllowPathViolationReasonPort;
  readonly message: string;
  readonly symlinkTarget?: string;
}

export interface VerifyAllowPathsOptionsPort {
  readonly readOnly?: boolean;
  readonly allowWholeWorkspace?: boolean;
  readonly readonlyPaths?: readonly string[];
  readonly skipNestedGitScan?: boolean;
  readonly requireGitRepo?: boolean;
  readonly maxSnapshotFiles?: number;
  readonly maxSnapshotDepth?: number;
  readonly maxNestedGitScanDirs?: number;
  readonly maxNestedGitScanEntries?: number;
  readonly maxNestedGitScanDepth?: number;
}

export interface CaptureBaselineOptionsPort {
  readonly skipNestedGitScan?: boolean;
  readonly requireGitRepo?: boolean;
  readonly maxSnapshotFiles?: number;
  readonly maxSnapshotDepth?: number;
  readonly maxNestedGitScanDirs?: number;
  readonly maxNestedGitScanEntries?: number;
  readonly maxNestedGitScanDepth?: number;
}

export interface AllowPathsVerificationResultPort {
  readonly ok: boolean;
  readonly mode: WorkspaceBaselineModePort;
  readonly gitStatusClean: boolean | null;
  readonly headChanged: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
  readonly violations: readonly AllowPathViolationPort[];
}

export interface SessionOverlayOptionsPort {
  readonly statePaths: StatePaths;
  readonly daemonToken?: string;
  readonly userHomeDir?: string;
  readonly allowedSkillRoots?: readonly string[];
  readonly defaultRootKind?: SessionOverlayRootKind;
}

export interface SessionOverlayFullPort {
  mountOverlay(input: MountOverlayInputPort): Promise<MountedOverlayPort>;
  disposeOverlay(sessionId: string, rootKind?: SessionOverlayRootKind): Promise<boolean>;
  cleanupStaleOverlays(
    activeSessionIds: ReadonlySet<string>,
    rootKind?: SessionOverlayRootKind,
  ): Promise<readonly string[]>;
  captureWorkspaceBaseline(
    cwd: string | null | undefined,
    opts?: CaptureBaselineOptionsPort,
  ): Promise<WorkspaceBaselinePort>;
  verifyAllowPaths(
    cwd: string | null | undefined,
    baseline: WorkspaceBaselinePort,
    allowPaths: readonly string[],
    opts?: VerifyAllowPathsOptionsPort,
  ): Promise<AllowPathsVerificationResultPort>;
  verifyPostTurnAllowPaths<TBaseline>(opts: {
    readonly cwd: string | null | undefined;
    readonly baseline: TBaseline;
    readonly allowPaths: readonly string[];
    readonly readonlyPaths?: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
    readonly verifier?: AllowPathsVerifierLike<TBaseline>;
  }): Promise<{
    readonly ok: boolean;
    readonly changedPaths: readonly string[];
    readonly outOfScopePaths: readonly string[];
  }>;
}
