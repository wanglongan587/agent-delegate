import crypto from 'node:crypto';
import type {
  IncomingMessage,
  OutgoingHttpHeader,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import path from 'node:path';
import {
  type AdapterId,
  AdapterIdSchema,
  ApproveToolInputSchema,
  type ApproveToolOutput,
  ApproveToolOutputSchema,
  type DelegateSubtaskInput,
  DelegateSubtaskInputSchema,
  type DelegateSubtaskOutput,
  DelegateSubtaskOutputSchema,
  EntityIdSchema,
  type InspectSubtaskInput,
  InspectSubtaskInputSchema,
  type InspectSubtaskOutput,
  InspectSubtaskOutputSchema,
  type ListRosterAgentsInput,
  ListRosterAgentsInputSchema,
  type ListRosterAgentsOutput,
  ListRosterAgentsOutputSchema,
  type McpSessionRole,
  McpSessionRoleSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  type ProposePlanInput,
  ProposePlanInputSchema,
  type ProposePlanOutput,
  ProposePlanOutputSchema,
  type ReviewSubtaskInput,
  ReviewSubtaskInputSchema,
  type ReviewSubtaskOutput,
  ReviewSubtaskOutputSchema,
  type SubmitFinalDeliveryInput,
  SubmitFinalDeliveryInputSchema,
  type SubmitFinalDeliveryOutput,
  SubmitFinalDeliveryOutputSchema,
  type ToolCategory,
  type UpdatePlanDagInput,
  UpdatePlanDagInputSchema,
  type UpdatePlanDagOutput,
  UpdatePlanDagOutputSchema,
} from '@agent-delegate/contracts';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  canonicalizeCwdPathForGrant,
  type PermissionBroker,
  type PermissionEventListener,
} from './permission-broker.js';
import { assertSafeSessionId } from '../../domain/runs/session-and-failure-policy.js';
import { categorizeTool, type ExtractedToolTargets, extractToolTargets } from '../../domain/tools/tool-categorizer.js';
import {
  AMBIGUOUS_RAW_PATH_OPERAND_REASON,
  evaluatePermissionPolicy,
  findAmbiguousRawPathOperand,
  type PermissionPolicyContext,
} from './permission-policy.js';
import { McpAuthConfigError } from './types.js';

const DEFAULT_MAX_REQUEST_BODY_SIZE = 1 * 1024 * 1024; // 1 MiB
const BEARER_HEADER_REGEX = /^Bearer ([\x21-\x7e]+)$/;
const PRINTABLE_ASCII_TOKEN_REGEX = /^[\x21-\x7e]{1,512}$/;

/**
 * Constant-time string equality hiding length differences via SHA-256 + `crypto.timingSafeEqual`.
 */
export function constantTimeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const hashMatch = crypto.timingSafeEqual(hashA, hashB);
  return hashMatch && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const ANTIGRAVITY_MAX_MCP_TOOL_BYTES = 980;
const ANTIGRAVITY_STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  'minLength',
  'maxLength',
  'pattern',
  'default',
  'minItems',
  'maxItems',
  'additionalProperties',
]);

function compactJsonSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(compactJsonSchemaNode);
  }
  if (typeof node !== 'object' || node === null) {
    return node;
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec['anyOf'])) {
    const nonNull = rec['anyOf'].filter(
      (item) =>
        !(typeof item === 'object' && item !== null && (item as Record<string, unknown>)['type'] === 'null'),
    );
    if (nonNull.length === 1) {
      return compactJsonSchemaNode(nonNull[0]);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (ANTIGRAVITY_STRIPPED_SCHEMA_KEYS.has(k)) {
      continue;
    }
    out[k] = compactJsonSchemaNode(v);
  }
  return out;
}

function collapseNestedObjectSchemas(node: unknown): unknown {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return node;
  }
  const rec = node as Record<string, unknown>;
  const props = rec['properties'];
  if (typeof props !== 'object' || props === null || Array.isArray(props)) {
    return node;
  }
  const newProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const propRec = v as Record<string, unknown>;
      if (
        propRec['type'] === 'array' &&
        typeof propRec['items'] === 'object' &&
        propRec['items'] !== null &&
        !Array.isArray(propRec['items']) &&
        (propRec['items'] as Record<string, unknown>)['type'] === 'object'
      ) {
        newProps[k] = { type: 'array', items: { type: 'object' } };
        continue;
      }
      if (propRec['type'] === 'object' && typeof propRec['properties'] === 'object') {
        newProps[k] = { type: 'object' };
        continue;
      }
    }
    newProps[k] = v;
  }
  return { ...rec, properties: newProps };
}

/**
 * Antigravity CLI (`agy` v1.5.22) silently drops dynamic ACP MCP tools whose serialized
 * `{ name, description, parameters }` schema exceeds 1024 bytes. Compact `tools/list` wire
 * schemas strictly for `antigravity` sessions while keeping full Zod server-side validation
 * on `tools/call` untouched.
 */
export function compactMcpToolsListForAntigravity(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return payload;
  }
  const rec = payload as Record<string, unknown>;
  const result = rec['result'];
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return payload;
  }
  const resultRec = result as Record<string, unknown>;
  const tools = resultRec['tools'];
  if (!Array.isArray(tools)) {
    return payload;
  }
  const compactedTools = tools.map((rawTool) => {
    if (typeof rawTool !== 'object' || rawTool === null || Array.isArray(rawTool)) {
      return rawTool;
    }
    const tool = rawTool as Record<string, unknown>;
    const name = typeof tool['name'] === 'string' ? tool['name'] : '';
    let description = typeof tool['description'] === 'string' ? tool['description'] : '';
    let inputSchema = compactJsonSchemaNode(tool['inputSchema']);
    const measure = (desc: string, params: unknown): number =>
      Buffer.byteLength(JSON.stringify({ name, description: desc, parameters: params }), 'utf8');

    if (measure(description, inputSchema) > ANTIGRAVITY_MAX_MCP_TOOL_BYTES) {
      if (name === PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG) {
        description =
          'Mutate active DAG. add:[{id,title,prompt,assigneeRosterId?,ephemeralSpec?,allowPaths?,dependsOn?,verifyCommand?,optional?}], update:[{id,...fields}], cancel:[id].';
      }
      inputSchema = collapseNestedObjectSchemas(inputSchema);
    }

    const nextTool: Record<string, unknown> = {
      ...tool,
      description,
      inputSchema,
    };
    delete nextTool['outputSchema'];
    delete nextTool['title'];
    return nextTool;
  });
  return {
    ...rec,
    result: {
      ...resultRec,
      tools: compactedTools,
    },
  };
}

function isJsonRpcToolsListRequest(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) {
    return false;
  }
  if (Array.isArray(body)) {
    return body.some(isJsonRpcToolsListRequest);
  }
  return (body as Record<string, unknown>)['method'] === 'tools/list';
}

function createAntigravityToolsListRewriteResponse(target: ServerResponse): {
  readonly proxy: ServerResponse;
  readonly flush: () => void;
} {
  let capturedStatus = 200;
  let capturedHeaders: OutgoingHttpHeaders = {};
  const chunks: Buffer[] = [];
  let flushed = false;
  let headersIntercepted = false;

  const normalizeHeaderMap = (
    raw: OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined,
  ): OutgoingHttpHeaders => {
    const out: OutgoingHttpHeaders = {};
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const val = raw[i + 1];
        if (val !== undefined) {
          out[String(raw[i]).toLowerCase()] = val;
        }
      }
    } else if (raw !== undefined) {
      for (const [k, v] of Object.entries(raw)) {
        if (v !== undefined) {
          out[k.toLowerCase()] = v;
        }
      }
    }
    return out;
  };

  const toBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
    if (Buffer.isBuffer(chunk)) {
      return chunk;
    }
    if (chunk instanceof Uint8Array) {
      return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    return Buffer.from(String(chunk), encoding ?? 'utf8');
  };

  const flush = (): void => {
    if (flushed || target.writableEnded) {
      return;
    }
    flushed = true;
    const rawBuf = Buffer.concat(chunks);
    const contentType = String(capturedHeaders['content-type'] ?? '');
    let outBuf = rawBuf;
    if (capturedStatus === 200 && contentType.toLowerCase().includes('application/json') && rawBuf.length > 0) {
      try {
        const parsed: unknown = JSON.parse(rawBuf.toString('utf8'));
        const rewritten = Array.isArray(parsed)
          ? parsed.map(compactMcpToolsListForAntigravity)
          : compactMcpToolsListForAntigravity(parsed);
        outBuf = Buffer.from(JSON.stringify(rewritten), 'utf8');
      } catch {
        outBuf = rawBuf;
      }
    }
    const finalHeaders: OutgoingHttpHeaders = {
      ...capturedHeaders,
      'content-length': outBuf.byteLength,
    };
    if (!target.headersSent) {
      target.writeHead(capturedStatus, finalHeaders);
    }
    target.end(outBuf);
  };

  const proxy = new Proxy(target, {
    get(orig, prop) {
      if (prop === 'writeHead') {
        return (
          statusCode: number,
          statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
          maybeHeaders?: OutgoingHttpHeaders | OutgoingHttpHeader[],
        ) => {
          headersIntercepted = true;
          capturedStatus = statusCode;
          const headersArg =
            typeof statusMessageOrHeaders === 'string' ? maybeHeaders : statusMessageOrHeaders;
          capturedHeaders = { ...capturedHeaders, ...normalizeHeaderMap(headersArg) };
          return proxy;
        };
      }
      if (prop === 'setHeader') {
        return (name: string, value: string | number | readonly string[]) => {
          capturedHeaders[name.toLowerCase()] =
            typeof value === 'string' || typeof value === 'number' ? value : [...value];
          return proxy;
        };
      }
      if (prop === 'write') {
        return (chunk: unknown, encodingOrCb?: unknown, cb?: unknown) => {
          const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
          chunks.push(toBuffer(chunk, enc));
          const done = typeof encodingOrCb === 'function' ? encodingOrCb : typeof cb === 'function' ? cb : undefined;
          if (done !== undefined) {
            (done as () => void)();
          }
          return true;
        };
      }
      if (prop === 'end') {
        return (chunk?: unknown, encodingOrCb?: unknown, cb?: unknown) => {
          if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
            const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
            chunks.push(toBuffer(chunk, enc));
          }
          if (!headersIntercepted) {
            capturedStatus = orig.statusCode || 200;
          }
          flush();
          const done =
            typeof chunk === 'function'
              ? chunk
              : typeof encodingOrCb === 'function'
                ? encodingOrCb
                : typeof cb === 'function'
                  ? cb
                  : undefined;
          if (done !== undefined) {
            (done as () => void)();
          }
          return proxy;
        };
      }
      const val = Reflect.get(orig, prop, orig);
      return typeof val === 'function' ? val.bind(orig) : val;
    },
  });

  return { proxy, flush };
}

export interface PlannerMcpToolHandlers {
  readonly listRosterAgents: (
    input: ListRosterAgentsInput,
    session: ActiveMcpSession,
  ) => Promise<ListRosterAgentsOutput>;
  readonly proposePlan: (
    input: ProposePlanInput,
    session: ActiveMcpSession,
  ) => Promise<ProposePlanOutput>;
  readonly updatePlanDag: (
    input: UpdatePlanDagInput,
    session: ActiveMcpSession,
  ) => Promise<UpdatePlanDagOutput>;
  readonly inspectSubtask: (
    input: InspectSubtaskInput,
    session: ActiveMcpSession,
  ) => Promise<InspectSubtaskOutput>;
  readonly reviewSubtask: (
    input: ReviewSubtaskInput,
    session: ActiveMcpSession,
  ) => Promise<ReviewSubtaskOutput>;
  readonly submitFinalDelivery: (
    input: SubmitFinalDeliveryInput,
    session: ActiveMcpSession,
  ) => Promise<SubmitFinalDeliveryOutput>;
  readonly delegateSubtask?: (
    input: DelegateSubtaskInput,
    session: ActiveMcpSession,
  ) => Promise<DelegateSubtaskOutput>;
}

export interface McpPermissionServerOptions {
  readonly permissionBroker: PermissionBroker;
  readonly daemonToken?: string;
  readonly getDaemonToken?: () => string | undefined;
  readonly maxRequestBodySize?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly plannerToolHandlers?: PlannerMcpToolHandlers;
}

export interface McpSessionRegistration {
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
  readonly trustContext?: PermissionPolicyContext;
  readonly onEvent?: PermissionEventListener;
}

export interface McpSessionRunUpdate {
  readonly runId?: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: PermissionPolicyContext;
  readonly onEvent?: PermissionEventListener;
}

export interface RegisteredMcpSessionSummary {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly mcpSessionRole: McpSessionRole;
}

export interface ActiveMcpSession {
  readonly sessionId: string;
  runId: string;
  readonly adapterId: AdapterId;
  readonly token: string;
  processRunId: string | null;
  workspaceId: string | null;
  channelId: string | null;
  subtaskId: string | null;
  agentId: string | null;
  mcpSessionRole: McpSessionRole;
  trustContext?: PermissionPolicyContext;
  onEvent?: PermissionEventListener;
  readonly abortController: AbortController;
}

const PLANNER_TOOL_NAME_SET = new Set<string>(PLANNER_MCP_TOOL_NAMES);

function getRestrictedPlannerToolName(frame: unknown): string | null {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
    return null;
  }
  const rec = frame as Record<string, unknown>;
  if (rec['method'] !== 'tools/call') {
    return null;
  }
  const params = rec['params'];
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return null;
  }
  const toolName = (params as Record<string, unknown>)['name'];
  if (typeof toolName === 'string' && PLANNER_TOOL_NAME_SET.has(toolName)) {
    return toolName;
  }
  return null;
}

function evaluateRestrictedPlannerToolGuard(
  body: unknown,
): { readonly blocked: false } | { readonly blocked: true; readonly responsePayload: unknown } {
  if (Array.isArray(body)) {
    let firstRestrictedTool: string | null = null;
    for (const item of body) {
      const restricted = getRestrictedPlannerToolName(item);
      if (restricted !== null) {
        firstRestrictedTool = restricted;
        break;
      }
    }
    if (firstRestrictedTool === null) {
      return { blocked: false };
    }

    const batchResponses: unknown[] = [];
    for (const item of body) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const itemRec = item as Record<string, unknown>;
      const id = 'id' in itemRec ? itemRec['id'] : undefined;
      if (id === undefined) {
        continue;
      }
      const restricted = getRestrictedPlannerToolName(item);
      const message =
        restricted !== null
          ? `Method not found: tool "${restricted}" is restricted to planner MCP sessions.`
          : `Method not found: batch contains restricted planner tool "${firstRestrictedTool}".`;
      batchResponses.push({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message },
      });
    }
    return {
      blocked: true,
      responsePayload:
        batchResponses.length > 0
          ? batchResponses
          : {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32601,
                message: `Method not found: tool "${firstRestrictedTool}" is restricted to planner MCP sessions.`,
              },
            },
    };
  }

  const restricted = getRestrictedPlannerToolName(body);
  if (restricted === null) {
    return { blocked: false };
  }
  const rec = body as Record<string, unknown>;
  const id = 'id' in rec && rec['id'] !== undefined ? rec['id'] : null;
  return {
    blocked: true,
    responsePayload: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: tool "${restricted}" is restricted to planner MCP sessions.`,
      },
    },
  };
}

class NodeJsonBodyError extends Error {
  readonly status: 400 | 413;
  readonly rpcCode: number;

  constructor(status: 400 | 413, rpcCode: number, message: string) {
    super(message);
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

async function readNodeJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new NodeJsonBodyError(
        413,
        -32000,
        'Payload Too Large: request body exceeds maxRequestBodySize.',
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const rawChunk of req) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new NodeJsonBodyError(
        413,
        -32000,
        'Payload Too Large: request body exceeds maxRequestBodySize.',
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new NodeJsonBodyError(
      400,
      -32700,
      'Bad Request: failed to process MCP JSON-RPC request.',
    );
  }
}

type AuthOutcome =
  | { readonly ok: true; readonly session: ActiveMcpSession }
  | { readonly ok: false; readonly status: 401 | 403; readonly message: string };

function resolveApprovalTargetPaths(
  category: ToolCategory,
  extracted: ExtractedToolTargets,
  sessionCwd: string | undefined,
): string[] {
  // Never conflate cwdPaths into targetPaths or rebase non-filesystem API/URL paths for mcp/other.
  if (category === 'mcp' || category === 'other') {
    return [...extracted.targetPaths];
  }
  if (extracted.targetPaths.length === 0) {
    return [];
  }

  const normalizedSessionCwd =
    typeof sessionCwd === 'string' &&
    sessionCwd.trim().length > 0 &&
    !sessionCwd.trim().startsWith('~')
      ? canonicalizeCwdPathForGrant(
          path.isAbsolute(sessionCwd.trim())
            ? sessionCwd.trim()
            : path.resolve(sessionCwd.trim()),
        )
      : undefined;

  // Resolve effective base directories from extracted.cwdPaths (falling back to sessionCwd).
  const resolvedBases: string[] = [];
  for (const rawCwd of extracted.cwdPaths) {
    const trimmedCwd = rawCwd.trim();
    if (trimmedCwd.length === 0) {
      continue;
    }
    if (trimmedCwd.startsWith('~')) {
      resolvedBases.push(trimmedCwd);
    } else if (path.isAbsolute(trimmedCwd)) {
      resolvedBases.push(canonicalizeCwdPathForGrant(trimmedCwd));
    } else if (normalizedSessionCwd !== undefined) {
      resolvedBases.push(canonicalizeCwdPathForGrant(trimmedCwd, normalizedSessionCwd));
    } else {
      // Relative cwd without sessionCwd: keep relative (NEVER resolve against daemon process.cwd()).
      resolvedBases.push(trimmedCwd);
    }
  }
  if (resolvedBases.length === 0 && normalizedSessionCwd !== undefined) {
    resolvedBases.push(normalizedSessionCwd);
  }

  const out = new Set<string>();
  for (const rawTp of extracted.targetPaths) {
    const trimmedTp = rawTp.trim();
    if (trimmedTp.length === 0) {
      continue;
    }

    if (trimmedTp.startsWith('~')) {
      out.add(trimmedTp);
      continue;
    }

    if (path.isAbsolute(trimmedTp)) {
      // Unconditionally canonicalize absolute filesystem targetPaths (even when sessionCwd === undefined).
      out.add(canonicalizeCwdPathForGrant(trimmedTp));
      continue;
    }

    if (resolvedBases.length === 0) {
      out.add(trimmedTp);
      continue;
    }

    for (const base of resolvedBases) {
      if (base.startsWith('~') || !path.isAbsolute(base)) {
        out.add(`${base.replace(/\/+$/, '')}/${trimmedTp}`);
      } else {
        out.add(canonicalizeCwdPathForGrant(trimmedTp, base));
      }
    }
  }
  return [...out];
}

function buildApprovalDescription(
  toolName: string,
  extracted: { readonly targetPaths: readonly string[]; readonly command?: string },
): string {
  if (extracted.command !== undefined && extracted.command.length > 0) {
    return `Execute ${toolName}: ${extracted.command}`;
  }
  if (extracted.targetPaths.length > 0) {
    return `Invoke ${toolName} on ${extracted.targetPaths.join(', ')}`;
  }
  return `Invoke tool ${toolName}`;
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
  if (res.headersSent) {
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

function createWebJsonError(
  status: number,
  rpcCode: number,
  message: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(buildJsonRpcErrorBody(rpcCode, message), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(extraHeaders ?? {}),
    },
  });
}

/**
 * Session-scoped Streamable HTTP `/mcp` handler built on `@modelcontextprotocol/sdk`:
 * - Exposes ONLY `approve_tool` via `server.registerTool(name, { inputSchema, outputSchema }, handler)`.
 * - Creates a fresh stateless `McpServer` + `StreamableHTTPServerTransport` /
 *   `WebStandardStreamableHTTPServerTransport` per `POST /mcp` request (`enableJsonResponse: true`).
 * - Enforces `timingSafeEqual` `Authorization: Bearer <sessionMcpToken>` authentication on every
 *   HTTP method, explicitly rejecting master `daemon_token` with `403`.
 * - Wires HTTP socket disconnect + session revocation into `AbortSignal.any(...)` so pending
 *   SQLite requests expire immediately on CLI crash/disconnect.
 */
export class McpPermissionServer {
  private readonly permissionBroker: PermissionBroker;
  private readonly staticDaemonToken?: string;
  private readonly getDaemonTokenFn?: () => string | undefined;
  private readonly maxRequestBodySize: number;
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly sessionsById = new Map<string, ActiveMcpSession>();
  private plannerToolHandlers?: PlannerMcpToolHandlers;

  constructor(options: McpPermissionServerOptions) {
    this.permissionBroker = options.permissionBroker;
    if (options.daemonToken !== undefined) {
      this.staticDaemonToken = options.daemonToken;
    }
    if (options.getDaemonToken !== undefined) {
      this.getDaemonTokenFn = options.getDaemonToken;
    }
    const bodyLimit = options.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;
    if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0) {
      throw new McpAuthConfigError(
        'INVALID_SESSION_CONFIG',
        'maxRequestBodySize must be a positive safe integer.',
      );
    }
    this.maxRequestBodySize = bodyLimit;
    this.serverName = options.serverName ?? 'agent-delegate-permission-mcp';
    this.serverVersion = options.serverVersion ?? '2.0.0';
    if (options.plannerToolHandlers !== undefined) {
      this.plannerToolHandlers = options.plannerToolHandlers;
    }
  }

  setPlannerToolHandlers(handlers: PlannerMcpToolHandlers | undefined): void {
    if (handlers === undefined) {
      delete this.plannerToolHandlers;
    } else {
      this.plannerToolHandlers = handlers;
    }
  }

  private resolveDaemonToken(): string | undefined {
    const dynamicToken = this.getDaemonTokenFn?.();
    if (typeof dynamicToken === 'string' && dynamicToken.length > 0) {
      return dynamicToken;
    }
    return this.staticDaemonToken;
  }

  registerSession(config: McpSessionRegistration): void {
    const safeSessionId = assertSafeSessionId(config.sessionId);
    const validRunId = EntityIdSchema.parse(config.runId);
    const validAdapterId = AdapterIdSchema.parse(config.adapterId);

    if (typeof config.token !== 'string' || !PRINTABLE_ASCII_TOKEN_REGEX.test(config.token)) {
      throw new McpAuthConfigError(
        'INVALID_SESSION_TOKEN',
        'Session MCP token must be a non-empty printable ASCII string without whitespace.',
      );
    }

    const masterToken = this.resolveDaemonToken();
    if (masterToken !== undefined && constantTimeEqualStrings(config.token, masterToken)) {
      throw new McpAuthConfigError(
        'MASTER_TOKEN_FORBIDDEN',
        'Refusing to register master daemon_token as a session-scoped MCP token.',
      );
    }

    for (const existing of this.sessionsById.values()) {
      if (
        existing.sessionId !== safeSessionId &&
        constantTimeEqualStrings(config.token, existing.token)
      ) {
        throw new McpAuthConfigError(
          'DUPLICATE_SESSION_TOKEN',
          'Session MCP token is already registered to another active session.',
        );
      }
    }

    const mcpSessionRole =
      config.mcpSessionRole !== undefined
        ? McpSessionRoleSchema.parse(config.mcpSessionRole)
        : 'executor';

    const previous = this.sessionsById.get(safeSessionId);
    if (previous !== undefined) {
      previous.abortController.abort(new Error('Session MCP registration replaced.'));
    }

    this.sessionsById.set(safeSessionId, {
      sessionId: safeSessionId,
      runId: validRunId,
      adapterId: validAdapterId,
      token: config.token,
      processRunId: config.processRunId ?? null,
      workspaceId: config.workspaceId ?? null,
      channelId: config.channelId ?? null,
      subtaskId: config.subtaskId ?? null,
      agentId: config.agentId ?? null,
      mcpSessionRole,
      ...(config.trustContext !== undefined ? { trustContext: config.trustContext } : {}),
      ...(config.onEvent !== undefined ? { onEvent: config.onEvent } : {}),
      abortController: new AbortController(),
    });
  }

  updateSessionRun(sessionId: string, update: McpSessionRunUpdate): boolean {
    const session = this.sessionsById.get(sessionId);
    if (session === undefined) {
      return false;
    }
    if (update.runId !== undefined) {
      session.runId = EntityIdSchema.parse(update.runId);
    }
    if (update.processRunId !== undefined) {
      session.processRunId = update.processRunId;
    }
    if (update.workspaceId !== undefined) {
      session.workspaceId = update.workspaceId;
    }
    if (update.channelId !== undefined) {
      session.channelId = update.channelId;
    }
    if (update.subtaskId !== undefined) {
      session.subtaskId = update.subtaskId;
    }
    if (update.agentId !== undefined) {
      session.agentId = update.agentId;
    }
    if (update.mcpSessionRole !== undefined) {
      session.mcpSessionRole = McpSessionRoleSchema.parse(update.mcpSessionRole);
    }
    if (update.trustContext !== undefined) {
      session.trustContext = update.trustContext;
    }
    if (update.onEvent !== undefined) {
      session.onEvent = update.onEvent;
    }
    return true;
  }

  hasSession(sessionId: string): boolean {
    return this.sessionsById.has(sessionId);
  }

  /**
   * Read-only snapshot of every live `sessionMcpToken`. Used by the daemon's unhandled-route-error
   * stderr line to redact live session tokens by exact value (not only by their 64-hex shape).
   */
  listActiveSessionTokens(): readonly string[] {
    return [...this.sessionsById.values()].map((entry) => entry.token);
  }

  getSession(sessionId: string): RegisteredMcpSessionSummary | undefined {
    const entry = this.sessionsById.get(sessionId);
    if (entry === undefined) {
      return undefined;
    }
    return {
      sessionId: entry.sessionId,
      runId: entry.runId,
      adapterId: entry.adapterId,
      mcpSessionRole: entry.mcpSessionRole,
    };
  }

  revokeSession(sessionId: string, reason = 'Session MCP token revoked.'): boolean {
    const entry = this.sessionsById.get(sessionId);
    if (entry === undefined) {
      return false;
    }
    this.sessionsById.delete(sessionId);
    entry.abortController.abort(new Error(reason));
    this.permissionBroker.disposeSession(sessionId, reason);
    return true;
  }

  close(reason = 'McpPermissionServer closed.'): void {
    for (const sessionId of [...this.sessionsById.keys()]) {
      this.revokeSession(sessionId, reason);
    }
  }

  private authenticateHeader(rawHeader: string | string[] | null | undefined): AuthOutcome {
    if (typeof rawHeader !== 'string') {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: missing or malformed Authorization Bearer header.',
      };
    }

    const match = BEARER_HEADER_REGEX.exec(rawHeader);
    if (match === null || match[1] === undefined) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: Authorization header must use Bearer <sessionMcpToken>.',
      };
    }

    const presentedToken = match[1];

    // Explicitly reject master daemon_token with HTTP 403 Forbidden.
    const masterToken = this.resolveDaemonToken();
    if (masterToken !== undefined && constantTimeEqualStrings(presentedToken, masterToken)) {
      return {
        ok: false,
        status: 403,
        message:
          'Forbidden: master daemon token is not allowed on /mcp; use a session-scoped MCP token.',
      };
    }

    // Constant-time full scan across all active sessions (never short-circuit on first match).
    let matchedSession: ActiveMcpSession | null = null;
    for (const candidate of this.sessionsById.values()) {
      if (constantTimeEqualStrings(presentedToken, candidate.token)) {
        matchedSession = candidate;
      }
    }

    if (matchedSession === null) {
      return {
        ok: false,
        status: 401,
        message: 'Unauthorized: invalid or revoked session MCP token.',
      };
    }

    return { ok: true, session: matchedSession };
  }

  private createSessionMcpServer(
    session: ActiveMcpSession,
    disconnectSignal?: AbortSignal,
  ): McpServer {
    const mcpServer = new McpServer(
      { name: this.serverName, version: this.serverVersion },
      { capabilities: { tools: {} } },
    );
    const isClaudeCode = session.adapterId === 'claude-code';
    const formatApproveAllow = (
      decision: 'allow_once' | 'allow_session',
      updatedInput: Record<string, unknown>,
    ) => {
      if (isClaudeCode) {
        const payload = {
          behavior: 'allow' as const,
          updatedInput,
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        };
      }
      const allowed: ApproveToolOutput = {
        behavior: 'allow',
        decision,
        updatedInput,
      };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(allowed) }],
        structuredContent: allowed,
      };
    };
    const formatApproveDeny = (message: string) => {
      if (isClaudeCode) {
        const payload = {
          behavior: 'deny' as const,
          message,
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        };
      }
      const denied: ApproveToolOutput = {
        behavior: 'deny',
        decision: 'deny',
        message,
      };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
        structuredContent: denied,
      };
    };

    // Register approve_tool strictly via server.registerTool (NEVER legacy server.tool(..., schema.shape, ...)).
    // Claude Code 2.1.337 --permission-prompt-tool rejects outputSchema / structuredContent / extra fields;
    // omit them for adapterId === 'claude-code' while preserving ApproveToolOutputSchema for all other adapters.
    mcpServer.registerTool(
      PERMISSION_MCP_TOOL_NAME,
      {
        title: 'Approve Tool Execution',
        description: 'Request runtime permission approval from the Agent Delegate daemon.',
        inputSchema: ApproveToolInputSchema,
        ...(isClaudeCode ? {} : { outputSchema: ApproveToolOutputSchema }),
      },
      async (args, extra) => {
        if (session.abortController.signal.aborted) {
          return formatApproveDeny('Session MCP token has been revoked.');
        }

        const category = categorizeTool(args.tool_name);
        const extracted = extractToolTargets(args.tool_name, args.input);

        // Optional PermissionPolicy pre-evaluation when trustContext is configured on the session.
        if (session.trustContext !== undefined) {
          const policy = evaluatePermissionPolicy({
            toolName: args.tool_name,
            category,
            rawInput: args.input,
            targetPaths: extracted.targetPaths,
            ...(extracted.command !== undefined ? { command: extracted.command } : {}),
            context: session.trustContext,
          });

          if (policy.decision === 'allow') {
            return formatApproveAllow('allow_once', args.input);
          }

          if (policy.decision === 'deny') {
            return formatApproveDeny(policy.reason);
          }
        } else {
          // No trustContext configured: evaluateTrustPolicy is skipped, so apply its Layer 0
          // raw-identity guard here. The broker's grant keys are trim-normalized; a padded or
          // whitespace-bearing file_path/cwd operand would otherwise be authorized through (or
          // create) a grant for a different spelling than the one the adapter actually receives.
          // Benign operands are untouched and continue to interactive manual approval below.
          if (findAmbiguousRawPathOperand(args.input) !== null) {
            return formatApproveDeny(AMBIGUOUS_RAW_PATH_OPERAND_REASON);
          }
        }

        const signals: AbortSignal[] = [session.abortController.signal];
        if (extra?.signal !== undefined) {
          signals.push(extra.signal);
        }
        if (disconnectSignal !== undefined) {
          signals.push(disconnectSignal);
        }
        const combinedSignal = AbortSignal.any(signals);

        const approvalTargetPaths = resolveApprovalTargetPaths(
          category,
          extracted,
          session.trustContext?.cwd,
        );
        const approvalCwdPaths = [
          ...new Set(
            extracted.cwdPaths
              .map((rawCwd) => canonicalizeCwdPathForGrant(rawCwd, session.trustContext?.cwd))
              .filter((p) => p.length > 0),
          ),
        ];
        const approval = await this.permissionBroker.requestApproval({
          runId: session.runId,
          sessionId: session.sessionId,
          adapterId: session.adapterId,
          toolName: args.tool_name,
          category,
          description: buildApprovalDescription(args.tool_name, {
            targetPaths: approvalTargetPaths,
            ...(extracted.command !== undefined ? { command: extracted.command } : {}),
          }),
          targetPaths: approvalTargetPaths,
          ...(approvalCwdPaths.length > 0 ? { cwdPaths: approvalCwdPaths } : {}),
          command: extracted.command ?? null,
          rawInput: args.input,
          processRunId: session.processRunId,
          workspaceId: session.workspaceId,
          channelId: session.channelId,
          subtaskId: session.subtaskId,
          agentId: session.agentId,
          ...(session.onEvent !== undefined ? { onEvent: session.onEvent } : {}),
          signal: combinedSignal,
        });

        if (approval.decision === 'allow_once' || approval.decision === 'allow_session') {
          return formatApproveAllow(approval.decision, args.input);
        }

        const denyMessage =
          typeof approval.reason === 'string' && approval.reason.trim().length > 0
            ? approval.reason.trim()
            : approval.expired
              ? 'Permission request expired before resolution.'
              : 'Permission denied.';
        return formatApproveDeny(denyMessage);
      },
    );

    if (session.mcpSessionRole === 'planner' && this.plannerToolHandlers !== undefined) {
      const handlers = this.plannerToolHandlers;

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
        {
          title: 'List Roster Agents',
          description: 'List configured Roster agents, their capabilities, and live availability.',
          inputSchema: ListRosterAgentsInputSchema,
          outputSchema: ListRosterAgentsOutputSchema,
        },
        (args) => this.runPlannerToolCall(session, () => handlers.listRosterAgents(args, session)),
      );

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        {
          title: 'Propose Execution Plan',
          description: 'Propose a validated DAG ExecutionPlan awaiting user approval.',
          inputSchema: ProposePlanInputSchema,
          outputSchema: ProposePlanOutputSchema,
        },
        (args) => this.runPlannerToolCall(session, () => handlers.proposePlan(args, session)),
      );

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        {
          title: 'Update Plan DAG',
          description: 'Mutate pending/ready/failed subtasks or add/cancel subtasks on an active plan.',
          inputSchema: UpdatePlanDagInputSchema,
          outputSchema: UpdatePlanDagOutputSchema,
        },
        (args) => this.runPlannerToolCall(session, () => handlers.updatePlanDag(args, session)),
      );

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
        {
          title: 'Inspect Subtask',
          description: 'Inspect a subtask worktree diff, verification output, and recent log tail.',
          inputSchema: InspectSubtaskInputSchema,
          outputSchema: InspectSubtaskOutputSchema,
        },
        (args) => this.runPlannerToolCall(session, () => handlers.inspectSubtask(args, session)),
      );

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        {
          title: 'Review Subtask',
          description: 'Accept and merge a subtask worktree, request changes, or reassign.',
          inputSchema: ReviewSubtaskInputSchema,
          outputSchema: ReviewSubtaskOutputSchema,
        },
        (args) => this.runPlannerToolCall(session, () => handlers.reviewSubtask(args, session)),
      );

      mcpServer.registerTool(
        PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
        {
          title: 'Submit Final Delivery',
          description: 'Submit the completed integration branch for final user review and merge.',
          inputSchema: SubmitFinalDeliveryInputSchema,
          outputSchema: SubmitFinalDeliveryOutputSchema,
        },
        (args) =>
          this.runPlannerToolCall(session, () => handlers.submitFinalDelivery(args, session)),
      );

      if (handlers.delegateSubtask !== undefined) {
        const delegateHandler = handlers.delegateSubtask;
        mcpServer.registerTool(
          PLANNER_MCP_TOOLS.DELEGATE_SUBTASK,
          {
            title: 'Delegate Subtask',
            description: 'Delegate an isolated single-specialist subtask without multi-node plan approval.',
            inputSchema: DelegateSubtaskInputSchema,
            outputSchema: DelegateSubtaskOutputSchema,
          },
          (args) => this.runPlannerToolCall(session, () => delegateHandler(args, session)),
        );
      }
    }

    return mcpServer;
  }

  private async runPlannerToolCall<TOutput extends Record<string, unknown>>(
    session: ActiveMcpSession,
    fn: () => Promise<TOutput>,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>;
    structuredContent?: TOutput;
    isError?: boolean;
  }> {
    if (session.abortController.signal.aborted) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Session MCP token has been revoked.' }],
      };
    }
    try {
      const result = await fn();
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
      };
    }
  }

  /**
   * Node.js `http.IncomingMessage` / `http.ServerResponse` handler for `POST|GET|DELETE /mcp`.
   */
  async handleNodeRequest(
    req: IncomingMessage & { auth?: AuthInfo },
    res: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> {
    const authResult = this.authenticateHeader(req.headers.authorization);
    if (!authResult.ok) {
      writeNodeJsonError(
        res,
        authResult.status,
        -32001,
        authResult.message,
        authResult.status === 401
          ? { 'WWW-Authenticate': 'Bearer realm="agent-delegate-mcp"' }
          : undefined,
      );
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      writeNodeJsonError(
        res,
        405,
        -32000,
        'Method Not Allowed: stateless /mcp endpoint does not expose GET SSE stream.',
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
        -32000,
        `Method Not Allowed: ${method}.`,
        { Allow: 'POST, DELETE' },
      );
      return;
    }

    const session = authResult.session;
    let effectiveBody = parsedBody;
    if (session.mcpSessionRole !== 'planner') {
      if (effectiveBody === undefined) {
        const contentType = (req.headers['content-type'] ?? '').toLowerCase();
        if (contentType.includes('application/json')) {
          try {
            effectiveBody = await readNodeJsonBody(req, this.maxRequestBodySize);
          } catch (err) {
            if (err instanceof NodeJsonBodyError) {
              writeNodeJsonError(res, err.status, err.rpcCode, err.message);
              return;
            }
            writeNodeJsonError(res, 400, -32700, 'Bad Request: failed to process MCP JSON-RPC request.');
            return;
          }
        }
      }
      if (effectiveBody !== undefined) {
        const guard = evaluateRestrictedPlannerToolGuard(effectiveBody);
        if (guard.blocked) {
          const guardBody = JSON.stringify(guard.responsePayload);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(guardBody, 'utf8'),
          });
          res.end(guardBody);
          return;
        }
      }
    }

    const disconnectController = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) {
        disconnectController.abort(new Error('MCP HTTP client disconnected before response.'));
      }
    };
    res.once('close', onClose);

    // Fresh stateless McpServer + StreamableHTTPServerTransport per request.
    const mcpServer = this.createSessionMcpServer(session, disconnectController.signal);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    const scopes =
      session.mcpSessionRole === 'planner'
        ? [PERMISSION_MCP_TOOL_NAME, ...PLANNER_MCP_TOOL_NAMES]
        : [PERMISSION_MCP_TOOL_NAME];

    req.auth = {
      token: '[redacted]',
      clientId: session.sessionId,
      scopes,
    };

    try {
      await mcpServer.connect(transport);
      if (session.adapterId === 'antigravity') {
        const rewriter = createAntigravityToolsListRewriteResponse(res);
        await transport.handleRequest(req, rewriter.proxy, effectiveBody);
        rewriter.flush();
      } else {
        await transport.handleRequest(req, res, effectiveBody);
      }
    } catch {
      if (!res.headersSent) {
        writeNodeJsonError(res, 400, -32700, 'Bad Request: failed to process MCP JSON-RPC request.');
      }
    } finally {
      res.off('close', onClose);
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  }

  /**
   * Web-Standard `Request` -> `Response` handler for Hono (`app.all('/mcp', ...)`).
   */
  async handleWebRequest(request: Request, parsedBody?: unknown): Promise<Response> {
    const authResult = this.authenticateHeader(request.headers.get('authorization'));
    if (!authResult.ok) {
      return createWebJsonError(
        authResult.status,
        -32001,
        authResult.message,
        authResult.status === 401
          ? { 'WWW-Authenticate': 'Bearer realm="agent-delegate-mcp"' }
          : undefined,
      );
    }

    const method = request.method.toUpperCase();
    if (method === 'GET') {
      return createWebJsonError(
        405,
        -32000,
        'Method Not Allowed: stateless /mcp endpoint does not expose GET SSE stream.',
        { Allow: 'POST, DELETE' },
      );
    }
    if (method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method !== 'POST') {
      return createWebJsonError(
        405,
        -32000,
        `Method Not Allowed: ${method}.`,
        { Allow: 'POST, DELETE' },
      );
    }

    const session = authResult.session;
    if (session.mcpSessionRole !== 'planner') {
      let guardBody = parsedBody;
      if (guardBody === undefined) {
        const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
        if (contentType.includes('application/json')) {
          try {
            const rawText = await request.clone().text();
            if (Buffer.byteLength(rawText, 'utf8') <= this.maxRequestBodySize) {
              guardBody = JSON.parse(rawText) as unknown;
            }
          } catch {
            // Defer malformed or unreadable JSON bodies to transport error handling below.
          }
        }
      }
      if (guardBody !== undefined) {
        const guard = evaluateRestrictedPlannerToolGuard(guardBody);
        if (guard.blocked) {
          return new Response(JSON.stringify(guard.responsePayload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
    }

    const mcpServer = this.createSessionMcpServer(session, request.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    const scopes =
      session.mcpSessionRole === 'planner'
        ? [PERMISSION_MCP_TOOL_NAME, ...PLANNER_MCP_TOOL_NAMES]
        : [PERMISSION_MCP_TOOL_NAME];

    const authInfo: AuthInfo = {
      token: '[redacted]',
      clientId: session.sessionId,
      scopes,
    };

    try {
      await mcpServer.connect(transport);
      const response = await transport.handleRequest(request, {
        authInfo,
        ...(parsedBody !== undefined ? { parsedBody } : {}),
      });
      if (
        session.adapterId === 'antigravity' &&
        (parsedBody === undefined || isJsonRpcToolsListRequest(parsedBody)) &&
        response.status === 200 &&
        (response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
      ) {
        const rawText = await response.text();
        try {
          const parsed: unknown = JSON.parse(rawText);
          const rewritten = Array.isArray(parsed)
            ? parsed.map(compactMcpToolsListForAntigravity)
            : compactMcpToolsListForAntigravity(parsed);
          const headers = new Headers(response.headers);
          headers.delete('content-length');
          return new Response(JSON.stringify(rewritten), { status: 200, headers });
        } catch {
          return new Response(rawText, { status: response.status, headers: response.headers });
        }
      }
      return response;
    } catch {
      return createWebJsonError(
        400,
        -32700,
        'Bad Request: failed to process MCP JSON-RPC request.',
      );
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  }
}
