import {
  type DoctorReport,
  DoctorReportSchema,
  DoctorScanRequestSchema,
  type MobileGatewayStatus,
  type QuotaSnapshot,
  RuntimeStatusResponseSchema,
} from '@agent-delegate/contracts';
import type { DriverRunService } from '../../application/runs/index.js';
import type { CodexQuotaClientPort as CodexQuotaClient } from '../../ports/host-probe.js';
import type { DoctorService } from '../../application/doctor/doctor-service.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface DoctorRouteDeps {
  readonly doctor: Pick<DoctorService, 'getCachedReport' | 'getOrScan' | 'scan'>;
  readonly runs?: {
    readonly getRuntimeSummary?: DriverRunService['getRuntimeSummary'];
  };
  readonly quotaClient?: Pick<CodexQuotaClient, 'fetchQuota'>;
  readonly getLatestSeqId?: () => number;
  readonly getActivePlanRunsCount?: () => number;
  readonly getMobileGatewayStatus?: () => MobileGatewayStatus | null;
  readonly smallBodyMaxBytes?: number;
  readonly defaultScanTimeoutMs?: number;
  readonly onDoctorReportReady?: (report: DoctorReport) => Promise<void> | void;
}

const DEFAULT_SMALL_BODY_MAX_BYTES = 4096;
const MAX_SCAN_TIMEOUT_MS = 120_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidBody(message: string, details?: unknown): HttpRequestError {
  return new HttpRequestError(
    400,
    'INVALID_BODY',
    message,
    details !== undefined ? { details } : undefined,
  );
}

function buildDoctorGetHandler(deps: DoctorRouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const cached = deps.doctor.getCachedReport();
    const report =
      cached ?? (await deps.doctor.getOrScan({ timeoutMs: deps.defaultScanTimeoutMs }));
    await deps.onDoctorReportReady?.(report);
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function buildDoctorScanHandler(deps: DoctorRouteDeps): DaemonRouteHandler {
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
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_SCAN_TIMEOUT_MS)
    ) {
      throw invalidBody(`timeoutMs must be a positive integer <= ${MAX_SCAN_TIMEOUT_MS}.`);
    }
    const report = await deps.doctor.scan({
      includeQuota: parsed.data?.includeQuota === true,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    await deps.onDoctorReportReady?.(report);
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function pickNewerQuota(a: QuotaSnapshot | null, b: QuotaSnapshot | null): QuotaSnapshot | null {
  if (a === null) return b;
  if (b === null) return a;
  const aTime = Date.parse(a.fetchedAt);
  const bTime = Date.parse(b.fetchedAt);
  if (Number.isFinite(bTime) && (!Number.isFinite(aTime) || bTime > aTime)) {
    return b;
  }
  return a;
}

function buildRuntimeStatusHandler(deps: DoctorRouteDeps): DaemonRouteHandler {
  let cachedQuotaSnapshot: QuotaSnapshot | null = null;
  let inflightQuotaFetch: Promise<QuotaSnapshot | null> | null = null;

  const getDoctorCachedQuota = (): QuotaSnapshot | null =>
    deps.doctor.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')?.quota ?? null;

  return async (ctx) => {
    const refreshValues = ctx.searchParams.getAll('refreshQuota');
    if (refreshValues.length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate refreshQuota query parameter.');
    }
    const rawRefresh = refreshValues[0];
    if (
      rawRefresh !== undefined &&
      rawRefresh !== '1' &&
      rawRefresh !== 'true' &&
      rawRefresh !== '0' &&
      rawRefresh !== 'false'
    ) {
      throw new HttpRequestError(
        400,
        'INVALID_QUERY',
        'Invalid refreshQuota query parameter: expected 1, 0, true, or false.',
      );
    }
    const refreshQuota = rawRefresh === '1' || rawRefresh === 'true';

    let codexQuota: QuotaSnapshot | null;
    if (refreshQuota && deps.quotaClient !== undefined) {
      if (inflightQuotaFetch === null) {
        const client = deps.quotaClient;
        const timeoutMs = deps.defaultScanTimeoutMs;
        inflightQuotaFetch = client
          .fetchQuota(timeoutMs !== undefined ? { timeoutMs } : {})
          .then((snapshot) => {
            cachedQuotaSnapshot = snapshot;
            return snapshot;
          })
          .catch(() => null)
          .finally(() => {
            inflightQuotaFetch = null;
          });
      }
      codexQuota = await inflightQuotaFetch;
    } else {
      codexQuota = pickNewerQuota(cachedQuotaSnapshot, getDoctorCachedQuota());
    }

    const summary = deps.runs?.getRuntimeSummary?.() ?? {
      activeRuns: 0,
      globalMaxParallel: 4,
      perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    };
    const latestSeqId = deps.getLatestSeqId ? deps.getLatestSeqId() : 0;
    const activePlanRuns = deps.getActivePlanRunsCount ? deps.getActivePlanRunsCount() : undefined;
    const mobileGateway = deps.getMobileGatewayStatus ? deps.getMobileGatewayStatus() : undefined;

    ctx.sendJson(
      200,
      RuntimeStatusResponseSchema.parse({
        activeRuns: summary.activeRuns,
        globalMaxParallel: summary.globalMaxParallel,
        perAdapterActive: summary.perAdapterActive,
        codexQuota,
        usage: summary.usage,
        latestSeqId,
        ...(activePlanRuns !== undefined ? { activePlanRuns } : {}),
        ...(mobileGateway !== undefined ? { mobileGateway } : {}),
      }),
    );
  };
}

export function createDoctorRoutes(deps: DoctorRouteDeps): DaemonRouteDefinition[] {
  return [
    {
      method: 'GET',
      path: '/api/doctor',
      auth: 'daemon_bearer',
      handler: buildDoctorGetHandler(deps),
    },
    {
      method: 'POST',
      path: '/api/doctor/scan',
      auth: 'daemon_bearer',
      handler: buildDoctorScanHandler(deps),
    },
    {
      method: 'GET',
      path: '/api/runtime/status',
      auth: 'daemon_bearer',
      handler: buildRuntimeStatusHandler(deps),
    },
  ];
}
