import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { McpPoolError } from './mcp-stdio-transport.js';
import type {
  McpHubPoolLike,
  McpHubRunTokenBinding,
  McpPoolAcquireScope,
  McpToolCallResult,
  McpToolDescriptor,
  ScenarioMcpMount,
} from './types.js';

export const ON_DEMAND_SEARCH_TOOL_NAME = 'search_mcp_tools';
export const ON_DEMAND_INVOKE_TOOL_NAME = 'invoke_mcp_tool';

export const SEARCH_MCP_TOOLS_SCHEMA = {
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

export const INVOKE_MCP_TOOL_SCHEMA = {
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

export function resolveAllowedToolSet(mount: ScenarioMcpMount): ReadonlySet<string> | null {
  if (mount.allowedToolsMode === 'allowlist') {
    return new Set(mount.enabledTools);
  }
  if (mount.allowedToolsMode === 'all') {
    return mount.enabledTools.length > 0 ? new Set(mount.enabledTools) : null;
  }
  return mount.enabledTools.length > 0 ? new Set(mount.enabledTools) : null;
}

export function isToolPermittedForMount(mount: ScenarioMcpMount, toolName: string): boolean {
  const allowed = resolveAllowedToolSet(mount);
  return allowed === null || allowed.has(toolName);
}

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toMcpProtocolError(err: unknown): McpError {
  if (err instanceof McpError) {
    return err;
  }
  if (err instanceof McpPoolError) {
    return new McpError(err.code, err.message);
  }
  return new McpError(ErrorCode.InternalError, err instanceof Error ? err.message : String(err));
}

export async function listPermittedToolsForMount(
  pool: McpHubPoolLike,
  mount: ScenarioMcpMount,
  scope: McpPoolAcquireScope,
): Promise<McpToolDescriptor[]> {
  const allowedSet = resolveAllowedToolSet(mount);
  if (allowedSet !== null && allowedSet.size === 0) {
    return [];
  }

  let upstreamTools: McpToolDescriptor[];
  try {
    upstreamTools = await pool.listServerTools(mount.mcpServerId, scope);
  } catch (err) {
    if (err instanceof McpPoolError && err.code === ErrorCode.ConnectionClosed) {
      throw toMcpProtocolError(err);
    }
    if (err instanceof McpPoolError && err.code === ErrorCode.InvalidParams) {
      return [];
    }
    throw toMcpProtocolError(err);
  }

  if (allowedSet === null) {
    return upstreamTools;
  }
  return upstreamTools.filter((tool) => allowedSet.has(tool.name));
}

export async function executeSearchMcpTools(params: {
  readonly pool: McpHubPoolLike;
  readonly binding: McpHubRunTokenBinding;
  readonly scope: McpPoolAcquireScope;
  readonly rawArgs: unknown;
}): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
}> {
  const { pool, binding, scope, rawArgs } = params;
  if (!isPlainObjectRecord(rawArgs) || typeof rawArgs['query'] !== 'string') {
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
  const trimmedServerFilter = typeof serverNameFilter === 'string' ? serverNameFilter.trim() : null;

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
    const permitted = await listPermittedToolsForMount(pool, mount, scope);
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

export async function executeInvokeMcpTool(params: {
  readonly pool: McpHubPoolLike;
  readonly binding: McpHubRunTokenBinding;
  readonly scope: McpPoolAcquireScope;
  readonly rawArgs: unknown;
  readonly onToolInvoked: (mount: ScenarioMcpMount, toolName: string) => void;
}): Promise<{
  content: McpToolCallResult['content'];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}> {
  const { pool, binding, scope, rawArgs, onToolInvoked } = params;
  if (!isPlainObjectRecord(rawArgs)) {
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
  if (!isPlainObjectRecord(toolArgs)) {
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
    result = await pool.callServerTool(mount.mcpServerId, toolName, toolArgs, scope);
  } catch (err) {
    throw toMcpProtocolError(err);
  }

  if (result.isError !== true) {
    onToolInvoked(mount, toolName);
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
