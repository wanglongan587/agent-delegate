import type {
  AdapterId,
  CanonicalAgentEvent,
  McpSessionRole,
  TrustMode,
} from '@agent-delegate/contracts';

interface TextLineSink {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  write(chunk: string): unknown;
}

/**
 * Writes one line + `\n` to a text stream sink (`process.stderr`). Best-effort: a destroyed/ended
 * stream or a write error must never turn an error handler into a secondary crash.
 */
export function writeStderrLine(stderr: TextLineSink, line: string): boolean {
  if (stderr.destroyed === true || stderr.writableEnded === true) {
    return false;
  }
  try {
    stderr.write(`${line}\n`);
    return true;
  } catch {
    return false;
  }
}

export interface PublishEventPortInput {
  readonly event_type: string;
  readonly workspace_id?: string | null;
  readonly channel_id?: string | null;
  readonly run_id?: string | null;
  readonly payload: unknown;
  readonly created_at?: string;
}

export interface EventBusPort {
  publish(input: PublishEventPortInput): unknown;
  publishCanonicalAgentEvent(
    event: CanonicalAgentEvent,
    options?: {
      readonly workspace_id?: string | null;
      readonly channel_id?: string | null;
    },
  ): unknown;
}

export interface McpTrustContextPortInput {
  readonly cwd?: string;
  readonly trustMode?: TrustMode;
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly interactiveApproval?: boolean;
  readonly allowPaths?: readonly string[];
  readonly allowedMcpTools?: readonly string[];
}

export interface McpSessionRegistrationPortInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly token: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: McpTrustContextPortInput;
}

export interface McpSessionRunUpdatePortInput {
  readonly runId?: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: McpTrustContextPortInput;
}

export interface RegisteredMcpSessionPortSummary {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly mcpSessionRole: McpSessionRole;
}

export interface McpSessionServerPort {
  getSession(sessionId: string): RegisteredMcpSessionPortSummary | undefined;
  hasSession(sessionId: string): boolean;
  registerSession(config: McpSessionRegistrationPortInput): void;
  updateSessionRun(sessionId: string, update: McpSessionRunUpdatePortInput): boolean;
  revokeSession(sessionId: string, reason?: string): boolean;
}
