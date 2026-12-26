import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { ManagedStdioClientTransport, McpPoolError } from './mcp-stdio-transport.js';
import type {
  McpAssetServer,
  McpPoolAcquireScope,
  McpPoolExecFileFn,
  McpPoolKillFn,
  McpToolCallResult,
  McpToolContentBlock,
  McpToolDescriptor,
  McpToolInputSchema,
} from './types.js';

export interface PoolEntry {
  readonly poolKey: string;
  readonly server: McpAssetServer;
  readonly lifecycle: 'stateless' | 'session_scoped';
  readonly envHash: string;
  readonly sessionId: string | null;
  readonly worktreeId: string | null;
  readonly client: Client;
  readonly transport: Transport;
  readonly stdioTransport: ManagedStdioClientTransport | null;
  createdAt: number;
  lastUsedAt: number;
  inUseCount: number;
  dead: boolean;
  closing: boolean;
  closePromise: Promise<void> | null;
  cachedTools: McpToolDescriptor[] | null;
  toolsCachedAt: number;
}

export interface ServerRuntimeRecord {
  serverId: string;
  name: string;
  lastUsedAt: string | null;
  lastError: string | null;
}

export function normalizeMcpInputSchema(raw: unknown): McpToolInputSchema {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    return {
      ...rec,
      type: 'object',
    } as McpToolInputSchema;
  }
  return { type: 'object', properties: {} };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeMcpCallToolResult(
  raw: Awaited<ReturnType<Client['callTool']>>,
): McpToolCallResult {
  if ('content' in raw && Array.isArray(raw.content)) {
    const out: McpToolCallResult = {
      content: raw.content as McpToolContentBlock[],
      ...(isPlainRecord(raw.structuredContent) ? { structuredContent: raw.structuredContent } : {}),
      ...(typeof raw.isError === 'boolean' ? { isError: raw.isError } : {}),
      ...(isPlainRecord(raw._meta) ? { _meta: raw._meta } : {}),
    };
    return out;
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify('toolResult' in raw ? raw.toolResult : raw),
      },
    ],
  };
}

export function isMcpConnectionCrashError(err: unknown, entry: PoolEntry): boolean {
  if (entry.dead) {
    return true;
  }
  if (err instanceof McpPoolError && err.code === ErrorCode.ConnectionClosed) {
    return true;
  }
  if (err instanceof McpError) {
    return err.code === ErrorCode.ConnectionClosed;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('connection closed') ||
      msg.includes('not connected') ||
      msg.includes('epipe') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('destroyed') ||
      msg.includes('eof') ||
      msg.includes('streamable http error')
    );
  }
  return false;
}

export function computeMcpConfigHash(
  server: McpAssetServer,
  baseEnv: NodeJS.ProcessEnv,
  stdioEnv?: Record<string, string>,
): string {
  const hashInput = {
    transport: server.transport,
    command: server.command,
    args: server.args,
    url: server.url,
    lifecycle: server.lifecycle,
    envKeys: [...server.envKeys].sort(),
    resolvedEnv: stdioEnv
      ? server.envKeys
          .slice()
          .sort()
          .map((k) => [k, stdioEnv[k] ?? null])
      : [],
    bearerTokenEnvVar: server.bearerTokenEnvVar,
    bearerHash:
      server.bearerTokenEnvVar && baseEnv[server.bearerTokenEnvVar]
        ? crypto
            .createHash('sha256')
            .update(baseEnv[server.bearerTokenEnvVar]!, 'utf8')
            .digest('hex')
        : null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(hashInput)).digest('hex').slice(0, 16);
}

export function buildMcpPoolKey(
  server: McpAssetServer,
  envHash: string,
  scope?: McpPoolAcquireScope,
): { poolKey: string; sessionId: string | null; worktreeId: string | null } {
  if (server.lifecycle === 'session_scoped') {
    const sessionId = scope?.sessionId?.trim() || null;
    const worktreeId = scope?.worktreeId?.trim() || null;
    const scopeIdentifier = worktreeId ?? sessionId;
    if (!scopeIdentifier) {
      throw new McpPoolError(
        ErrorCode.InvalidParams,
        `Session-scoped MCP server "${server.name}" requires sessionId or worktreeId.`,
      );
    }
    return {
      poolKey: `session:${server.id}:${scopeIdentifier}`,
      sessionId,
      worktreeId,
    };
  }

  return {
    poolKey: `stateless:${server.id}:${envHash}`,
    sessionId: null,
    worktreeId: null,
  };
}

export async function closeMcpPoolEntry(entry: PoolEntry): Promise<void> {
  if (entry.closePromise !== null) {
    return entry.closePromise;
  }
  entry.closing = true;
  entry.cachedTools = null;
  entry.closePromise = (async () => {
    try {
      await entry.client.close();
    } catch {
      // Ignore client close errors.
    }
    try {
      await entry.transport.close();
    } catch {
      // Ignore transport close errors.
    }
  })();
  return entry.closePromise;
}

export async function connectMcpPoolEntry(params: {
  readonly server: McpAssetServer;
  readonly poolKey: string;
  readonly envHash: string;
  readonly sessionId: string | null;
  readonly worktreeId: string | null;
  readonly stdioEnv: Record<string, string>;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly stopGraceMs: number;
  readonly platform: NodeJS.Platform;
  readonly execFileFn: McpPoolExecFileFn;
  readonly killFn: McpPoolKillFn;
  readonly clientInfo: { readonly name: string; readonly version: string };
  readonly requestTimeoutMs: number;
  readonly recordRuntimeError: (errorMessage: string) => void;
  readonly onUnexpectedClose: (entry: PoolEntry, reason: string) => void;
}): Promise<PoolEntry> {
  const { server } = params;
  let transport: Transport;
  let stdioTransport: ManagedStdioClientTransport | null = null;

  if (server.transport === 'stdio') {
    if (!server.command || server.command.trim().length === 0) {
      throw new McpPoolError(
        ErrorCode.InvalidParams,
        `Stdio MCP server "${server.name}" is missing command.`,
      );
    }
    stdioTransport = new ManagedStdioClientTransport({
      command: server.command,
      args: server.args,
      env: params.stdioEnv,
      stopGraceMs: params.stopGraceMs,
      platform: params.platform,
      execFileFn: params.execFileFn,
      killFn: params.killFn,
    });
    transport = stdioTransport;
  } else {
    if (!server.url || server.url.trim().length === 0) {
      throw new McpPoolError(
        ErrorCode.InvalidParams,
        `Streamable HTTP MCP server "${server.name}" is missing url.`,
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(server.url);
    } catch {
      throw new McpPoolError(
        ErrorCode.InvalidParams,
        `Invalid URL for MCP server "${server.name}": ${server.url}`,
      );
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new McpPoolError(
        ErrorCode.InvalidParams,
        `Unsupported URL protocol for MCP server "${server.name}": ${parsedUrl.protocol}`,
      );
    }
    const headers: Record<string, string> = {};
    if (server.bearerTokenEnvVar) {
      const bearerSecret = params.baseEnv[server.bearerTokenEnvVar];
      if (typeof bearerSecret === 'string' && bearerSecret.length > 0) {
        headers['Authorization'] = `Bearer ${bearerSecret}`;
      }
    }
    transport = new StreamableHTTPClientTransport(
      parsedUrl,
      Object.keys(headers).length > 0 ? { requestInit: { headers } } : undefined,
    );
  }

  const client = new Client(params.clientInfo, { capabilities: {} });
  const now = Date.now();
  const entry: PoolEntry = {
    poolKey: params.poolKey,
    server,
    lifecycle: server.lifecycle,
    envHash: params.envHash,
    sessionId: params.sessionId,
    worktreeId: params.worktreeId,
    client,
    transport,
    stdioTransport,
    createdAt: now,
    lastUsedAt: now,
    inUseCount: 0,
    dead: false,
    closing: false,
    closePromise: null,
    cachedTools: null,
    toolsCachedAt: 0,
  };

  try {
    await client.connect(transport, { timeout: params.requestTimeoutMs });
  } catch (err) {
    const detail = stdioTransport?.getExitSummary() ?? '';
    const message = err instanceof Error ? err.message : String(err);
    const fullError = detail ? `${message} (${detail})` : message;
    params.recordRuntimeError(fullError);
    await closeMcpPoolEntry(entry);
    throw new McpPoolError(
      ErrorCode.ConnectionClosed,
      `Failed to connect to MCP server "${server.name}": ${fullError}`,
    );
  }

  const prevOnClose = transport.onclose;
  transport.onclose = () => {
    prevOnClose?.();
    if (!entry.closing && !entry.dead) {
      const summary = stdioTransport?.getExitSummary() ?? '';
      const reason = summary
        ? `MCP server "${server.name}" exited unexpectedly (${summary}).`
        : `MCP server "${server.name}" connection closed unexpectedly.`;
      params.onUnexpectedClose(entry, reason);
    }
  };

  const prevOnError = transport.onerror;
  transport.onerror = (err) => {
    prevOnError?.(err);
    if (!entry.closing && !entry.dead) {
      params.recordRuntimeError(err.message);
    }
  };

  return entry;
}
