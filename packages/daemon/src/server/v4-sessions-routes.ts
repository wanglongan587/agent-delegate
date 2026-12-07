import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  EntityIdSchema,
  ForkNativeSessionRequestSchema,
  ForkNativeSessionResponseSchema,
  GetNativeSessionBriefingQuerySchema,
  GetNativeSessionBriefingResponseSchema,
  GetNativeSessionTranscriptQuerySchema,
  GetNativeSessionTranscriptResponseSchema,
  HandoffNativeSessionRequestSchema,
  HandoffNativeSessionResponseSchema,
  ListNativeSessionsQuerySchema,
  ListNativeSessionsResponseSchema,
  NativeSessionScanRootsConfigSchema,
  ReindexNativeSessionsRequestSchema,
  ReindexNativeSessionsResponseSchema,
  UpdateNativeSessionScanRootsRequestSchema,
} from '@agent-delegate/shared';
import type { z } from 'zod/v4';
import { StateRootSecurityError } from '../config/index.js';
import { WorktreeManagerError } from '../planner/index.js';
import { DaemonServiceError } from '../services/index.js';
import {
  type BriefingExtractor,
  classifySqliteError,
  type NativeSessionIndexer,
  type SafeForkService,
} from '../sessions/index.js';
import { HttpRequestError } from './http-utils.js';
import { redactSecrets, writeStderrLine } from './log-redaction.js';
import type {
  DaemonRequestContext,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

export interface V4SessionsRouteDeps {
  readonly nativeSessionIndexer: Pick<
    NativeSessionIndexer,
    'listSessions' | 'reindex' | 'getScanRoots' | 'updateScanRoots' | 'getTranscript'
  >;
  readonly safeForkService: Pick<SafeForkService, 'forkSession'>;
  readonly briefingExtractor: Pick<BriefingExtractor, 'getBriefing' | 'handoff'>;
  readonly defaultBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
}

const DEFAULT_V4_SESSIONS_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

const STATUS_503_CODES = new Set(['SQLITE_BUSY', 'INDEXER_DISPOSED']);

const STATUS_409_CODES = new Set([
  'PLANNER_AGENT_REQUIRED',
  'WORKTREE_CLEANED',
  'WORKTREE_NOT_ON_DISK',
  'MERGE_CONFLICT',
  'DIRTY_WORKING_TREE',
]);

const STATUS_404_CODES = new Set([
  'NOT_FOUND',
  'NATIVE_SESSION_NOT_FOUND',
  'NATIVE_SESSION_FILE_NOT_FOUND',
  'WORKSPACE_NOT_FOUND',
  'CHANNEL_NOT_FOUND',
  'ROSTER_AGENT_NOT_FOUND',
  'SCENARIO_PROFILE_NOT_FOUND',
]);

const STATUS_400_CODES = new Set([
  'NATIVE_RESUME_UNSUPPORTED',
  'INVALID_ROLE_FOR_SAFE_FORK',
  'WORKSPACE_PATH_REQUIRED',
  'VALIDATION_ERROR',
  'INVALID_QUERY',
  'INVALID_BODY',
  'INVALID_ID',
  'INVALID_PATH',
  'INVALID_CHANNEL_TYPE',
  'CHANNEL_WORKSPACE_MISMATCH',
  'ROSTER_AGENT_DISABLED',
  'BRIEFING_TOO_LARGE',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

function resolveServiceErrorStatus(code: string, fallbackStatusCode: number): number {
  if (STATUS_503_CODES.has(code)) {
    return 503;
  }
  if (STATUS_409_CODES.has(code)) {
    return 409;
  }
  if (STATUS_404_CODES.has(code) || code.endsWith('_NOT_FOUND')) {
    return 404;
  }
  if (STATUS_400_CODES.has(code)) {
    return 400;
  }
  return fallbackStatusCode;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRawSqliteError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  const msg = err instanceof Error ? err.message : '';
  return (
    code.startsWith('SQLITE_') ||
    code === 'ERR_SQLITE_ERROR' ||
    /\bSQLITE_(?:BUSY|CANTOPEN|CORRUPT|NOTADB)\b/i.test(msg)
  );
}

function mapV4SessionsError(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(
      resolveServiceErrorStatus(err.code, err.statusCode),
      err.code,
      err.message,
      {
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      },
    );
  }
  if (err instanceof WorktreeManagerError) {
    throw new HttpRequestError(
      resolveServiceErrorStatus(err.code, err.statusCode),
      err.code,
      err.message,
      {
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      },
    );
  }
  if (err instanceof StateRootSecurityError && CLIENT_SECURITY_CODES.has(err.code)) {
    const correlationId = randomUUID().replace(/-/g, '').slice(0, 12);
    const targetLabel =
      err.targetPath !== undefined && err.targetPath.trim().length > 0
        ? path.basename(err.targetPath.trim().replace(/[\\/]+$/, '')) || '<redacted>'
        : '<redacted>';
    const scrubbedStderrMsg =
      err.targetPath !== undefined && err.targetPath.length > 0
        ? err.message.split(err.targetPath).join(`<redacted>/${targetLabel}`)
        : err.message;
    writeStderrLine(
      process.stderr,
      redactSecrets(
        `agent-delegate-daemon diagnostic: correlationId=${correlationId} code=${err.code} target=${targetLabel} message=${scrubbedStderrMsg.replace(/\r\n?|\n/g, ' | ')}`,
      ),
    );
    const safeMessageByCode: Record<string, string> = {
      NOT_A_REGULAR_FILE: `Refusing to use non-regular file "${targetLabel}".`,
      SYMLINK_REJECTED: `Refusing symbolic link at "${targetLabel}".`,
      NOT_A_DIRECTORY: `Expected a directory for "${targetLabel}".`,
      WRONG_OWNER: `Unexpected filesystem owner for "${targetLabel}".`,
      INVALID_PATH: `Invalid path for "${targetLabel}".`,
    };
    throw new HttpRequestError(
      400,
      err.code,
      safeMessageByCode[err.code] ?? `Security validation failed (${err.code}).`,
      {
        details: {
          correlationId,
          target: targetLabel,
        },
        cause: err,
      },
    );
  }
  if (isRawSqliteError(err)) {
    const classified = classifySqliteError(err);
    const status = classified.code === 'SQLITE_BUSY' ? 503 : 500;
    throw new HttpRequestError(
      status,
      classified.code,
      classified.code === 'SQLITE_BUSY'
        ? 'SQLite database is busy; please retry.'
        : `SQLite storage error (${classified.code}).`,
      { cause: err },
    );
  }
  throw err;
}

function wrapHandler(fn: (ctx: DaemonRequestContext) => Promise<void> | void): DaemonRouteHandler {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (err) {
      mapV4SessionsError(err);
    }
  };
}

function parseWithSchema<T>(
  schema: z.ZodType<T>,
  rawInput: unknown,
  code: string,
  label: string,
): T {
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpRequestError(400, code, `Invalid ${label}.`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function requireParamId(ctx: DaemonRequestContext, name: string, label: string): string {
  return parseWithSchema(EntityIdSchema, ctx.params[name] ?? '', 'INVALID_ID', `${label} id`);
}

function ensureUniqueQueryParams(searchParams: URLSearchParams, keys: readonly string[]): void {
  for (const key of keys) {
    if (searchParams.getAll(key).length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate "${key}" query parameter.`);
    }
  }
}

/**
 * Registers the 8 M4 Native Sessions REST routes (`auth: 'daemon_bearer'`).
 */
export function createV4SessionsRoutes(
  deps: V4SessionsRouteDeps,
): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_V4_SESSIONS_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;

  return [
    // 1. List / Search Native Sessions (FTS5 trigram + short-CJK LIKE fallback)
    {
      method: 'GET',
      path: '/api/native-sessions',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const queryKeys = ['q', 'source', 'endReason', 'limit', 'offset'] as const;
        ensureUniqueQueryParams(ctx.searchParams, queryKeys);
        const rawQuery: Record<string, string> = {};
        for (const key of queryKeys) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          ListNativeSessionsQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'list native sessions query',
        );
        const result = deps.nativeSessionIndexer.listSessions(query);
        ctx.sendJson(200, ListNativeSessionsResponseSchema.parse(result));
      }),
    },

    // 2. Trigger Incremental / Full Reindex
    {
      method: 'POST',
      path: '/api/native-sessions/reindex',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({
          allowEmpty: true,
          maxBytes: smallMaxBytes,
        });
        if (rawBody !== undefined && !isPlainObject(rawBody)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Reindex request body must be a JSON object if provided.',
          );
        }
        const body =
          rawBody !== undefined
            ? parseWithSchema(
                ReindexNativeSessionsRequestSchema,
                rawBody,
                'INVALID_BODY',
                'reindex native sessions request',
              )
            : undefined;
        const result = await deps.nativeSessionIndexer.reindex(body);
        ctx.sendJson(200, ReindexNativeSessionsResponseSchema.parse(result));
      }),
    },

    // 3. Get Configured Scan Roots
    {
      method: 'GET',
      path: '/api/native-sessions/scan-roots',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const config = deps.nativeSessionIndexer.getScanRoots();
        ctx.sendJson(200, NativeSessionScanRootsConfigSchema.parse(config));
      }),
    },

    // 4. Update Scan Roots Configuration
    {
      method: 'PUT',
      path: '/api/native-sessions/scan-roots',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: smallMaxBytes });
        if (!isPlainObject(rawBody)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Scan roots request body must be a JSON object.',
          );
        }
        const body = parseWithSchema(
          UpdateNativeSessionScanRootsRequestSchema,
          rawBody,
          'INVALID_BODY',
          'update scan roots request',
        );
        const updated = deps.nativeSessionIndexer.updateScanRoots(body);
        ctx.sendJson(200, NativeSessionScanRootsConfigSchema.parse(updated));
      }),
    },

    // 5. Get Read-Only Normalized Transcript (with optional branchId)
    {
      method: 'GET',
      path: '/api/native-sessions/:id/transcript',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['branchId']);
        const sessionId = requireParamId(ctx, 'id', 'native session');
        const rawQuery: Record<string, string> = {};
        const branchIdParam = ctx.searchParams.get('branchId');
        if (branchIdParam !== null) {
          rawQuery['branchId'] = branchIdParam;
        }
        const query = parseWithSchema(
          GetNativeSessionTranscriptQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'native session transcript query',
        );
        const result = await deps.nativeSessionIndexer.getTranscript(sessionId, query.branchId);
        ctx.sendJson(200, GetNativeSessionTranscriptResponseSchema.parse(result));
      }),
    },

    // 6. Get Deterministic 2-4 KiB Context Briefing
    {
      method: 'GET',
      path: '/api/native-sessions/:id/briefing',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const queryKeys = ['targetWorkspaceId', 'branchId'] as const;
        ensureUniqueQueryParams(ctx.searchParams, queryKeys);
        const sessionId = requireParamId(ctx, 'id', 'native session');
        const rawQuery: Record<string, string> = {};
        for (const key of queryKeys) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          GetNativeSessionBriefingQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'native session briefing query',
        );
        const briefing = await deps.briefingExtractor.getBriefing({
          sessionId,
          ...(query.targetWorkspaceId !== undefined
            ? { targetWorkspaceId: query.targetWorkspaceId }
            : {}),
          ...(query.branchId !== undefined ? { branchId: query.branchId } : {}),
        });
        ctx.sendJson(200, GetNativeSessionBriefingResponseSchema.parse({ briefing }));
      }),
    },

    // 7. Safe Fork (Isolated Overlay + Worktree Migration)
    {
      method: 'POST',
      path: '/api/native-sessions/:id/fork',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const sessionId = requireParamId(ctx, 'id', 'native session');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          ForkNativeSessionRequestSchema,
          rawBody,
          'INVALID_BODY',
          'safe fork request',
        );
        const result = await deps.safeForkService.forkSession(sessionId, body);
        ctx.sendJson(
          body.targetChannelId === undefined ? 201 : 200,
          ForkNativeSessionResponseSchema.parse(result),
        );
      }),
    },

    // 8. Briefing Handoff to Target Workspace / Role Channel
    {
      method: 'POST',
      path: '/api/native-sessions/:id/handoff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const sessionId = requireParamId(ctx, 'id', 'native session');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          HandoffNativeSessionRequestSchema,
          rawBody,
          'INVALID_BODY',
          'handoff request',
        );
        const result = await deps.briefingExtractor.handoff(sessionId, body);
        ctx.sendJson(
          body.targetChannelId === undefined ? 201 : 200,
          HandoffNativeSessionResponseSchema.parse(result),
        );
      }),
    },
  ];
}
