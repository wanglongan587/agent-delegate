import fs from 'node:fs';
import path from 'node:path';
import {
  AbortDriverRunResponseSchema,
  CreateDriverRunResponseSchema,
  type DoctorReport,
  DriverRunDetailResponseSchema,
  ListPermissionsQuerySchema,
  ListPermissionsResponseSchema,
  permissionDecisionToStatus,
  PermissionRequestRecordSchema,
  ResolvePermissionRequestSchema,
  ResolvePermissionResponseSchema,
} from '@agent-delegate/contracts';
import { DriverRunServiceError, type DriverRunService } from '../../application/runs/index.js';
import { StateRootSecurityError } from '../../config/index.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { EventsLogRepositoryPort as EventsLogRepository } from '../../ports/repositories.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import type { CodexQuotaClientPort as CodexQuotaClient } from '../../ports/host-probe.js';
import type { DoctorService } from '../../application/doctor/doctor-service.js';
import type { McpHttpServerPort as McpPermissionServer } from './types.js';
import { SandboxError, type SandboxErrorCode } from '../../ports/workspace-vcs.js';
import { createDoctorRoutes } from './doctor-routes.js';
import { HttpRequestError } from './http-utils.js';
import { buildGetToolCallOutputHandler } from './run-tool-output-handler.js';
import type { DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface RunsRouteDeps {
  readonly doctor: Pick<DoctorService, 'getCachedReport' | 'getOrScan' | 'scan'>;
  readonly runs: Pick<
    DriverRunService,
    'abort' | 'create' | 'get' | 'listPermissions' | 'resolvePermission'
  > & {
    readonly getRuntimeSummary?: DriverRunService['getRuntimeSummary'];
    readonly getEventsForRun?: DriverRunService['getEventsForRun'];
  };
  readonly mcpServer: Pick<McpPermissionServer, 'handleNodeRequest'>;
  readonly quotaClient?: Pick<CodexQuotaClient, 'fetchQuota'>;
  readonly getLatestSeqId?: () => number;
  readonly getActivePlanRunsCount?: () => number;
  readonly getMobileGatewayStatus?: () =>
    import('@agent-delegate/contracts').MobileGatewayStatus | null;
  readonly eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>;
  readonly messagesRepo?: Pick<MessagesRepository, 'findById'>;
  readonly processRunsRepo?: Pick<ProcessRunsRepository, 'findById'>;
  readonly secretSource?: () => readonly (string | undefined)[];
  readonly smallBodyMaxBytes?: number;
  readonly driverRunBodyMaxBytes?: number;
  readonly defaultScanTimeoutMs?: number;
  readonly onDoctorReportReady?: (report: DoctorReport) => Promise<void> | void;
}

const DEFAULT_SMALL_BODY_MAX_BYTES = 4096;
const DEFAULT_DRIVER_RUN_BODY_MAX_BYTES = 1024 * 1024;

const CLIENT_SKILL_SANDBOX_CODES: ReadonlySet<SandboxErrorCode> = new Set<SandboxErrorCode>([
  'INVALID_SKILL',
  'MISSING_SKILL_MD',
  'INVALID_SKILL_NAME',
  'DUPLICATE_SKILL_NAME',
  'SKILL_PATH_ESCAPE',
]);

function invalidBody(message: string, details?: unknown): HttpRequestError {
  return new HttpRequestError(
    400,
    'INVALID_BODY',
    message,
    details !== undefined ? { details } : undefined,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryCanonicalize(resolvedPath: string): string {
  try {
    return fs.realpathSync(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function canonicalPath(rawPath: string): string {
  return tryCanonicalize(path.resolve(rawPath));
}

function skillPathCandidates(rawSkillPath: string): string[] {
  const resolved = path.resolve(rawSkillPath);
  return path.basename(resolved) === 'SKILL.md' ? [path.dirname(resolved)] : [resolved];
}

function buildRequestSkillPathSet(skillPaths: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>();
  for (const raw of skillPaths ?? []) {
    for (const candidate of skillPathCandidates(raw)) {
      set.add(canonicalPath(candidate));
    }
  }
  return set;
}

function isRequestSkillPath(
  targetPath: string | undefined,
  requestSkillPaths: ReadonlySet<string>,
): boolean {
  if (targetPath === undefined || requestSkillPaths.size === 0) {
    return false;
  }
  return requestSkillPaths.has(canonicalPath(targetPath));
}

function errorTargetPath(err: object): string | undefined {
  if ('targetPath' in err && typeof err.targetPath === 'string') {
    return err.targetPath;
  }
  return 'path' in err && typeof err.path === 'string' ? err.path : undefined;
}

function errorStringCode(err: object): string | undefined {
  return 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

function isRawErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    !(err instanceof SandboxError) &&
    !(err instanceof StateRootSecurityError) &&
    !(err instanceof DriverRunServiceError)
  );
}

function mapSandboxMountError(err: unknown, requestSkillPaths: ReadonlySet<string>): void {
  if (err instanceof SandboxError && CLIENT_SKILL_SANDBOX_CODES.has(err.code)) {
    throw invalidBody(err.message);
  }
  if (
    !(err instanceof StateRootSecurityError || isRawErrnoException(err)) ||
    !isRequestSkillPath(errorTargetPath(err), requestSkillPaths)
  ) {
    return;
  }
  const code = errorStringCode(err);
  if (
    code === 'INVALID_PATH' ||
    code === 'SYMLINK_REJECTED' ||
    code === 'NOT_A_DIRECTORY' ||
    code === 'NOT_A_REGULAR_FILE' ||
    code === 'WRONG_OWNER' ||
    code === 'ENOTDIR' ||
    code === 'ENAMETOOLONG' ||
    code === 'ENOENT'
  ) {
    throw invalidBody(err.message);
  }
}

function mapRunServiceError(err: unknown, requestSkillPaths: ReadonlySet<string>): never {
  if (err instanceof DriverRunServiceError) {
    switch (err.code) {
      case 'ADAPTER_UNAVAILABLE':
        throw new HttpRequestError(503, 'ADAPTER_UNAVAILABLE', err.message);
      case 'RUN_NOT_FOUND':
        throw new HttpRequestError(404, 'RUN_NOT_FOUND', err.message);
      case 'INVALID_CWD':
        throw new HttpRequestError(400, 'INVALID_CWD', err.message);
      case 'ROSTER_AGENT_NOT_FOUND':
        throw new HttpRequestError(404, 'ROSTER_AGENT_NOT_FOUND', err.message);
      case 'ROSTER_AGENT_DISABLED':
        throw new HttpRequestError(400, 'ROSTER_AGENT_DISABLED', err.message, {
          details: err.details,
        });
      case 'UNKNOWN_SKILL':
        throw new HttpRequestError(400, 'UNKNOWN_SKILL', err.message, {
          details: err.details,
        });
      case 'INVALID_REQUEST':
      default:
        throw invalidBody(err.message, err.details);
    }
  }
  mapSandboxMountError(err, requestSkillPaths);
  throw err;
}

function buildCreateDriverRunHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  const maxBytes = deps.driverRunBodyMaxBytes ?? DEFAULT_DRIVER_RUN_BODY_MAX_BYTES;
  return async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ maxBytes });
    const requestSkillPaths = buildRequestSkillPathSet(
      isPlainObject(body) && Array.isArray(body.skillPaths)
        ? body.skillPaths.filter((p): p is string => typeof p === 'string')
        : undefined,
    );
    let created;
    try {
      created = await deps.runs.create(body);
    } catch (err) {
      mapRunServiceError(err, requestSkillPaths);
    }
    ctx.sendJson(202, CreateDriverRunResponseSchema.parse(created));
  };
}

function buildGetDriverRunHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  return (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    const detail = deps.runs.get(runId);
    if (detail === null) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    ctx.sendJson(200, DriverRunDetailResponseSchema.parse(detail));
  };
}

function buildAbortDriverRunHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    let result;
    try {
      result = await deps.runs.abort(runId);
    } catch (err) {
      mapRunServiceError(err, new Set<string>());
    }
    ctx.sendJson(200, AbortDriverRunResponseSchema.parse(result));
  };
}

function buildListPermissionsHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  return (ctx) => {
    for (const key of ['status', 'runId', 'sessionId'] as const) {
      if (ctx.searchParams.getAll(key).length > 1) {
        throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate ${key} query parameter.`);
      }
    }
    const rawQuery = {
      status: ctx.searchParams.get('status') ?? undefined,
      runId: ctx.searchParams.get('runId') ?? undefined,
      sessionId: ctx.searchParams.get('sessionId') ?? undefined,
    };
    const parsed = ListPermissionsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid permissions query parameters.', {
        details: parsed.error.issues,
      });
    }
    const requests = deps.runs
      .listPermissions(parsed.data)
      .map((r) => PermissionRequestRecordSchema.parse(r));
    ctx.sendJson(200, ListPermissionsResponseSchema.parse({ requests }));
  };
}

function buildResolvePermissionHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  const maxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  return async (ctx) => {
    const requestId = ctx.params['requestId'];
    const body = await ctx.readJsonBody<unknown>({ maxBytes });
    if (!isPlainObject(body)) {
      throw invalidBody('Resolve permission request body must be a JSON object.');
    }
    const parsed = ResolvePermissionRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw invalidBody('Invalid resolve permission request body.', parsed.error.issues);
    }
    if (requestId === undefined || requestId.trim().length === 0) {
      throw new HttpRequestError(404, 'PERMISSION_NOT_FOUND', 'Missing permission request id.');
    }
    let result: ReturnType<RunsRouteDeps['runs']['resolvePermission']>;
    try {
      result = deps.runs.resolvePermission(requestId, parsed.data.decision, parsed.data.reason);
    } catch (err) {
      if (err instanceof DriverRunServiceError && err.code === 'DECISION_NOT_ALLOWED') {
        throw new HttpRequestError(400, err.code, err.message);
      }
      throw err;
    }
    if (result.status === 'not_found') {
      throw new HttpRequestError(
        404,
        'PERMISSION_NOT_FOUND',
        `Unknown permission request "${requestId}".`,
      );
    }
    if (result.status === 'already_resolved') {
      throw new HttpRequestError(
        409,
        'ALREADY_RESOLVED',
        `Permission request "${requestId}" is already resolved.`,
      );
    }
    const record = result.request;
    ctx.sendJson(
      200,
      ResolvePermissionResponseSchema.parse({
        requestId: record.id,
        decision: parsed.data.decision,
        status: permissionDecisionToStatus(parsed.data.decision),
      }),
    );
  };
}

function buildMcpHandler(deps: RunsRouteDeps): DaemonRouteHandler {
  return (ctx) => deps.mcpServer.handleNodeRequest(ctx.req, ctx.res);
}

export function createRunsRoutes(deps: RunsRouteDeps): DaemonRouteDefinition[] {
  return [
    ...createDoctorRoutes(deps),
    {
      method: 'POST',
      path: '/api/driver-runs',
      auth: 'daemon_bearer',
      handler: buildCreateDriverRunHandler(deps),
    },
    {
      method: 'GET',
      path: '/api/driver-runs/:runId',
      auth: 'daemon_bearer',
      handler: buildGetDriverRunHandler(deps),
    },
    {
      method: 'GET',
      path: '/api/driver-runs/:runId/tool-calls/:toolCallId/output',
      auth: 'daemon_bearer',
      handler: buildGetToolCallOutputHandler(deps),
    },
    {
      method: 'POST',
      path: '/api/driver-runs/:runId/abort',
      auth: 'daemon_bearer',
      handler: buildAbortDriverRunHandler(deps),
    },
    {
      method: 'GET',
      path: '/api/permissions',
      auth: 'daemon_bearer',
      handler: buildListPermissionsHandler(deps),
    },
    {
      method: 'POST',
      path: '/api/permissions/:requestId/resolve',
      auth: 'daemon_bearer',
      handler: buildResolvePermissionHandler(deps),
    },
    {
      method: ['POST', 'GET', 'DELETE'],
      path: '/mcp',
      auth: 'custom',
      handler: buildMcpHandler(deps),
    },
  ];
}
