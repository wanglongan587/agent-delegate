import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
} from '@agent-delegate/contracts';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { McpPoolError } from './mcp-pool.js';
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

export const ON_DEMAND_SEARCH_TOOL_NAME = 'search_mcp_tools';
export const ON_DEMAND_INVOKE_TOOL_NAME = 'invoke_mcp_tool';

const SEARCH_MCP_TOOLS_SCHEMA = {
  name: ON_DEMAND_SEARCH_TOOL_NAME,
  title: 'Search MCP Tools',
  description:
    'Search permitted MCP tools across scenario-mounted servers by keyword and optional serverName.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string',
        description:
          'Search keywords to match against tool names, descriptions, and server names. Pass empty string to list all permitted tools.',
      },
      serverName: {
        type: 'string',
        description: 'Optional mounted MCP server name to filter results.',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

const INVOKE_MCP_TOOL_SCHEMA = {
  name: ON_DEMAND_INVOKE_TOOL_NAME,
  title: 'Invoke MCP Tool',
  description: 'Invoke a permitted MCP tool on a scenario-mounted server.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      serverName: {
        type: 'string',
        description: 'Mounted MCP server name.',
      },
      toolName: {
        type: 'string',
        description: 'Tool name on the target mounted server.',
      },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'Optional JSON object of arguments to pass to the upstream tool.',
      },
    },
    required: ['serverName', 'toolName'],
    additionalProperties: false,
  },
};

/**
 * Constant-time string comparison hiding length differences via SHA-256 + `crypto.timingSafeEqual`
 * on equal-length buffers.
 */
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

/**
 * Computes the permitted upstream tool allowlist for a scenario mount:
 * - `null` => all upstream tools on this server are permitted.
 * - `Set<string>` => ONLY tool names in the set are permitted (empty set = zero-tool quarantine).
 */
export function resolveAllowedToolSet(mount: ScenarioMcpMount): ReadonlySet<string> | null {
  if (mount.allowedToolsMode === 'allowlist') {
    return new Set(mount.enabledTools);
  }
  if (mount.allowedToolsMode === 'all') {
    return mount.enabledTools.length > 0 ? new Set(mount.enabledTools) : null;
  }
  // Legacy M0-M4 preset compatibility (`allowedToolsMode === undefined`):
  // empty `enabledTools` allows all tools; non-empty restricts strictly to `enabledTools`.
  return mount.enabledTools.length > 0 ? new Set(mount.enabledTools) : null;
}

export function isToolPermittedForMount(mount: ScenarioMcpMount, toolName: string): boolean {
  const allowed = resolveAllowedToolSet(mount);
  return allowed === null || allowed.has(toolName);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toMcpProtocolError(err: unknown): McpError {
  if (err instanceof McpError) {
    return err;
  }
  if (err instanceof McpPoolError) {
    return new McpError(err.code, err.message);
  }
  return new McpError(
    ErrorCode.InternalError,
    err instanceof Error ? err.message : String(err),
  );
}

/**
 * Serves Delegate's unified `/api/mcp/hub` Streamable HTTP MCP endpoint:
 * - Authenticates exclusively via `X-Delegate-Run-Token` using constant-time `crypto.timingSafeEqual`
 *   (never accepting the master `daemonToken`).
 * - Enforces per-run `ScenarioMcpMount` tool allowlists (including zero-tool quarantine when
 *   `allowedToolsMode === 'allowlist' && enabledTools.length === 0`) before touching upstream servers.
 * - Supports both `'eager'` (`<serverName>__<toolName>`) and `'on_demand'` (`search_mcp_tools` +
 *   `invoke_mcp_tool`) exposure modes via `?tools=on_demand|eager` or token default.
 * - Fires synchronous `onToolInvoked` audit callbacks on every completed non-error upstream `tools/call`.
 */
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
        ...(mount.allowedToolsMode !== undefined ? { allowedToolsMode: mount.allowedToolsMode } : {}),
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
    req: Pick<IncomingMessage, 'headers'> | { readonly headers: Readonly<Record<string, string | string[] | undefined>> },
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

    // Constant-time full scan across all active bindings (never short-circuit on first match).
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
    // Prefer longest matching mount name prefix in case a server name contains '__'.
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

  private async listPermittedToolsForMount(
    mount: ScenarioMcpMount,
    scope: McpPoolAcquireScope,
  ): Promise<McpToolDescriptor[]> {
    const allowedSet = resolveAllowedToolSet(mount);
    if (allowedSet !== null && allowedSet.size === 0) {
      // Zero-tool quarantine: never even touch upstream server.
      return [];
    }

    let upstreamTools: McpToolDescriptor[];
    try {
      upstreamTools = await this.pool.listServerTools(mount.mcpServerId, scope);
    } catch (err) {
      if (err instanceof McpPoolError && err.code === ErrorCode.ConnectionClosed) {
        throw toMcpProtocolError(err);
      }
      if (err instanceof McpPoolError && err.code === ErrorCode.InvalidParams) {
        // Server was disabled or deleted after token issuance: expose 0 tools cleanly.
        return [];
      }
      throw toMcpProtocolError(err);
    }

    if (allowedSet === null) {
      return upstreamTools;
    }
    return upstreamTools.filter((tool) => allowedSet.has(tool.name));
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

  private createRequestMcpServer(
    binding: McpHubRunTokenBinding,
    toolMode: McpHubToolMode,
  ): Server {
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
        const permitted = await this.listPermittedToolsForMount(mount, scope);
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
          return await this.handleSearchMcpTools(binding, scope, rawArgs);
        }
        if (requestedName === ON_DEMAND_INVOKE_TOOL_NAME) {
          return await this.handleInvokeMcpTool(binding, scope, rawArgs);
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

      if (!isPlainRecord(rawArgs)) {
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

  private async handleSearchMcpTools(
    binding: McpHubRunTokenBinding,
    scope: McpPoolAcquireScope,
    rawArgs: unknown,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>;
    structuredContent: Record<string, unknown>;
  }> {
    if (!isPlainRecord(rawArgs) || typeof rawArgs['query'] !== 'string') {
      throw new McpError(
        ErrorCode.InvalidParams,
        'search_mcp_tools requires a string "query" parameter.',
      );
    }
    const serverNameFilter = rawArgs['serverName'];
    if (
      serverNameFilter !== undefined &&
      (typeof serverNameFilter !== 'string' || serverNameFilter.trim().length === 0)
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'search_mcp_tools "serverName" must be a non-empty string when provided.',
      );
    }

    const queryTokens = rawArgs['query']
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    const trimmedServerFilter =
      typeof serverNameFilter === 'string' ? serverNameFilter.trim() : null;

    const matches: Array<{
      serverName: string;
      mcpServerId: string;
      toolName: string;
      description: string;
      inputSchema: McpToolDescriptor['inputSchema'];
    }> = [];

    for (const mount of binding.mcpMounts) {
      if (trimmedServerFilter !== null && mount.name !== trimmedServerFilter) {
        continue;
      }
      const permitted = await this.listPermittedToolsForMount(mount, scope);
      for (const tool of permitted) {
        const haystack = `${mount.name} ${tool.name} ${tool.description ?? ''}`.toLowerCase();
        const isMatch =
          queryTokens.length === 0 || queryTokens.every((token) => haystack.includes(token));
        if (isMatch) {
          matches.push({
            serverName: mount.name,
            mcpServerId: mount.mcpServerId,
            toolName: tool.name,
            description: tool.description ?? '',
            inputSchema: tool.inputSchema,
          });
        }
      }
    }

    const payload = { tools: matches };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  private async handleInvokeMcpTool(
    binding: McpHubRunTokenBinding,
    scope: McpPoolAcquireScope,
    rawArgs: unknown,
  ): Promise<{
    content: McpToolCallResult['content'];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    _meta?: Record<string, unknown>;
  }> {
    if (!isPlainRecord(rawArgs)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'invoke_mcp_tool requires an arguments object with serverName and toolName.',
      );
    }
    const serverName = rawArgs['serverName'];
    const toolName = rawArgs['toolName'];
    const toolArgs = rawArgs['arguments'] ?? {};

    if (typeof serverName !== 'string' || serverName.trim().length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'invoke_mcp_tool requires a non-empty string "serverName".',
      );
    }
    if (typeof toolName !== 'string' || toolName.trim().length === 0) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'invoke_mcp_tool requires a non-empty string "toolName".',
      );
    }
    if (!isPlainRecord(toolArgs)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'invoke_mcp_tool "arguments" must be a JSON object when provided.',
      );
    }

    const mount = binding.mcpMounts.find((m) => m.name === serverName);
    if (mount === undefined) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `MCP server "${serverName}" is not mounted in this scenario.`,
      );
    }
    if (!isToolPermittedForMount(mount, toolName)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Tool "${toolName}" on server "${mount.name}" is not permitted by scenario policy.`,
      );
    }

    let result: McpToolCallResult;
    try {
      result = await this.pool.callServerTool(mount.mcpServerId, toolName, toolArgs, scope);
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
  }

  /**
   * Handles incoming Node.js HTTP requests to `/api/mcp/hub` (`POST` | `GET` | `DELETE`).
   */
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
      writeNodeJsonError(
        res,
        405,
        ErrorCode.ConnectionClosed,
        `Method Not Allowed: ${method}.`,
        { Allow: 'POST, DELETE' },
      );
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
