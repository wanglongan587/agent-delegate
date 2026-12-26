import type {
  AdapterId,
  AgentDomain,
  AgentStance,
  McpServerRef,
  ReasoningEffort,
  RoleExecutionTarget,
  RolePermissionMode,
  SkillTemplateFile,
  TrustMode,
  WorkspaceKind,
  WorkspaceMemorySyncDirection,
} from '@agent-delegate/contracts';

export interface CreateWorkspaceInput {
  readonly name?: string;
  readonly path?: string;
  readonly kind?: WorkspaceKind;
  readonly repoPath?: string | null;
  readonly defaultBranch?: string | null;
  readonly defaultTrustMode?: TrustMode;
  readonly worktreeInitHook?: string | null;
  readonly worktreeInclude?: readonly string[];
  readonly linkedRepoDocPaths?: readonly string[];
}

export interface SyncWorkspaceMemoryInput {
  readonly direction: WorkspaceMemorySyncDirection;
  readonly repoDocPath?: string;
  readonly linkPath?: boolean;
}

export interface CreateRosterAgentInput {
  readonly displayName: string;
  readonly avatar?: string | null;
  readonly monogram?: string | null;
  readonly domain?: AgentDomain;
  readonly canDelegate?: boolean;
  readonly specialtySummary?: string;
  readonly permissionMode?: RolePermissionMode;
  readonly executionTarget?: RoleExecutionTarget;
  readonly adapterId: AdapterId;
  readonly model?: string | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly personaPrompt?: string;
  readonly skillIds?: readonly string[];
  readonly mcpRefs?: readonly McpServerRef[];
  readonly defaultTrustMode?: TrustMode;
  readonly defaultStance?: AgentStance;
  readonly memoMarkdown?: string;
  readonly enabled?: boolean;
}

export interface CreateSkillInput {
  readonly name: string;
  readonly description?: string;
  readonly contentMarkdown: string;
  readonly templates?: readonly SkillTemplateFile[];
}

export interface ImportLocalSkillItemInput {
  readonly sourcePath: string;
  readonly name?: string;
  readonly overwrite?: boolean;
}

export interface ImportLocalSkillsInput {
  readonly items: readonly ImportLocalSkillItemInput[];
}

export interface InitPresetsInput {
  readonly forceRefreshAdapters?: boolean;
  readonly rebindDisabledPresets?: boolean;
}

export interface DaemonShutdownResponse {
  readonly ok: true;
  readonly shuttingDown: true;
  readonly pid: number;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly getToken: () => string | null;
  readonly onUnauthorized?: () => void;
  readonly fetchImpl?: FetchLike;
}
