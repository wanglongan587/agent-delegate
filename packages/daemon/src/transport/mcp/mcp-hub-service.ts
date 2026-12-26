import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EntityIdSchema, NonEmptyStringSchema } from '@agent-delegate/contracts';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  executeInvokeMcpTool,
  executeSearchMcpTools,
  INVOKE_MCP_TOOL_SCHEMA,
  isPlainObjectRecord,
  isToolPermittedForMount,
  listPermittedToolsForMount,
  ON_DEMAND_INVOKE_TOOL_NAME,
  ON_DEMAND_SEARCH_TOOL_NAME,
  SEARCH_MCP_TOOLS_SCHEMA,
  toMcpProtocolError,
} from './mcp-hub-on-demand.js';
import {
  type McpHubAuthOutcome,
  type McpHubPoolLike,
  type McpHubRunTokenBinding,
  type McpHubRunTokenIssueInput,
  type McpHubServerRuntimeStatus,
  type McpHubServiceOptions,
  type McpHubToolMode,
  McpHubToolModeSchema,
  type McpPoolAcquireScope,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ScenarioMcpMount,
  ScenarioMcpMountSchema,
} from './types.js';

export const DELEGATE_RUN_TOKEN_HEADER = 'x-delegate-run-token';
const DEFAULT_MAX_REQUEST_BODY_SIZE = 1 * 1024 * 1024; // 1 MiB
const PRINTABLE_ASCII_TOKEN_REGEX = /^[\x21-\x7e]{1,512}$/;

function constantTimeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const hashMatch = crypto.timingSafeEqual(hashA, hashB);
  return hashMatch && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function buildJsonRpcErrorBody(code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  });
}

function writeNodeJsonError(
  res: ServerResponse,
  status: number,
  rpcCode: number,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const body = buildJsonRpcErrorBody(rpcCode, message);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  targetLower: string,
): string | null {
  const direct = headers[targetLower];
  if (typeof direct === 'string') {
    return direct;
  }
  if (Array.isArray(direct)) {
    return null;
  }

  let found: string | null = null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) {
      if (typeof value !== 'string' || found !== null) {
        return null;
      }
      found = value;
    }
  }
  return found;
}

export class McpHubService {
  private readonly pool: McpHubPoolLike;
  private readonly staticDaemonToken?: string;
  private readonly getDaemonTokenFn?: () => string | undefined;
  private readonly maxRequestBodySize: number;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly bindingsByToken = new Map<string, McpHubRunTokenBinding>();

  constructor(options: McpHubServiceOptions) {
    this.pool = options.pool;
    this.staticDaemonToken = options.daemonToken;
    this.getDaemonTokenFn = options.getDaemonToken;
    const bodyLimit = options.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
    if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0) {
      throw new Error('McpHubService maxRequestBodySize must be a positive safe integer.');
    }
    this.maxRequestBodySize = bodyLimit;
    this.serverName = options.serverName ?? 'agent-delegate-mcp-hub';
    this.serverVersion = options.serverVersion ?? '1.0.0';
  }

  private resolveDaemonToken(): string | undefined {
    const dynamicToken = this.getDaemonTokenFn?.();
    if (typeof dynamicToken === 'string' && dynamicToken.length > 0) {
      return dynamicToken;
    }
    return this.staticDaemonToken;
  }

  issueRunToken(input: McpHubRunTokenIssueInput): string {
    const validRunId = NonEmptyStringSchema.parse(input.runId);
    const validSessionId = NonEmptyStringSchema.parse(input.sessionId);
    const validToolMode = McpHubToolModeSchema.parse(input.toolMode ?? 'eager');
    const clonedMounts = input.mcpMounts.map((mount) =>
      ScenarioMcpMountSchema.parse({
        mcpServerId: mount.mcpServerId,
        name: mount.name,
        enabledTools: [...mount.enabledTools],
        ...(mount.allowedToolsMode !== undefined
          ? { allowedToolsMode: mount.allowedToolsMode }
          : {}),
      }),
    );

    const token = crypto.randomBytes(32).toString('hex');
    const binding: McpHubRunTokenBinding = {
      token,
      runId: validRunId,
      workspaceId: input.workspaceId ?? null,
      channelId: input.channelId ?? null,
      sessionId: validSessionId,
      worktreeId: input.worktreeId ?? null,
      scenarioProfileId: input.scenarioProfileId ?? null,
      mcpMounts: clonedMounts,
      toolMode: validToolMode,
      issuedAt: new Date().toISOString(),
      ...(input.onToolInvoked !== undefined ? { onToolInvoked: input.onToolInvoked } : {}),
    };

    this.bindingsByToken.set(token, binding);
    return token;
  }

  async revokeRunToken(runToken: string): Promise<boolean> {
    const binding = this.bindingsByToken.get(runToken);
    if (binding === undefined) {
      return false;
    }
    this.bindingsByToken.delete(runToken);

    await this.pool.reapSession(binding.sessionId);
    if (binding.worktreeId !== null && binding.worktreeId.length > 0) {
      await this.pool.reapWorktree(binding.worktreeId);
    }
    return true;
  }

  async revokeRunTokensByRunId(runId: string): Promise<number> {
    const matchingTokens: string[] = [];
    for (const [token, binding] of this.bindingsByToken.entries()) {
      if (binding.runId === runId) {
        matchingTokens.push(token);
      }
    }
    let revokedCount = 0;
    for (const token of matchingTokens) {
      if (await this.revokeRunToken(token)) {
        revokedCount += 1;
      }
    }
    return revokedCount;
  }

  listActiveRunTokens(): readonly string[] {
    return [...this.bindingsByToken.keys()];
  }

  getRunTokenBinding(runToken: string): McpHubRunTokenBinding | undefined {
    return this.bindingsByToken.get(runToken);
  }

  authenticateRequest(
    req:
      | Pick<IncomingMessage, 'headers'>
      | { readonly headers: Readonly<Record<string, string | string[] | undefined>> },
  ): McpHubAuthOutcome {
    const rawHeader = readHeaderCaseInsensitive(req.headers, DELEGATE_RUN_TOKEN_HEADER);
    if (rawHeader === null) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: missing or malformed X-Delegate-Run-Token header.',
      };
    }

    const presentedToken = rawHeader.trim();
    if (!PRINTABLE_ASCII_TOKEN_REGEX.test(presentedToken)) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: invalid X-Delegate-Run-Token header format.',
      };
    }

    const masterToken = this.resolveDaemonToken();
    if (masterToken !== undefined && constantTimeEqualStrings(presentedToken, masterToken)) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: master daemon token is not accepted on /api/mcp/hub.',
      };
    }

    let matchedBinding: McpHubRunTokenBinding | null = null;
    for (const candidate of this.bindingsByToken.values()) {
      if (constantTimeEqualStrings(presentedToken, candidate.token)) {
        matchedBinding = candidate;
      }
    }

    if (matchedBinding === null) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: unknown or revoked Delegate MCP Hub run token.',
      };
    }

    return { ok: true, binding: matchedBinding };
  }

  private getScopeForBinding(binding: McpHubRunTokenBinding): McpPoolAcquireScope {
    return {
      sessionId: binding.sessionId,
      ...(binding.worktreeId !== null && binding.worktreeId.length > 0
        ? { worktreeId: binding.worktreeId }
        : {}),
    };
  }

  private resolveMountForNamespacedTool(
    binding: McpHubRunTokenBinding,
    namespacedToolName: string,
  ): { readonly mount: ScenarioMcpMount; readonly toolName: string } | null {
    const sortedMounts = [...binding.mcpMounts].sort((a, b) => b.name.length - a.name.length);
    for (const mount of sortedMounts) {
      const prefix = `${mount.name}__`;
      if (namespacedToolName.startsWith(prefix)) {
        const toolName = namespacedToolName.slice(prefix.length);
        if (toolName.length > 0) {
          return { mount, toolName };
        }
      }
    }
    return null;
  }

  private emitToolInvoked(
    binding: McpHubRunTokenBinding,
    mount: ScenarioMcpMount,
    toolName: string,
  ): void {
    binding.onToolInvoked?.({
      runId: binding.runId,
      mcpServerId: mount.mcpServerId,
      serverName: mount.name,
      toolName,
      invokedAt: new Date().toISOString(),
    });
  }

  private createRequestMcpServer(binding: McpHubRunTokenBinding, toolMode: McpHubToolMode): Server {
    const server = new Server(
      { name: this.serverName, version: this.serverVersion },
      { capabilities: { tools: {} } },
    );

    const scope = this.getScopeForBinding(binding);

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (toolMode === 'on_demand') {
        return {
          tools: [SEARCH_MCP_TOOLS_SCHEMA, INVOKE_MCP_TOOL_SCHEMA],
        };
      }

      const exposedTools: Array<{
        name: string;
        title?: string;
        description?: string;
        inputSchema: McpToolDescriptor['inputSchema'];
        outputSchema?: McpToolDescriptor['outputSchema'];
        annotations?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      }> = [];

      for (const mount of binding.mcpMounts) {
        const permitted = await listPermittedToolsForMount(this.pool, mount, scope);
        for (const tool of permitted) {
          exposedTools.push({
            name: `${mount.name}__${tool.name}`,
            ...(tool.title !== undefined ? { title: tool.title } : {}),
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
            ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
          });
        }
      }

      return { tools: exposedTools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const requestedName = request.params.name;
      const rawArgs = request.params.arguments ?? {};

      if (toolMode === 'on_demand') {
        if (requestedName === ON_DEMAND_SEARCH_TOOL_NAME) {
          return await executeSearchMcpTools({
            pool: this.pool,
            binding,
            scope,
            rawArgs,
          });
        }
        if (requestedName === ON_DEMAND_INVOKE_TOOL_NAME) {
          return await executeInvokeMcpTool({
            pool: this.pool,
            binding,
            scope,
            rawArgs,
            onToolInvoked: (mount, toolName) => this.emitToolInvoked(binding, mount, toolName),
          });
        }
        throw new McpError(
          ErrorCode.InvalidParams,
          `Tool "${requestedName}" is not exposed in on_demand mode; use "${ON_DEMAND_SEARCH_TOOL_NAME}" and "${ON_DEMAND_INVOKE_TOOL_NAME}".`,
        );
      }

      const resolved = this.resolveMountForNamespacedTool(binding, requestedName);
      if (resolved === null) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Tool "${requestedName}" is not mounted or permitted by scenario policy.`,
        );
      }

      const { mount, toolName } = resolved;
      if (!isToolPermittedForMount(mount, toolName)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Tool "${toolName}" on server "${mount.name}" is not permitted by scenario policy.`,
        );
      }

      if (!isPlainObjectRecord(rawArgs)) {
        throw new McpError(ErrorCode.InvalidParams, 'Tool arguments must be a JSON object.');
      }

      let result: McpToolCallResult;
      try {
        result = await this.pool.callServerTool(mount.mcpServerId, toolName, rawArgs, scope);
      } catch (err) {
        throw toMcpProtocolError(err);
      }

      if (result.isError !== true) {
        this.emitToolInvoked(binding, mount, toolName);
      }
      return {
        content: result.content,
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent }
          : {}),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        ...(result._meta !== undefined ? { _meta: result._meta } : {}),
      };
    });

    return server;
  }

  async handleHttpRequest(
    req: IncomingMessage & { auth?: AuthInfo },
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const authResult = this.authenticateRequest(req);
    if (!authResult.ok) {
      writeNodeJsonError(res, authResult.status, -32001, authResult.message);
      return;
    }

    const binding = authResult.binding;

    let parsedToolsQuery: McpHubToolMode | undefined;
    try {
      const requestUrl = new URL(req.url ?? '/api/mcp/hub', 'http://127.0.0.1');
      const rawTools = requestUrl.searchParams.get('tools');
      if (rawTools !== null) {
        const toolsCheck = McpHubToolModeSchema.safeParse(rawTools);
        if (!toolsCheck.success) {
          writeNodeJsonError(
            res,
            400,
            ErrorCode.InvalidParams,
            `Invalid "tools" query parameter: ${rawTools}. Expected "eager" or "on_demand".`,
          );
          return;
        }
        parsedToolsQuery = toolsCheck.data;
      }

      const rawScenarioId = requestUrl.searchParams.get('scenarioId');
      if (rawScenarioId !== null) {
        const scenarioCheck = EntityIdSchema.safeParse(rawScenarioId);
        if (!scenarioCheck.success) {
          writeNodeJsonError(
            res,
            400,
            ErrorCode.InvalidParams,
            'Invalid "scenarioId" query parameter.',
          );
          return;
        }
        if (
          binding.scenarioProfileId !== null &&
          scenarioCheck.data !== binding.scenarioProfileId
        ) {
          writeNodeJsonError(
            res,
            401,
            -32001,
            'Unauthorized: run token does not match requested scenarioId.',
          );
          return;
        }
      }
    } catch {
      writeNodeJsonError(res, 400, ErrorCode.InvalidParams, 'Malformed request URL.');
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      writeNodeJsonError(
        res,
        405,
        ErrorCode.ConnectionClosed,
        'Method Not Allowed: stateless /api/mcp/hub endpoint does not expose GET SSE stream.',
        { Allow: 'POST, DELETE' },
      );
      return;
    }
    if (method === 'DELETE') {
      const okBody = JSON.stringify({ ok: true });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(okBody, 'utf8'),
      });
      res.end(okBody);
      return;
    }
    if (method !== 'POST') {
      writeNodeJsonError(res, 405, ErrorCode.ConnectionClosed, `Method Not Allowed: ${method}.`, {
        Allow: 'POST, DELETE',
      });
      return;
    }

    const effectiveToolMode: McpHubToolMode = parsedToolsQuery ?? binding.toolMode;
    const mcpServer = this.createRequestMcpServer(binding, effectiveToolMode);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    req.auth = {
      token: '[redacted]',
      clientId: binding.runId,
      scopes: [],
    };

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        writeNodeJsonError(
          res,
          400,
          ErrorCode.ParseError,
          'Bad Request: failed to process MCP JSON-RPC request.',
        );
      }
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  }

  async reapSession(sessionId: string): Promise<void> {
    await this.pool.reapSession(sessionId);
  }

  async reapWorktree(worktreeId: string): Promise<void> {
    await this.pool.reapWorktree(worktreeId);
  }

  getServerStatuses(): McpHubServerRuntimeStatus[] {
    return this.pool.getServerStatuses();
  }

  async closeAll(): Promise<void> {
    this.bindingsByToken.clear();
    await this.pool.closeAll();
  }
}
