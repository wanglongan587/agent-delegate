import {
  type AdapterDoctorStatus,
  type AdapterId,
  AdapterIdSchema,
  type AllowedImageMimeType,
  type CanonicalAgentEvent,
  type DriverCapabilities,
  type McpSessionRole,
  type PermissionDecision,
  type PermissionRequest,
  type PermissionRequestStatus,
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
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly includeQuota?: boolean;
  readonly cwd?: string;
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
  readonly runId: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly images?: readonly DriverImageAttachment[];
  readonly cwd?: string;
  readonly resumeNativeSessionId?: string;
  readonly forkSession?: boolean;
  readonly trustMode?: TrustMode;
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly allowPaths?: readonly string[];
  readonly allowWholeWorkspace?: boolean;
  readonly skipNestedGitScan?: boolean;
  /** Optional baseline pre-captured by DriverRunService to avoid redundant workspace scans. */
  readonly precomputedBaseline?: unknown;
  /** Lazy getter for baselines captured inside onSessionSlotAcquired (e.g. PiDriver). */
  readonly getPrecomputedBaseline?: () => unknown;
  readonly allowedMcpTools?: readonly string[];
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly systemPrompt?: string;
  readonly skillPaths?: readonly string[];
  readonly timeoutMs?: number;
  readonly binaryPath?: string;
  readonly sandboxDir?: string;
  readonly mcpConfigPath?: string;
  readonly mcpEndpointUrl?: string;
  readonly sessionMcpToken?: string;
  readonly mcpSessionRole?: McpSessionRole;
  readonly env?: NodeJS.ProcessEnv;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly persistentSession?: boolean;
  readonly signal?: AbortSignal;
  readonly onSessionSlotAcquired?: () => Promise<void>;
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
  readonly outOfScopePaths?: readonly string[];
  /** True when the driver already ran post-turn verifyAllowPaths against the turn baseline. */
  readonly allowPathsVerified?: boolean;
  readonly verifiedChangedPaths?: readonly string[];
  readonly executionMode?: DriverExecutionMode;
  readonly executionDiagnostic?: string;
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
  isPermissionRequestLive?(requestId: string): boolean;
}

export interface AgentDriverRegistryPort {
  get(adapterId: AdapterId): AgentDriver | undefined;
  list(): readonly AgentDriver[];
  disposeSession(sessionId: string): Promise<void>;
  probeAll?(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus[]>;
}

export interface ProbingDriverRegistryPort extends AgentDriverRegistryPort {
  has?(adapterId: AdapterId): boolean;
  require?(adapterId: AdapterId): AgentDriver;
  probeAll(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus[]>;
}

export interface DriverProcessSpawnInfo {
  readonly processRunId: string;
  readonly driverRunId?: string;
  readonly logPath: string;
  readonly stderrPath: string;
}

export type DriverProcessSpawnListener = (info: DriverProcessSpawnInfo) => void;

export interface PermissionListFilter {
  status?: PermissionRequestStatus;
  runId?: string;
  sessionId?: string;
  workspaceId?: string;
  channelId?: string;
  subtaskId?: string;
  limit?: number;
}

export type BrokerResolveResult =
  | {
      readonly status: 'resolved';
      readonly outcome: 'resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'already_resolved';
      readonly outcome: 'already_resolved';
      readonly request: PermissionRequest;
    }
  | {
      readonly status: 'not_found';
      readonly outcome: 'not_found';
      readonly request: null;
    };

export interface BrokerExpireResultPort {
  readonly request: PermissionRequest | null;
}

export interface PermissionBrokerPort {
  get(requestId: string): PermissionRequest | null;
  hasPending(requestId: string): boolean;
  resolve(requestId: string, decision: PermissionDecision, reason?: string): BrokerResolveResult;
  expire(requestId: string, reason?: string): BrokerExpireResultPort;
  expirePendingForRun(runId: string, reason?: string): unknown;
  list(filter?: PermissionListFilter): readonly PermissionRequest[];
  disposeAll(): void;
}

export const CLAUDE_CODE_KNOWN_MODELS: readonly string[] = [
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'claude-haiku-4-5',
];

export interface OpenCodeSplitModelVariant {
  readonly baseModel: string | undefined;
  readonly variant: string | undefined;
}

export function mapReasoningEffortToOpenCodeVariant(effort?: ReasoningEffort): string | undefined {
  switch (effort) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
      return 'high';
    case 'max':
    case 'ultra':
      return 'max';
    default:
      return undefined;
  }
}

export function splitOpenCodeModelVariant(
  model?: string,
  reasoningEffort?: ReasoningEffort,
): OpenCodeSplitModelVariant {
  let baseModel: string | undefined;
  let explicitVariant: string | undefined;
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      const hashIdx = trimmed.lastIndexOf('#');
      if (hashIdx > 0) {
        const prefix = trimmed.slice(0, hashIdx).trim();
        const suffix = trimmed.slice(hashIdx + 1).trim();
        baseModel = prefix.length > 0 ? prefix : undefined;
        if (suffix.length > 0) {
          explicitVariant = suffix;
        }
      } else {
        baseModel = trimmed;
      }
    }
  }
  const variant = explicitVariant ?? mapReasoningEffortToOpenCodeVariant(reasoningEffort);
  return { baseModel, variant };
}

function isPlainToolObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeToolTextBlock(block: unknown): string {
  if (typeof block === 'string') {
    return block;
  }
  if (isPlainToolObj(block) && typeof block['text'] === 'string') {
    return block['text'];
  }
  return '';
}

export function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (content === undefined || content === null) {
    return '';
  }
  if (Array.isArray(content)) {
    const parts = content.map(normalizeToolTextBlock).filter((s) => s.length > 0);
    if (parts.length === 0) {
      return JSON.stringify(content);
    }
    return parts.join('\n');
  }
  if (isPlainToolObj(content)) {
    const inner = content['content'];
    if (inner !== undefined) {
      return normalizeToolResultContent(inner);
    }
    return JSON.stringify(content);
  }
  return String(content);
}
