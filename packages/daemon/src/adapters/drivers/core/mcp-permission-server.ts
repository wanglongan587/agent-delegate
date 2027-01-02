import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type AdapterId,
  AdapterIdSchema,
  type DelegateSubtaskInput,
  type DelegateSubtaskOutput,
  EntityIdSchema,
  EXECUTOR_MCP_TOOL_NAMES,
  type InspectSubtaskInput,
  type InspectSubtaskOutput,
  type ListRosterAgentsInput,
  type ListRosterAgentsOutput,
  type McpSessionRole,
  McpSessionRoleSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  type ProposePlanInput,
  type ProposePlanOutput,
  READONLY_MCP_TOOL_NAMES,
  type ReadReviewFileInput,
  type ReadReviewFileOutput,
  type ReportSubtaskImpedimentInput,
  type ReportSubtaskImpedimentOutput,
  type ReviewSubtaskInput,
  type ReviewSubtaskOutput,
  type SearchWorkspaceReadonlyInput,
  type SearchWorkspaceReadonlyOutput,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  type UpdatePlanDagInput,
  type UpdatePlanDagOutput,
} from '@agent-delegate/contracts';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { assertSafeSessionId } from '../../../domain/runs/session-and-failure-policy.js';
import type { McpReviewVerificationContextPort } from '../../../ports/runtime.js';
import {
  compactMcpToolsListForAntigravity,
  createAntigravityToolsListRewriteResponse,
  isJsonRpcToolsListRequest,
} from './mcp-antigravity-schema-compactor.js';
import {
  constantTimeEqualStrings,
  createWebJsonError,
  evaluateRestrictedPlannerToolGuard,
  isReadonlyFileToolEligible,
  NodeJsonBodyError,
  readNodeJsonBody,
  writeNodeJsonError,
} from './mcp-http-guards.js';
import { buildSessionMcpServer } from './mcp-session-tool-registry.js';
import type { PermissionBroker, PermissionEventListener } from './permission-broker.js';
import type { PermissionPolicyContext } from './permission-policy.js';
import { McpAuthConfigError } from './types.js';

const DEFAULT_MAX_REQUEST_BODY_SIZE = 1 * 1024 * 1024; // 1 MiB
const BEARER_HEADER_REGEX = /^Bearer ([\x21-\x7e]+)$/;
const PRINTABLE_ASCII_TOKEN_REGEX = /^[\x21-\x7e]{1,512}$/;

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
  readonly readTaskRecord?: (
    input: import('@agent-delegate/contracts').ReadTaskRecordInput,
    session: ActiveMcpSession,
  ) => Promise<import('@agent-delegate/contracts').ReadTaskRecordOutput>;
  readonly reportSubtaskImpediment?: (
    input: ReportSubtaskImpedimentInput,
    session: ActiveMcpSession,
  ) => Promise<ReportSubtaskImpedimentOutput>;
  readonly readReviewFile?: (
    input: ReadReviewFileInput,
    session: ActiveMcpSession,
  ) => Promise<ReadReviewFileOutput>;
  readonly searchWorkspaceReadonly?: (
    input: SearchWorkspaceReadonlyInput,
    session: ActiveMcpSession,
  ) => Promise<SearchWorkspaceReadonlyOutput>;
}

interface McpPermissionServerOptions {
  readonly permissionBroker: PermissionBroker;
  readonly daemonToken?: string;
  readonly getDaemonToken?: () => string | undefined;
  readonly maxRequestBodySize?: number;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly plannerToolHandlers?: PlannerMcpToolHandlers;
}

interface McpSessionRegistration {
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
  readonly taskMessageId?: number | null;
  readonly reviewContext?: McpReviewVerificationContextPort | null;
  readonly onEvent?: PermissionEventListener;
}

interface McpSessionRunUpdate {
  readonly runId?: string;
  readonly processRunId?: string | null;
  readonly workspaceId?: string | null;
  readonly channelId?: string | null;
  readonly subtaskId?: string | null;
  readonly agentId?: string | null;
  readonly mcpSessionRole?: McpSessionRole;
  readonly trustContext?: PermissionPolicyContext;
  readonly taskMessageId?: number | null;
  readonly reviewContext?: McpReviewVerificationContextPort | null;
  readonly onEvent?: PermissionEventListener;
}

interface RegisteredMcpSessionSummary {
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
  taskMessageId?: number;
  reviewContext?: McpReviewVerificationContextPort;
  onEvent?: PermissionEventListener;
  readonly abortController: AbortController;
}

type AuthOutcome =
  | { readonly ok: true; readonly session: ActiveMcpSession }
  | { readonly ok: false; readonly status: 401 | 403; readonly message: string };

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
    const taskMessageId =
      config.taskMessageId !== undefined
        ? config.taskMessageId
        : previous &&
            previous.runId === validRunId &&
            previous.adapterId === validAdapterId &&
            previous.workspaceId === config.workspaceId &&
            previous.channelId === config.channelId &&
            previous.agentId === config.agentId &&
            previous.mcpSessionRole === mcpSessionRole
          ? previous.taskMessageId
          : undefined;
    const resolvedReviewContext =
      config.reviewContext !== undefined
        ? (config.reviewContext ?? undefined)
        : previous !== undefined &&
            previous.runId === validRunId &&
            previous.adapterId === validAdapterId
          ? previous.reviewContext
          : undefined;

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
      ...(taskMessageId != null ? { taskMessageId } : {}),
      ...(resolvedReviewContext !== undefined ? { reviewContext: resolvedReviewContext } : {}),
      ...(config.onEvent !== undefined ? { onEvent: config.onEvent } : {}),
      abortController: new AbortController(),
    });
  }

  updateSessionRun(sessionId: string, update: McpSessionRunUpdate): boolean {
    const session = this.sessionsById.get(sessionId);
    if (session === undefined) {
      return false;
    }
    if (update.taskMessageId != null) session.taskMessageId = update.taskMessageId;
    else if (
      update.taskMessageId === null ||
      (update.runId !== undefined && update.runId !== session.runId) ||
      (update.channelId !== undefined && update.channelId !== session.channelId) ||
      (update.workspaceId !== undefined && update.workspaceId !== session.workspaceId) ||
      (update.agentId !== undefined && update.agentId !== session.agentId) ||
      (update.mcpSessionRole !== undefined && update.mcpSessionRole !== session.mcpSessionRole)
    )
      delete session.taskMessageId;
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
    if (update.reviewContext !== undefined) {
      if (update.reviewContext === null) {
        delete session.reviewContext;
      } else {
        session.reviewContext = update.reviewContext;
      }
    }
    if (update.onEvent !== undefined) {
      session.onEvent = update.onEvent;
    }
    return true;
  }

  hasSession(sessionId: string): boolean {
    return this.sessionsById.has(sessionId);
  }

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

    const masterToken = this.resolveDaemonToken();
    if (masterToken !== undefined && constantTimeEqualStrings(presentedToken, masterToken)) {
      return {
        ok: false,
        status: 403,
        message:
          'Forbidden: master daemon token is not allowed on /mcp; use a session-scoped MCP token.',
      };
    }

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
    return buildSessionMcpServer({
      serverName: this.serverName,
      serverVersion: this.serverVersion,
      permissionBroker: this.permissionBroker,
      ...(this.plannerToolHandlers !== undefined
        ? { plannerToolHandlers: this.plannerToolHandlers }
        : {}),
      session,
      ...(disconnectSignal !== undefined ? { disconnectSignal } : {}),
    });
  }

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
      writeNodeJsonError(res, 405, -32000, `Method Not Allowed: ${method}.`, {
        Allow: 'POST, DELETE',
      });
      return;
    }

    const session = authResult.session;
    let effectiveBody = parsedBody;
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
          writeNodeJsonError(
            res,
            400,
            -32700,
            'Bad Request: failed to process MCP JSON-RPC request.',
          );
          return;
        }
      }
    }
    if (effectiveBody !== undefined) {
      const { mcpSessionRole: role, subtaskId } = session;
      const allowReadonly =
        isReadonlyFileToolEligible(session.trustContext) &&
        this.plannerToolHandlers?.readReviewFile !== undefined;
      const guard = evaluateRestrictedPlannerToolGuard(
        effectiveBody,
        role,
        subtaskId,
        allowReadonly,
      );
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

    const disconnectController = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) {
        disconnectController.abort(new Error('MCP HTTP client disconnected before response.'));
      }
    };
    res.once('close', onClose);

    const mcpServer = this.createSessionMcpServer(session, disconnectController.signal);
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    const scopes = this.buildSessionScopes(session);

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
        writeNodeJsonError(
          res,
          400,
          -32700,
          'Bad Request: failed to process MCP JSON-RPC request.',
        );
      }
    } finally {
      res.off('close', onClose);
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  }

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
      return createWebJsonError(405, -32000, `Method Not Allowed: ${method}.`, {
        Allow: 'POST, DELETE',
      });
    }

    const session = authResult.session;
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
      const { mcpSessionRole: role, subtaskId } = session;
      const allowReadonly =
        isReadonlyFileToolEligible(session.trustContext) &&
        this.plannerToolHandlers?.readReviewFile !== undefined;
      const guard = evaluateRestrictedPlannerToolGuard(guardBody, role, subtaskId, allowReadonly);
      if (guard.blocked) {
        return new Response(JSON.stringify(guard.responsePayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const mcpServer = this.createSessionMcpServer(session, request.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: this.maxRequestBodySize,
    });

    const scopes = this.buildSessionScopes(session);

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

  private buildSessionScopes(session: ActiveMcpSession): string[] {
    const scopes: string[] = [PERMISSION_MCP_TOOL_NAME];
    if (session.mcpSessionRole === 'planner') {
      scopes.push(...PLANNER_MCP_TOOL_NAMES);
    } else if (
      session.mcpSessionRole === 'executor' &&
      session.subtaskId !== null &&
      this.plannerToolHandlers?.reportSubtaskImpediment !== undefined
    ) {
      scopes.push(...EXECUTOR_MCP_TOOL_NAMES);
    }
    if (
      isReadonlyFileToolEligible(session.trustContext) &&
      this.plannerToolHandlers?.readReviewFile !== undefined
    ) {
      scopes.push(...READONLY_MCP_TOOL_NAMES);
    }
    return scopes;
  }
}
