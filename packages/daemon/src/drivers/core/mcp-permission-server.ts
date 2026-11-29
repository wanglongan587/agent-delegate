import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  type AdapterId,
  AdapterIdSchema,
  ApproveToolInputSchema,
  type ApproveToolOutput,
  ApproveToolOutputSchema,
  EntityIdSchema,
  type McpSessionRole,
  McpSessionRoleSchema,
  PERMISSION_MCP_TOOL_NAME,
  type ToolCategory,
} from '@agent-delegate/shared';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  canonicalizeCwdPathForGrant,
  type PermissionBroker,
  type PermissionEventListener,
} from './permission-broker.js';
import {
  assertSafeSessionId,
  categorizeTool,
  type ExtractedToolTargets,
  extractToolTargets,
} from './tool-categorizer.js';
import { evaluateTrustPolicy, findAmbiguousRawPathOperand, type TrustPolicyContext } from './trust-guard.js';
import { McpAuthConfigError } from './types.js';

const DEFAULT_MAX_REQUEST_BODY_SIZE = 1 * 1024 * 1024; // 1 MiB
const BEARER_HEADER_REGEX = /^Bearer ([\x21-\x7e]+)$/;
const PRINTABLE_ASCII_TOKEN_REGEX = /^[\x21-\x7e]{1,512}$/;
// Byte-identical to the raw-identity deny reason in evaluateTrustPolicy (trust-guard.ts Layer 0)
// so the no-trustContext route reports the same message as the configured-session route.
const AMBIGUOUS_RAW_PATH_OPERAND_REASON =
  'Raw tool input path operand has leading or trailing whitespace; the forwarded spelling would name a different filesystem path than the authorised one.';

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

export interface McpPermissionServerOptions {
  readonly permissionBroker: PermissionBroker;
  readonly daemonToken?: string;
  readonly getDaemonToken?: () => string | undefined;
  readonly maxRequestBodySize?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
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
  readonly trustContext?: TrustPolicyContext;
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
  readonly trustContext?: TrustPolicyContext;
  readonly onEvent?: PermissionEventListener;
}

export interface RegisteredMcpSessionSummary {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: AdapterId;
  readonly mcpSessionRole: McpSessionRole;
}

interface ActiveMcpSession {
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
  trustContext?: TrustPolicyContext;
  onEvent?: PermissionEventListener;
  readonly abortController: AbortController;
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

    // Register approve_tool strictly via server.registerTool (NEVER legacy server.tool(..., schema.shape, ...)).
    mcpServer.registerTool(
      PERMISSION_MCP_TOOL_NAME,
      {
        title: 'Approve Tool Execution',
        description: 'Request runtime permission approval from the Agent Delegate daemon.',
        inputSchema: ApproveToolInputSchema,
        outputSchema: ApproveToolOutputSchema,
      },
      async (args, extra) => {
        if (session.abortController.signal.aborted) {
          const denied: ApproveToolOutput = {
            behavior: 'deny',
            decision: 'deny',
            message: 'Session MCP token has been revoked.',
          };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
            structuredContent: denied,
          };
        }

        const category = categorizeTool(args.tool_name);
        const extracted = extractToolTargets(args.tool_name, args.input);

        // Optional TrustGuard pre-evaluation when trustContext is configured on the session.
        if (session.trustContext !== undefined) {
          const policy = evaluateTrustPolicy({
            toolName: args.tool_name,
            category,
            rawInput: args.input,
            targetPaths: extracted.targetPaths,
            ...(extracted.command !== undefined ? { command: extracted.command } : {}),
            context: session.trustContext,
          });

          if (policy.decision === 'allow') {
            const allowed: ApproveToolOutput = {
              behavior: 'allow',
              decision: 'allow_once',
              updatedInput: args.input,
            };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(allowed) }],
              structuredContent: allowed,
            };
          }

          if (policy.decision === 'deny') {
            const denied: ApproveToolOutput = {
              behavior: 'deny',
              decision: 'deny',
              message: policy.reason,
            };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
              structuredContent: denied,
            };
          }
        } else {
          // No trustContext configured: evaluateTrustPolicy is skipped, so apply its Layer 0
          // raw-identity guard here. The broker's grant keys are trim-normalized; a padded or
          // whitespace-bearing file_path/cwd operand would otherwise be authorized through (or
          // create) a grant for a different spelling than the one the adapter actually receives.
          // Benign operands are untouched and continue to interactive manual approval below.
          if (findAmbiguousRawPathOperand(args.input) !== null) {
            const denied: ApproveToolOutput = {
              behavior: 'deny',
              decision: 'deny',
              message: AMBIGUOUS_RAW_PATH_OPERAND_REASON,
            };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
              structuredContent: denied,
            };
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
          const allowed: ApproveToolOutput = {
            behavior: 'allow',
            decision: approval.decision,
            updatedInput: args.input,
          };
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(allowed) }],
            structuredContent: allowed,
          };
        }

        const denyMessage =
          typeof approval.reason === 'string' && approval.reason.trim().length > 0
            ? approval.reason.trim()
            : approval.expired
              ? 'Permission request expired before resolution.'
              : 'Permission denied.';
        const denied: ApproveToolOutput = {
          behavior: 'deny',
          decision: 'deny',
          message: denyMessage,
        };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(denied) }],
          structuredContent: denied,
        };
      },
    );

    return mcpServer;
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

    req.auth = {
      token: '[redacted]',
      clientId: session.sessionId,
      scopes: [PERMISSION_MCP_TOOL_NAME],
    };

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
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
    const mcpServer = this.createSessionMcpServer(session, request.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    const authInfo: AuthInfo = {
      token: '[redacted]',
      clientId: session.sessionId,
      scopes: [PERMISSION_MCP_TOOL_NAME],
    };

    try {
      await mcpServer.connect(transport);
      return await transport.handleRequest(request, {
        authInfo,
        ...(parsedBody !== undefined ? { parsedBody } : {}),
      });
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
