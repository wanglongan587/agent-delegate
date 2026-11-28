import {
  AbortDriverRunResponseSchema,
  CreateDriverRunResponseSchema,
  DoctorReportSchema,
  DoctorScanRequestSchema,
  DriverRunDetailResponseSchema,
  ListPermissionsQuerySchema,
  ListPermissionsResponseSchema,
  permissionDecisionToStatus,
  PermissionRequestRecordSchema,
  ResolvePermissionRequestSchema,
  ResolvePermissionResponseSchema,
} from '@agent-delegate/shared';
import { HttpRequestError } from './http-utils.js';
import { DriverRunServiceError, type DriverRunService } from './driver-run-service.js';
import { StateRootSecurityError } from '../config/index.js';
import { SandboxError, type SandboxErrorCode } from '../sandbox/types.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import type { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import type { DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface M5RouteDeps {
  readonly doctor: DoctorService;
  readonly runs: DriverRunService;
  /** Must be constructed with `daemonToken` so `/mcp` rejects the master token with 403 and unknown tokens with 401. */
  readonly mcpServer: McpPermissionServer;
  /** Max bytes for small JSON bodies (doctor scan, permission resolve). Defaults to 4096. */
  readonly smallBodyMaxBytes?: number;
  /** Max bytes for `POST /api/driver-runs` bodies (default 1 MiB). */
  readonly driverRunBodyMaxBytes?: number;
  /** Default probe timeout for `POST /api/doctor/scan` without `timeoutMs` (default 10000). */
  readonly defaultScanTimeoutMs?: number;
}

const DEFAULT_SMALL_BODY_MAX_BYTES = 4096;
const DEFAULT_DRIVER_RUN_BODY_MAX_BYTES = 1024 * 1024;
const MAX_SCAN_TIMEOUT_MS = 120_000;

function invalidBody(message: string, details?: unknown): HttpRequestError {
  return new HttpRequestError(400, 'INVALID_BODY', message, details !== undefined ? { details } : undefined);
}

/**
 * Sandbox rejection codes that describe an invalid client-supplied skill specification
 * (non-existent path, missing SKILL.md, unsafe name, duplicate, escape/symlink/ownership
 * refusal). These are request problems, not daemon faults.
 */
const CLIENT_SKILL_SANDBOX_CODES: ReadonlySet<SandboxErrorCode> = new Set<SandboxErrorCode>([
  'INVALID_SKILL',
  'MISSING_SKILL_MD',
  'INVALID_SKILL_NAME',
  'DUPLICATE_SKILL_NAME',
  'SKILL_PATH_ESCAPE',
]);

/**
 * Typed sandbox rejections of client-supplied mount inputs (skillPaths today) surface from
 * `mountSession` as `SandboxError` / `StateRootSecurityError`. They must be client errors
 * (400 INVALID_BODY naming the offending path), never unhandled 500s. Everything else —
 * including `SANDBOX_CORRUPTED`, git/baseline failures and raw filesystem errors — stays a
 * genuine internal error so real faults are not masked as 400s.
 */
function mapSandboxMountError(err: unknown): void {
  if (err instanceof SandboxError && CLIENT_SKILL_SANDBOX_CODES.has(err.code)) {
    throw invalidBody(err.message);
  }
  if (
    err instanceof StateRootSecurityError &&
    (err.code === 'INVALID_PATH' ||
      err.code === 'SYMLINK_REJECTED' ||
      err.code === 'NOT_A_DIRECTORY' ||
      err.code === 'NOT_A_REGULAR_FILE' ||
      err.code === 'WRONG_OWNER')
  ) {
    throw invalidBody(err.message);
  }
}

function mapRunServiceError(err: unknown): never {
  if (err instanceof DriverRunServiceError) {
    switch (err.code) {
      case 'ADAPTER_UNAVAILABLE':
        throw new HttpRequestError(503, 'ADAPTER_UNAVAILABLE', err.message);
      case 'RUN_NOT_FOUND':
        throw new HttpRequestError(404, 'RUN_NOT_FOUND', err.message);
      case 'INVALID_REQUEST':
      default:
        throw invalidBody(err.message, err.details);
    }
  }
  mapSandboxMountError(err);
  throw err;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildDoctorGetHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const cached = deps.doctor.getCachedReport();
    // Orchestrator decision: a missing cached report triggers an on-demand scan (single-flight),
    // never a 503, so `GET /api/doctor` always answers 200 with a `DoctorReport`.
    const report = cached ?? (await deps.doctor.getOrScan({ timeoutMs: deps.defaultScanTimeoutMs }));
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function buildDoctorScanHandler(deps: M5RouteDeps): DaemonRouteHandler {
  const maxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  return async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes });
    if (body !== undefined && !isPlainObject(body)) {
      throw invalidBody('Doctor scan request body must be a JSON object if provided.');
    }
    const parsed = DoctorScanRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw invalidBody('Invalid doctor scan request body.', parsed.error.issues);
    }
    const timeoutMs = parsed.data?.timeoutMs ?? deps.defaultScanTimeoutMs;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_SCAN_TIMEOUT_MS)) {
      throw invalidBody(`timeoutMs must be a positive integer <= ${MAX_SCAN_TIMEOUT_MS}.`);
    }
    const report = await deps.doctor.scan({
      includeQuota: parsed.data?.includeQuota === true,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function buildCreateDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
  const maxBytes = deps.driverRunBodyMaxBytes ?? DEFAULT_DRIVER_RUN_BODY_MAX_BYTES;
  return async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ maxBytes });
    let created;
    try {
      created = await deps.runs.create(body);
    } catch (err) {
      mapRunServiceError(err);
    }
    ctx.sendJson(202, CreateDriverRunResponseSchema.parse(created));
  };
}

function buildGetDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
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

function buildAbortDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    let result;
    try {
      result = await deps.runs.abort(runId);
    } catch (err) {
      mapRunServiceError(err);
    }
    ctx.sendJson(200, AbortDriverRunResponseSchema.parse(result));
  };
}

function buildListPermissionsHandler(deps: M5RouteDeps): DaemonRouteHandler {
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
    const requests = deps.runs.listPermissions(parsed.data).map((r) => PermissionRequestRecordSchema.parse(r));
    ctx.sendJson(200, ListPermissionsResponseSchema.parse({ requests }));
  };
}

function buildResolvePermissionHandler(deps: M5RouteDeps): DaemonRouteHandler {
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
    const result = deps.runs.resolvePermission(requestId, parsed.data.decision, parsed.data.reason);
    if (result.status === 'not_found') {
      throw new HttpRequestError(404, 'PERMISSION_NOT_FOUND', `Unknown permission request "${requestId}".`);
    }
    if (result.status === 'already_resolved') {
      throw new HttpRequestError(409, 'ALREADY_RESOLVED', `Permission request "${requestId}" is already resolved.`);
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

function buildMcpHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return (ctx) => deps.mcpServer.handleNodeRequest(ctx.req, ctx.res);
}

/**
 * Builds the M5 route table (authenticated via master bearer unless `auth: 'custom'`):
 *
 * | Method | Path | Status codes |
 * |---|---|---|
 * | GET | `/api/doctor` | 200 |
 * | POST | `/api/doctor/scan` | 200, 400 INVALID_BODY / INVALID_JSON |
 * | POST | `/api/driver-runs` | 202, 400 INVALID_BODY, 503 ADAPTER_UNAVAILABLE |
 * | GET | `/api/driver-runs/:runId` | 200, 404 RUN_NOT_FOUND |
 * | POST | `/api/driver-runs/:runId/abort` | 200, 404 RUN_NOT_FOUND |
 * | GET | `/api/permissions` | 200, 400 INVALID_QUERY |
 * | POST | `/api/permissions/:requestId/resolve` | 200, 400, 404 PERMISSION_NOT_FOUND, 409 ALREADY_RESOLVED |
 * | POST/GET/DELETE | `/mcp` (custom auth) | 401, 403 (inside `McpPermissionServer`), 200, 405 |
 */
export function createM5Routes(deps: M5RouteDeps): DaemonRouteDefinition[] {
  return [
    { method: 'GET', path: '/api/doctor', auth: 'daemon_bearer', handler: buildDoctorGetHandler(deps) },
    { method: 'POST', path: '/api/doctor/scan', auth: 'daemon_bearer', handler: buildDoctorScanHandler(deps) },
    { method: 'POST', path: '/api/driver-runs', auth: 'daemon_bearer', handler: buildCreateDriverRunHandler(deps) },
    { method: 'GET', path: '/api/driver-runs/:runId', auth: 'daemon_bearer', handler: buildGetDriverRunHandler(deps) },
    {
      method: 'POST',
      path: '/api/driver-runs/:runId/abort',
      auth: 'daemon_bearer',
      handler: buildAbortDriverRunHandler(deps),
    },
    { method: 'GET', path: '/api/permissions', auth: 'daemon_bearer', handler: buildListPermissionsHandler(deps) },
    {
      method: 'POST',
      path: '/api/permissions/:requestId/resolve',
      auth: 'daemon_bearer',
      handler: buildResolvePermissionHandler(deps),
    },
    { method: ['POST', 'GET', 'DELETE'], path: '/mcp', auth: 'custom', handler: buildMcpHandler(deps) },
  ];
}
