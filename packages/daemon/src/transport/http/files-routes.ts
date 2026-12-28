import {
  EntityIdSchema,
  FileContentResponseSchema,
  FileSearchResponseSchema,
  FileTreeResponseSchema,
  GetWorkspaceFileContentQuerySchema,
  GetWorkspaceFileTreeQuerySchema,
  SearchWorkspaceFilesQuerySchema,
} from '@agent-delegate/contracts';
import type { z } from 'zod/v4';
import { StateRootSecurityError } from '../../config/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceFileServicePort as WorkspaceFileService } from '../../ports/local-fs.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface V4FileRouteDeps {
  readonly workspaceFiles: Pick<
    WorkspaceFileService,
    'getTree' | 'searchFiles' | 'getFileContent' | 'getRawImageFile'
  >;
}

function mapV4FileError(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  if (err instanceof StateRootSecurityError) {
    throw new HttpRequestError(403, err.code, err.message, {
      ...(err.targetPath !== undefined ? { details: { targetPath: err.targetPath } } : {}),
      cause: err,
    });
  }
  throw err;
}

function wrapHandler(fn: (ctx: DaemonRequestContext) => Promise<void> | void): DaemonRouteHandler {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (err) {
      mapV4FileError(err);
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
 * Registers the 4 File Workbench REST routes (`auth: 'daemon_bearer'`, strictly Bearer Header only).
 */
export function createV4FileRoutes(deps: V4FileRouteDeps): readonly DaemonRouteDefinition[] {
  return [
    // 1. Lazy single-level directory tree
    {
      method: 'GET',
      path: '/api/workspaces/:id/files/tree',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'dirPath']);
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawQuery: Record<string, string> = {};
        for (const key of ['channelId', 'dirPath'] as const) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          GetWorkspaceFileTreeQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'workspace file tree query',
        );
        const result = await deps.workspaceFiles.getTree(workspaceId, query);
        ctx.sendJson(200, FileTreeResponseSchema.parse(result));
      }),
    },

    // 2. Fuzzy / substring workspace file search
    {
      method: 'GET',
      path: '/api/workspaces/:id/files/search',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'q', 'limit']);
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawQuery: Record<string, string> = {};
        for (const key of ['channelId', 'q', 'limit'] as const) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          SearchWorkspaceFilesQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'workspace file search query',
        );
        const result = await deps.workspaceFiles.searchFiles(workspaceId, query);
        ctx.sendJson(200, FileSearchResponseSchema.parse(result));
      }),
    },

    // 3. Read file content or detect directory target
    {
      method: 'GET',
      path: '/api/workspaces/:id/files/content',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId']);
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawQuery: Record<string, string> = {};
        for (const key of ['channelId', 'path', 'subtaskId', 'runId'] as const) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          GetWorkspaceFileContentQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'workspace file content query',
        );
        const result = await deps.workspaceFiles.getFileContent(workspaceId, query);
        ctx.sendJson(200, FileContentResponseSchema.parse(result));
      }),
    },

    // 4. Safe binary image streaming (strictly Bearer Header auth, never ?token=)
    {
      method: 'GET',
      path: '/api/workspaces/:id/files/raw',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        if (ctx.searchParams.has('token')) {
          throw new HttpRequestError(
            400,
            'INVALID_QUERY',
            'Query string token authentication is forbidden; use Authorization: Bearer header.',
          );
        }
        ensureUniqueQueryParams(ctx.searchParams, ['channelId', 'path', 'subtaskId', 'runId']);
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawQuery: Record<string, string> = {};
        for (const key of ['channelId', 'path', 'subtaskId', 'runId'] as const) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          GetWorkspaceFileContentQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'workspace raw file query',
        );
        const result = await deps.workspaceFiles.getRawImageFile(workspaceId, query);
        if (ctx.res.writableEnded || ctx.res.destroyed) {
          return;
        }
        ctx.res.writeHead(200, {
          'Content-Type': result.mimeType,
          'Content-Length': result.sizeBytes,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        ctx.res.end(result.buffer);
      }),
    },
  ];
}
