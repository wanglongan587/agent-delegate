import type {
  AdapterId,
  McpServerRef,
  McpSessionRole,
  TrustMode,
} from '@agent-delegate/contracts';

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
