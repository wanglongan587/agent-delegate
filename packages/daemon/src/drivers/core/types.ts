import {
  type AdapterDoctorStatus,
  type AdapterId,
  AdapterIdSchema,
  type AllowedImageMimeType,
  type CanonicalAgentEvent,
  type DriverCapabilities,
  type McpSessionRole,
  type PermissionDecision,
  type ReasoningEffort,
  type TrustMode,
  type TurnFailureReason,
} from '@agent-delegate/contracts';

export const ADAPTER_BIN_ENV_VARS: Readonly<Record<AdapterId, string>> = {
  'claude-code': 'AGENT_DELEGATE_CLAUDE_BIN',
  codex: 'AGENT_DELEGATE_CODEX_BIN',
  opencode: 'AGENT_DELEGATE_OPENCODE_BIN',
  pi: 'AGENT_DELEGATE_PI_BIN',
  antigravity: 'AGENT_DELEGATE_ANTIGRAVITY_BIN',
} as const;

export const DEFAULT_ADAPTER_BINARIES: Readonly<Record<AdapterId, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'agy',
} as const;

export type DriverRegistryErrorCode =
  | 'DUPLICATE_DRIVER'
  | 'DRIVER_NOT_FOUND'
  | 'INVALID_BINARY_OVERRIDE';

export class DriverRegistryError extends Error {
  readonly code: DriverRegistryErrorCode;
  readonly adapterId?: AdapterId;

  constructor(
    code: DriverRegistryErrorCode,
    message: string,
    options?: { adapterId?: AdapterId; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DriverRegistryError';
    this.code = code;
    if (options?.adapterId !== undefined) {
      this.adapterId = options.adapterId;
    }
  }
}

export class DriverNotFoundError extends DriverRegistryError {
  constructor(adapterId: AdapterId) {
    super('DRIVER_NOT_FOUND', `No AgentDriver registered for adapter "${adapterId}".`, {
      adapterId,
    });
    this.name = 'DriverNotFoundError';
  }
}

export class InvalidSessionIdError extends Error {
  readonly code = 'INVALID_SESSION_ID' as const;
  readonly field: 'sessionId' | 'nativeSessionId' | 'cliFlag';

  constructor(
    field: 'sessionId' | 'nativeSessionId' | 'cliFlag',
    message: string,
  ) {
    super(message);
    this.name = 'InvalidSessionIdError';
    this.field = field;
  }
}

export type McpAuthConfigErrorCode =
  | 'MASTER_TOKEN_FORBIDDEN'
  | 'DUPLICATE_SESSION_TOKEN'
  | 'INVALID_SESSION_TOKEN'
  | 'INVALID_SESSION_CONFIG';

export class McpAuthConfigError extends Error {
  readonly code: McpAuthConfigErrorCode;

  constructor(code: McpAuthConfigErrorCode, message: string) {
    super(message);
    this.name = 'McpAuthConfigError';
    this.code = code;
  }
}

export class SteerFallbackError extends Error {
  readonly code = 'STEER_UNSUPPORTED_FALLBACK' as const;

  constructor(
    message = 'Native mid-flight steer unsupported; falling back to abort-and-resume.',
    options?: { readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SteerFallbackError';
  }
}

export interface ResolvedAdapterBinary {
  readonly binary: string;
  readonly source: 'option' | 'env' | 'default';
}

/**
 * Resolves the executable path/name for an adapter with strict precedence:
 * 1. Explicit `opts.binaryPath`
 * 2. Environment override (`AGENT_DELEGATE_*_BIN`)
 * 3. Default CLI name (`claude`, `codex`, `opencode`, `pi`, `agy`)
 */
export function resolveAdapterBinary(
  adapterId: AdapterId,
  opts?: { readonly binaryPath?: string; readonly env?: NodeJS.ProcessEnv },
): ResolvedAdapterBinary {
  const validAdapterId = AdapterIdSchema.parse(adapterId);

  if (opts?.binaryPath !== undefined) {
    const trimmed = opts.binaryPath.trim();
    if (trimmed.length === 0 || opts.binaryPath.includes('\0')) {
      throw new DriverRegistryError(
        'INVALID_BINARY_OVERRIDE',
        `Invalid binaryPath override for adapter "${validAdapterId}".`,
        { adapterId: validAdapterId },
      );
    }
    return { binary: trimmed, source: 'option' };
  }

  const env = opts?.env ?? process.env;
  const envVarName = ADAPTER_BIN_ENV_VARS[validAdapterId];
  const envValue = env[envVarName];
  if (envValue !== undefined) {
    if (envValue.includes('\0')) {
      throw new DriverRegistryError(
        'INVALID_BINARY_OVERRIDE',
        `${envVarName} must not contain NUL bytes.`,
        { adapterId: validAdapterId },
      );
    }
    const trimmed = envValue.trim();
    if (trimmed.length > 0) {
      return { binary: trimmed, source: 'env' };
    }
  }

  return { binary: DEFAULT_ADAPTER_BINARIES[validAdapterId], source: 'default' };
}

export interface DriverProbeOptions {
  /** Explicit binary path override (takes precedence over `AGENT_DELEGATE_*_BIN` and `PATH`). */
  readonly binaryPath?: string;
  /** Environment snapshot used for `AGENT_DELEGATE_*_BIN`, `PATH`, and auth lookups. */
  readonly env?: NodeJS.ProcessEnv;
  /** Max probe duration in ms (default e.g. `10_000`). */
  readonly timeoutMs?: number;
  /** Whether to query live rate-limit / quota endpoints (e.g. Codex `account/rateLimits/read`). */
  readonly includeQuota?: boolean;
  /** Working directory for probe subprocesses (defaults to `os.tmpdir()`). */
  readonly cwd?: string;
  /** Optional home directory override for deterministic auth-file discovery in tests. */
  readonly userHomeDir?: string;
}

export interface DriverImageAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: AllowedImageMimeType;
  readonly filePath: string;
  readonly sizeBytes: number;
}

export interface DriverTurnRequest {
  /** Unique daemon run identifier (`EntityIdSchema`). Generated by caller/orchestrator. */
  readonly runId: string;
  /** Daemon session identifier (`SafeSessionIdSchema`; never starts with `-`). */
  readonly sessionId: string;
  /** User / orchestrator prompt text for this turn. */
  readonly prompt: string;
  /** Optional validated local image attachments for multimodal turns. */
  readonly images?: readonly DriverImageAttachment[];
  /** Target workspace/worktree directory (required when `workspaceBound !== false`). */
  readonly cwd?: string;
  /** Optional native CLI session/thread ID to resume (validated by `assertSafeNativeSessionId`). */
  readonly resumeNativeSessionId?: string;
  /** When true alongside `resumeNativeSessionId`, requests a non-destructive session fork if supported. */
  readonly forkSession?: boolean;
  /** Trust policy tier (defaults to `'sandbox_smart'`). */
  readonly trustMode?: TrustMode;
  /** Read-only enforcement (e.g. GroupRoom or `--read-only`). Defaults to `false`. */
  readonly readOnly?: boolean;
  /** Whether a workspace repo/dir is bound (`false` in repo-less spaces / `--no-workspace`). Defaults to `true`. */
  readonly workspaceBound?: boolean;
  /** Hard toolless mode (L1 Warm Router / `--no-tools`). Defaults to `false`. */
  readonly disableAllTools?: boolean;
  /** Validated repo-relative write-allowed paths (`RelativeAllowPathSchema`). Empty => whole `cwd` only when `allowWholeWorkspace === true`. */
  readonly allowPaths?: readonly string[];
  /** Explicitly permits modifying any non-`.git` workspace path when `allowPaths` is empty and `readOnly !== true`. Defaults to `false`. */
  readonly allowWholeWorkspace?: boolean;
  /** Skips recursive workspace/nested-`.git` safety scans on whole-workspace turns. */
  readonly skipNestedGitScan?: boolean;
  /** Session-authorized MCP tool names allowed even in `readOnly` mode (e.g. Planner MCP tools). */
  readonly allowedMcpTools?: readonly string[];
  /** Optional model identifier (e.g. `claude-sonnet-4-5`, `openai/gpt-5`, `anthropic/claude-sonnet`). */
  readonly model?: string;
  /** Optional reasoning effort override passed to adapter CLI/RPC flags when supported. */
  readonly reasoningEffort?: ReasoningEffort;
  /** Persona + memory system prompt injected exclusively via external sandbox / CLI flag. */
  readonly systemPrompt?: string;
  /** Validated `SKILL.md` directory paths to symlink into sandbox. */
  readonly skillPaths?: readonly string[];
  /** Optional timeout in milliseconds for the turn. */
  readonly timeoutMs?: number;
  /** Optional binary path override (defaults to `AGENT_DELEGATE_*_BIN` -> default CLI name). */
  readonly binaryPath?: string;
  /** Optional pre-mounted sandbox directory / MCP config / sanitized env (when mounted by caller). */
  readonly sandboxDir?: string;
  readonly mcpConfigPath?: string;
  readonly mcpEndpointUrl?: string;
  readonly sessionMcpToken?: string;
  readonly mcpSessionRole?: McpSessionRole;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional relational provenance IDs propagated to `permission_requests` / `events_log`. */
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  /**
   * Whether this turn may acquire/retain a warm process in the driver's persistent session pool
   * (when the driver was constructed with `persistentSessionPool: true`). Defaults to `true`;
   * callers pass `false` for ephemeral one-shot runs without an explicit reusable `sessionId`.
   */
  readonly persistentSession?: boolean;
  /** Optional abort signal cancelling the turn cleanly. */
  readonly signal?: AbortSignal;
  /**
   * Pi only: invoked after the driver obtained the exclusive per-session slot and BEFORE it captures its
   * own workspace baseline, so the orchestrator can re-capture its baseline after a queued predecessor.
   */
  readonly onSessionSlotAcquired?: () => Promise<void>;
  /**
   * Pi only: the per-session slot is held until this promise settles (or a generous cap elapses) so
   * the orchestrator's post-turn audit completes before the next turn of the same session starts.
   */
  readonly sessionSlotReleaseGate?: Promise<void>;
}

export interface DriverTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
}

export type DriverTurnTerminalStatus = 'completed' | 'failed' | 'aborted' | 'timed_out';

export type DriverExecutionMode = 'json-legacy' | 'rpc-hook';

export interface DriverTurnResult {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverTurnTerminalStatus;
  readonly nativeSessionId: string | null;
  readonly processRunId: string | null;
  readonly logPath: string | null;
  readonly stderrPath: string | null;
  readonly text: string;
  readonly stopReason?: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly failureReason?: TurnFailureReason;
  readonly errorMessage?: string;
  readonly usage?: DriverTurnUsage;
  /** Populated when post-turn `verifyAllowPaths` detects out-of-scope edits. */
  readonly outOfScopePaths?: readonly string[];
  /** How the turn actually ran (Pi): JSON legacy (no pre-execution approval) or RPC + approval hook. */
  readonly executionMode?: DriverExecutionMode;
  /** Human-readable reason when the turn ran in a degraded mode (e.g. explicit legacy compat switch). */
  readonly executionDiagnostic?: string;
  /** Driver-detected policy failure that must be surfaced on the run (RPC approval pipeline). */
  readonly policyFailureKind?: 'permission_denied' | 'ungated_tool_execution';
}

export interface DriverTurnHandle {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly events: AsyncIterable<CanonicalAgentEvent>;
  readonly result: Promise<DriverTurnResult>;
  abort(): Promise<void>;
  steer?(prompt: string): Promise<void>;
}

export interface AgentDriver {
  readonly adapterId: AdapterId;
  readonly capabilities: Readonly<DriverCapabilities>;
  /**
   * Optional: true when `startTurn` invokes `req.onSessionSlotAcquired` after acquiring its
   * exclusive session slot (Pi per-`sessionPath` serialization), so `DriverRunService` defers
   * `onBeforeWritableTurn` until any queued predecessor's audit and `onAfterWritableTurn` finish.
   */
  readonly supportsSessionSlotAcquired?: boolean;
  probe(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus>;
  startTurn(req: DriverTurnRequest): DriverTurnHandle;
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void>;
  disposeSession(sessionId: string): Promise<void>;
  disposeAll?(): Promise<void>;
  /** Optional: true only while `requestId` is a live, still-answerable approval dialog (Pi RPC). */
  isPermissionRequestLive?(requestId: string): boolean;
}
