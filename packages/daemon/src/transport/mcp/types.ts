import { z } from 'zod/v4';
import { EntityIdSchema, NonEmptyStringSchema } from '@agent-delegate/contracts';

export const McpHubToolModeSchema = z.enum(['eager', 'on_demand']);
export type McpHubToolMode = z.infer<typeof McpHubToolModeSchema>;

export const ScenarioMcpMountSchema = z.object({
  mcpServerId: EntityIdSchema,
  name: NonEmptyStringSchema,
  enabledTools: z.array(NonEmptyStringSchema).default([]),
  allowedToolsMode: z.enum(['all', 'allowlist']).optional(),
});
export type ScenarioMcpMount = z.infer<typeof ScenarioMcpMountSchema>;

export interface McpAssetServer {
  readonly id: string;
  readonly name: string;
  readonly transport: 'stdio' | 'streamable_http';
  readonly command: string | null;
  readonly args: readonly string[];
  readonly url: string | null;
  readonly envKeys: readonly string[];
  readonly bearerTokenEnvVar: string | null;
  readonly lifecycle: 'stateless' | 'session_scoped';
  readonly scope: 'global' | 'workspace';
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface McpHubServerRuntimeStatus {
  readonly serverId: string;
  readonly name: string;
  readonly state: 'idle' | 'running' | 'error' | 'disabled';
  readonly activeInstances: number;
  readonly lastUsedAt: string | null;
  readonly lastError: string | null;
}

interface AssetsMcpServersRepoLike {
  findById(id: string): McpAssetServer | null;
  list(options?: { enabledOnly?: boolean }): McpAssetServer[];
}

export interface McpToolInputSchema {
  readonly type: 'object';
  readonly properties?: Record<string, unknown>;
  readonly required?: string[];
  readonly [key: string]: unknown;
}

export interface McpToolDescriptor {
  readonly serverId: string;
  readonly serverName: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: McpToolInputSchema;
  readonly outputSchema?: McpToolInputSchema;
  readonly annotations?: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

export type McpToolContentBlock =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly annotations?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    }
  | {
      readonly type: 'image';
      readonly data: string;
      readonly mimeType: string;
      readonly annotations?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    }
  | {
      readonly type: 'audio';
      readonly data: string;
      readonly mimeType: string;
      readonly annotations?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    }
  | {
      readonly type: 'resource';
      readonly resource:
        | { readonly uri: string; readonly text: string; readonly mimeType?: string }
        | { readonly uri: string; readonly blob: string; readonly mimeType?: string };
      readonly annotations?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    }
  | {
      readonly type: 'resource_link';
      readonly uri: string;
      readonly name: string;
      readonly description?: string;
      readonly mimeType?: string;
      readonly [key: string]: unknown;
    };

export interface McpToolCallResult {
  readonly content: McpToolContentBlock[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly _meta?: Record<string, unknown>;
}

export interface McpPoolAcquireScope {
  readonly sessionId?: string;
  readonly worktreeId?: string;
}

export type McpPoolExecFileFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number },
  callback: (err: Error | null) => void,
) => void;

export type McpPoolKillFn = (pid: number, signal: NodeJS.Signals) => void;

export interface McpPoolOptions {
  readonly serversRepo?: AssetsMcpServersRepoLike;
  readonly servers?: readonly McpAssetServer[];
  readonly resolveServer?: (
    serverId: string,
  ) => McpAssetServer | null | Promise<McpAssetServer | null>;
  readonly listServers?: () => readonly McpAssetServer[];
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly daemonToken?: string;
  readonly getDaemonToken?: () => string | undefined;
  readonly getInternalRunTokens?: () => readonly string[];
  readonly maxStatelessProcesses?: number;
  readonly idleTimeoutMs?: number;
  readonly gcIntervalMs?: number;
  readonly stopGraceMs?: number;
  readonly toolCacheTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly execFileFn?: McpPoolExecFileFn;
  readonly killFn?: McpPoolKillFn;
  readonly clientInfo?: { readonly name: string; readonly version: string };
}

export interface McpHubToolInvokedEvent {
  readonly runId: string;
  readonly mcpServerId: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly invokedAt: string;
}

export interface McpHubRunTokenIssueInput {
  readonly runId: string;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly sessionId: string;
  readonly worktreeId?: string | null;
  readonly scenarioProfileId?: string | null;
  readonly mcpMounts: readonly ScenarioMcpMount[];
  readonly toolMode?: McpHubToolMode;
  readonly onToolInvoked?: (event: McpHubToolInvokedEvent) => void;
}

export interface McpHubRunTokenBinding {
  readonly token: string;
  readonly runId: string;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly sessionId: string;
  readonly worktreeId: string | null;
  readonly scenarioProfileId: string | null;
  readonly mcpMounts: readonly ScenarioMcpMount[];
  readonly toolMode: McpHubToolMode;
  readonly issuedAt: string;
  readonly onToolInvoked?: (event: McpHubToolInvokedEvent) => void;
}

export type McpHubAuthOutcome =
  | { readonly ok: true; readonly binding: McpHubRunTokenBinding }
  | { readonly ok: false; readonly status: 401; readonly message: string };

export interface McpHubPoolLike {
  listServerTools(serverId: string, scope?: McpPoolAcquireScope): Promise<McpToolDescriptor[]>;
  callServerTool(
    serverId: string,
    toolName: string,
    args?: Record<string, unknown>,
    scope?: McpPoolAcquireScope,
  ): Promise<McpToolCallResult>;
  reapSession(sessionId: string): Promise<void>;
  reapWorktree(worktreeId: string): Promise<void>;
  getServerStatuses(): McpHubServerRuntimeStatus[];
  closeAll(): Promise<void>;
}

export interface McpHubServiceOptions {
  readonly pool: McpHubPoolLike;
  readonly daemonToken?: string;
  readonly getDaemonToken?: () => string | undefined;
  readonly maxRequestBodySize?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
}
