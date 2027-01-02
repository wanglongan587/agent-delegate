import {
  SaveRoutingTeamRequestSchema,
  RoutingSelectionRequestSchema,
  ActiveRoutingGroupQuerySchema,
  ApplyCompiledRoutingRequestSchema,
  ApplyRecommendedTeamRequestSchema,
  CompileNaturalLanguageRoutingRequestSchema,
  DryRunRoutingRequestSchema,
  EntityIdSchema,
  RollbackRoutingGroupRequestSchema,
  UpsertRoutingGroupRequestSchema,
} from '@agent-delegate/contracts';
import type { z } from 'zod/v4';
import type { RoutingGroupService } from '../../application/routing/routing-group-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface V4RoutingRouteDeps {
  readonly routingGroups: RoutingGroupService;
  readonly defaultBodyMaxBytes?: number;
}

const DEFAULT_ROUTING_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB

function mapRoutingError(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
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
      mapRoutingError(err);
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

export function createV4RoutingRoutes(deps: V4RoutingRouteDeps): readonly DaemonRouteDefinition[] {
  const maxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_ROUTING_BODY_MAX_BYTES;

  return [
    {
      method: 'POST',
      path: '/api/routing-groups/team',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = parseWithSchema(
          SaveRoutingTeamRequestSchema,
          await ctx.readJsonBody({ maxBytes }),
          'INVALID_BODY',
          'team',
        );
        ctx.sendJson(200, deps.routingGroups.updateTeam(body));
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/selection',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = parseWithSchema(
          RoutingSelectionRequestSchema,
          await ctx.readJsonBody({ maxBytes }),
          'INVALID_BODY',
          'selection',
        );
        ctx.sendJson(200, deps.routingGroups.updateTeam(body));
      }),
    },
    {
      method: 'GET',
      path: '/api/routing-groups/active',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const rawWsId = ctx.searchParams.get('workspaceId') ?? undefined;
        const query = parseWithSchema(
          ActiveRoutingGroupQuerySchema,
          rawWsId !== undefined ? { workspaceId: rawWsId } : {},
          'INVALID_QUERY',
          'active routing group query',
        );
        const res = deps.routingGroups.getActiveGroup(query.workspaceId ?? null);
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'PUT',
      path: '/api/routing-groups/active',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          UpsertRoutingGroupRequestSchema,
          rawBody,
          'INVALID_BODY',
          'upsert routing group request',
        );
        const res = deps.routingGroups.upsertGroup(body);
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/compile-nl',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          CompileNaturalLanguageRoutingRequestSchema,
          rawBody,
          'INVALID_BODY',
          'compile natural language routing request',
        );
        const preview = await deps.routingGroups.compileNaturalLanguage(body);
        ctx.sendJson(200, preview);
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/apply-compiled',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          ApplyCompiledRoutingRequestSchema,
          rawBody,
          'INVALID_BODY',
          'apply compiled routing request',
        );
        const res = deps.routingGroups.applyCompiled(body);
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/dry-run',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          DryRunRoutingRequestSchema,
          rawBody,
          'INVALID_BODY',
          'dry-run routing request',
        );
        const res = await deps.routingGroups.dryRun(body);
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'GET',
      path: '/api/routing-groups/:id/revisions',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const groupId = parseWithSchema(
          EntityIdSchema,
          ctx.params['id'] ?? '',
          'INVALID_ID',
          'routing group id',
        );
        const res = deps.routingGroups.listRevisions(groupId);
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/:id/rollback',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const groupId = parseWithSchema(
          EntityIdSchema,
          ctx.params['id'] ?? '',
          'INVALID_ID',
          'routing group id',
        );
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          RollbackRoutingGroupRequestSchema,
          rawBody,
          'INVALID_BODY',
          'rollback routing group request',
        );
        const res = deps.routingGroups.rollbackToRevision(
          groupId,
          body.targetRevision,
          body.expectedRevision,
        );
        ctx.sendJson(200, res);
      }),
    },
    {
      method: 'POST',
      path: '/api/routing-groups/apply-recommended-team',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes });
        const body = parseWithSchema(
          ApplyRecommendedTeamRequestSchema,
          rawBody ?? {},
          'INVALID_BODY',
          'apply recommended team request',
        );
        const res = await deps.routingGroups.applyRecommendedTeam(
          body.workspaceId ?? null,
          body.expectedRevision,
        );
        ctx.sendJson(200, res);
      }),
    },
  ];
}
