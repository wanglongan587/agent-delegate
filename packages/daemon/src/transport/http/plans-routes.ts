import {
  ApprovePlanRequestSchema,
  ApprovePlanResponseSchema,
  CancelPlanRequestSchema,
  CancelPlanResponseSchema,
  ContinueSubtaskRequestSchema,
  CreatePlanPrRequestSchema,
  CreatePlanPrResponseSchema,
  EntityIdSchema,
  GetPlanDiffQuerySchema,
  GetSubtaskDiffQuerySchema,
  GetSubtaskLogsQuerySchema,
  ListPlansQuerySchema,
  ListPlansResponseSchema,
  MergePlanRequestSchema,
  MergePlanResponseSchema,
  PausePlanRequestSchema,
  PauseSubtaskRequestSchema,
  PlanDetailResponseSchema,
  PlanDiffResponseSchema,
  PlanReviewStateResponseSchema,
  PlanStateMutationResponseSchema,
  ReassignSubtaskRequestSchema,
  ResumePlanRequestSchema,
  SetHunkDecisionResponseSchema,
  SubtaskLogsResponseSchema,
  SubtaskMutationResponseSchema,
  decodeHunkId,
} from '@agent-delegate/contracts';
import type { z } from 'zod/v4';
import { StateRootSecurityError } from '../../config/index.js';
import type { PlanService } from '../../application/plans/index.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { DaemonServer } from './daemon-server.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface M5PlanRouteDeps {
  readonly plans: Pick<
    PlanService,
    | 'listPlans'
    | 'getPlan'
    | 'approvePlan'
    | 'pausePlan'
    | 'resumePlan'
    | 'cancelPlan'
    | 'getPlanDiff'
    | 'mergePlan'
    | 'createPlanPr'
    | 'pauseSubtask'
    | 'continueSubtask'
    | 'reassignSubtask'
    | 'getSubtaskDiff'
    | 'getSubtaskLogs'
    | 'setHunkDecision'
    | 'getPlanReviewState'
    | 'getPlanTrace'
    | 'listDeliberateDecisions'
    | 'upsertDeliberateDecision'
    | 'listTournaments'
    | 'createTournament'
    | 'promoteTournamentCandidate'
    | 'discardTournament'
  >;
  readonly defaultBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
}

const DEFAULT_M5_PLAN_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

function mapM5PlanError(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  if (err instanceof WorktreeManagerError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  if (err instanceof StateRootSecurityError && CLIENT_SECURITY_CODES.has(err.code)) {
    throw new HttpRequestError(400, err.code, err.message, {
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
      mapM5PlanError(err);
    }
  };
}

function parseWithSchema<T>(schema: z.ZodType<T>, rawInput: unknown, label: string): T {
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpRequestError(400, 'VALIDATION_ERROR', `Invalid ${label}.`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function requireParamId(ctx: DaemonRequestContext, name: string, label: string): string {
  return parseWithSchema(EntityIdSchema, ctx.params[name] ?? '', label);
}

function ensureUniqueQueryParams(searchParams: URLSearchParams, keys: readonly string[]): void {
  for (const key of keys) {
    if (searchParams.getAll(key).length > 1) {
      throw new HttpRequestError(400, 'VALIDATION_ERROR', `Duplicate "${key}" query parameter.`);
    }
  }
}

async function readValidatedOptionalBody<T>(
  ctx: DaemonRequestContext,
  schema: z.ZodType<T>,
  maxBytes: number,
  label: string,
): Promise<T> {
  const raw = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes });
  return parseWithSchema(schema, raw ?? {}, label);
}

/**
 * Builds the 14 W2-M5 Plan & Subtask REST route definitions (all authenticated via master `daemon_bearer`).
 */
export function createM5PlanRoutes(deps: M5PlanRouteDeps): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_M5_PLAN_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  const trnHandler = (
    fn: (id: string, body: unknown) => Promise<unknown>,
    k = 'id',
    maxBytes = smallMaxBytes,
    allowEmpty = false,
  ): DaemonRouteHandler =>
    wrapHandler(async (c) =>
      c.sendJson(
        200,
        await fn(requireParamId(c, k, k), await c.readJsonBody<unknown>({ allowEmpty, maxBytes })),
      ),
    );

  return [
    {
      method: 'GET',
      path: '/api/workspaces/:workspaceId/plans',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['workspaceId', 'plannerChannelId', 'status']);
        const workspaceId = requireParamId(ctx, 'workspaceId', 'workspaceId');
        const queryWorkspaceId = ctx.searchParams.get('workspaceId');
        if (queryWorkspaceId !== null && queryWorkspaceId !== workspaceId) {
          throw new HttpRequestError(
            400,
            'VALIDATION_ERROR',
            'Query workspaceId does not match path workspaceId.',
          );
        }
        const rawQuery: Record<string, string> = { workspaceId };
        const plannerChannelId = ctx.searchParams.get('plannerChannelId');
        if (plannerChannelId !== null) {
          rawQuery['plannerChannelId'] = plannerChannelId;
        }
        const status = ctx.searchParams.get('status');
        if (status !== null) {
          rawQuery['status'] = status;
        }
        const query = parseWithSchema(ListPlansQuerySchema, rawQuery, 'list plans query');
        const plans = deps.plans.listPlans(query);
        ctx.sendJson(200, ListPlansResponseSchema.parse({ plans }));
      }),
    },
    {
      method: 'GET',
      path: '/api/plans/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const detail = deps.plans.getPlan(planId);
        ctx.sendJson(200, PlanDetailResponseSchema.parse(detail));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/approve',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          ApprovePlanRequestSchema,
          smallMaxBytes,
          'approve plan request',
        );
        const result = await deps.plans.approvePlan(planId, body);
        ctx.sendJson(200, ApprovePlanResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/pause',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          PausePlanRequestSchema,
          smallMaxBytes,
          'pause plan request',
        );
        const result = await deps.plans.pausePlan(planId, body);
        ctx.sendJson(200, PlanStateMutationResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/resume',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          ResumePlanRequestSchema,
          smallMaxBytes,
          'resume plan request',
        );
        const result = await deps.plans.resumePlan(planId, body);
        ctx.sendJson(200, PlanStateMutationResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/cancel',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          CancelPlanRequestSchema,
          smallMaxBytes,
          'cancel plan request',
        );
        const result = await deps.plans.cancelPlan(planId, body);
        ctx.sendJson(200, CancelPlanResponseSchema.parse(result));
      }),
    },
    {
      method: 'GET',
      path: '/api/plans/:id/diff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['subtaskId', 'statOnly']);
        const planId = requireParamId(ctx, 'id', 'plan id');
        const rawQuery: Record<string, string> = {};
        const subtaskId = ctx.searchParams.get('subtaskId');
        if (subtaskId !== null) {
          rawQuery['subtaskId'] = subtaskId;
        }
        const statOnly = ctx.searchParams.get('statOnly');
        if (statOnly !== null) {
          rawQuery['statOnly'] = statOnly;
        }
        const query = parseWithSchema(GetPlanDiffQuerySchema, rawQuery, 'plan diff query');
        const diff = await deps.plans.getPlanDiff(planId, query);
        ctx.sendJson(200, PlanDiffResponseSchema.parse(diff));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/merge',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          MergePlanRequestSchema,
          smallMaxBytes,
          'merge plan request',
        );
        const result = await deps.plans.mergePlan(planId, body);
        ctx.sendJson(200, MergePlanResponseSchema.parse(result));
      }),
    },
    {
      // M1（07 §7）：hunk 级接受/拒绝决定（语义 = 合入时跳过）。hunkId = encodeURIComponent(hunkKey)。
      method: 'POST',
      path: '/api/plans/:id/hunks/:hunkId/decision',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const hunkId = ctx.params['hunkId'] ?? '';
        if (hunkId.trim().length === 0) {
          throw new HttpRequestError(400, 'VALIDATION_ERROR', 'hunkId is required.');
        }
        let hunkKey: string;
        try {
          hunkKey = decodeHunkId(hunkId);
        } catch {
          throw new HttpRequestError(
            400,
            'VALIDATION_ERROR',
            'hunkId is not a valid base64url token.',
          );
        }
        if (hunkKey.trim().length === 0) {
          throw new HttpRequestError(
            400,
            'VALIDATION_ERROR',
            'hunkId decodes to an empty hunkKey.',
          );
        }
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        const result = await deps.plans.setHunkDecision(planId, hunkKey, body ?? {});
        ctx.sendJson(200, SetHunkDecisionResponseSchema.parse(result));
      }),
    },
    {
      // M1（07 §7）：计划审阅态 = hunk 决定 + 合入前置检测（mainAhead / conflictFiles）。
      method: 'GET',
      path: '/api/plans/:id/review',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const result = await deps.plans.getPlanReviewState(planId);
        ctx.sendJson(200, PlanReviewStateResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/plans/:id/create-pr',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const planId = requireParamId(ctx, 'id', 'plan id');
        const body = await readValidatedOptionalBody(
          ctx,
          CreatePlanPrRequestSchema,
          defaultMaxBytes,
          'create PR request',
        );
        const result = await deps.plans.createPlanPr(planId, body);
        ctx.sendJson(200, CreatePlanPrResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/subtasks/:id/pause',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const subtaskId = requireParamId(ctx, 'id', 'subtask id');
        const body = await readValidatedOptionalBody(
          ctx,
          PauseSubtaskRequestSchema,
          smallMaxBytes,
          'pause subtask request',
        );
        const result = await deps.plans.pauseSubtask(subtaskId, body);
        ctx.sendJson(200, SubtaskMutationResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/subtasks/:id/continue',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const subtaskId = requireParamId(ctx, 'id', 'subtask id');
        const body = await readValidatedOptionalBody(
          ctx,
          ContinueSubtaskRequestSchema,
          defaultMaxBytes,
          'continue subtask request',
        );
        const result = await deps.plans.continueSubtask(subtaskId, body);
        ctx.sendJson(200, SubtaskMutationResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/subtasks/:id/reassign',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const subtaskId = requireParamId(ctx, 'id', 'subtask id');
        const raw = await ctx.readJsonBody<unknown>({
          allowEmpty: false,
          maxBytes: defaultMaxBytes,
        });
        const body = parseWithSchema(ReassignSubtaskRequestSchema, raw, 'reassign subtask request');
        const result = await deps.plans.reassignSubtask(subtaskId, body);
        ctx.sendJson(200, SubtaskMutationResponseSchema.parse(result));
      }),
    },
    {
      method: 'GET',
      path: '/api/subtasks/:id/diff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['statOnly']);
        const subtaskId = requireParamId(ctx, 'id', 'subtask id');
        const rawQuery: Record<string, string> = {};
        const statOnly = ctx.searchParams.get('statOnly');
        if (statOnly !== null) {
          rawQuery['statOnly'] = statOnly;
        }
        const query = parseWithSchema(GetSubtaskDiffQuerySchema, rawQuery, 'subtask diff query');
        const diff = await deps.plans.getSubtaskDiff(subtaskId, query);
        ctx.sendJson(200, PlanDiffResponseSchema.parse(diff));
      }),
    },
    {
      method: 'GET',
      path: '/api/subtasks/:id/logs',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['runId', 'attemptNumber', 'tailLines']);
        const subtaskId = requireParamId(ctx, 'id', 'subtask id');
        const rawQuery: Record<string, string> = {};
        const runId = ctx.searchParams.get('runId');
        if (runId !== null) {
          rawQuery['runId'] = runId;
        }
        const attemptNumber = ctx.searchParams.get('attemptNumber');
        if (attemptNumber !== null) {
          rawQuery['attemptNumber'] = attemptNumber;
        }
        const tailLines = ctx.searchParams.get('tailLines');
        if (tailLines !== null) {
          rawQuery['tailLines'] = tailLines;
        }
        const query = parseWithSchema(GetSubtaskLogsQuerySchema, rawQuery, 'subtask logs query');
        const logs = deps.plans.getSubtaskLogs(subtaskId, query);
        ctx.sendJson(200, SubtaskLogsResponseSchema.parse(logs));
      }),
    },
    {
      method: 'GET',
      path: '/api/plans/:id/trace',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) =>
        ctx.sendJson(200, deps.plans.getPlanTrace(requireParamId(ctx, 'id', 'plan id'))),
      ),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:workspaceId/decisions',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['status']);
        const wsId = requireParamId(ctx, 'workspaceId', 'workspaceId');
        const status = ctx.searchParams.get('status');
        ctx.sendJson(
          200,
          deps.plans.listDeliberateDecisions(wsId, status !== null ? { status } : {}),
        );
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:workspaceId/decisions',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const wsId = requireParamId(ctx, 'workspaceId', 'workspaceId');
        const raw = await ctx.readJsonBody<unknown>({ allowEmpty: false, maxBytes: smallMaxBytes });
        ctx.sendJson(200, deps.plans.upsertDeliberateDecision(wsId, raw));
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:workspaceId/tournaments',
      auth: 'daemon_bearer',
      handler: wrapHandler((c) =>
        c.sendJson(
          200,
          deps.plans.listTournaments(requireParamId(c, 'workspaceId', 'workspaceId')),
        ),
      ),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:workspaceId/tournaments',
      auth: 'daemon_bearer',
      handler: trnHandler(
        (id, b) => deps.plans.createTournament(id, b),
        'workspaceId',
        defaultMaxBytes,
      ),
    },
    {
      method: 'POST',
      path: '/api/tournaments/:id/promote',
      auth: 'daemon_bearer',
      handler: trnHandler((id, b) => deps.plans.promoteTournamentCandidate(id, b)),
    },
    {
      method: 'POST',
      path: '/api/tournaments/:id/discard',
      auth: 'daemon_bearer',
      handler: trnHandler(
        (id, b) => deps.plans.discardTournament(id, b),
        'id',
        smallMaxBytes,
        true,
      ),
    },
  ];
}

/**
 * Registers all 14 M5 Plan & Subtask REST routes on `DaemonServer` via `registerAuthenticatedRoute`.
 */
export function registerM5PlanRoutes(
  server: Pick<DaemonServer, 'registerAuthenticatedRoute'>,
  deps: M5PlanRouteDeps,
): void {
  for (const route of createM5PlanRoutes(deps)) {
    server.registerAuthenticatedRoute(route.method, route.path, route.handler);
  }
}
