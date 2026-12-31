import type { WorkspaceLessonsService } from '../../application/workspaces/workspace-lessons-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface WorkspaceLessonsRouteDeps {
  readonly workspaceLessons: Pick<
    WorkspaceLessonsService,
    'listLessons' | 'analyzeWorkspaceCorrections' | 'updateLessonStatus' | 'getPromptTelemetry'
  >;
}

const wrap =
  (fn: (ctx: DaemonRequestContext) => Promise<void> | void): DaemonRouteHandler =>
  async (ctx) => {
    try {
      await fn(ctx);
    } catch (err) {
      if (err instanceof HttpRequestError) throw err;
      if (err instanceof DaemonServiceError) {
        const opts =
          err.details !== undefined ? { details: err.details, cause: err } : { cause: err };
        throw new HttpRequestError(err.statusCode, err.code, err.message, opts);
      }
      throw err;
    }
  };

export function createLessonsRoutes(
  deps: WorkspaceLessonsRouteDeps,
): readonly DaemonRouteDefinition[] {
  const svc = deps.workspaceLessons;
  const maxBytes = 64 * 1024;
  return [
    {
      method: 'GET',
      path: '/api/workspaces/:id/lessons',
      auth: 'daemon_bearer',
      handler: wrap((ctx) => {
        if (ctx.searchParams.getAll('status').length > 1) {
          throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate status query parameter.');
        }
        const status = ctx.searchParams.get('status') ?? undefined;
        ctx.sendJson(
          200,
          svc.listLessons(ctx.params['id'] ?? '', status !== undefined ? { status } : {}),
        );
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:id/lessons/analyze',
      auth: 'daemon_bearer',
      handler: wrap(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes });
        ctx.sendJson(200, svc.analyzeWorkspaceCorrections(ctx.params['id'] ?? '', body));
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:id/lessons/:lessonId/status',
      auth: 'daemon_bearer',
      handler: wrap(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes });
        ctx.sendJson(
          200,
          svc.updateLessonStatus(ctx.params['id'] ?? '', ctx.params['lessonId'] ?? '', body),
        );
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:id/prompt-telemetry',
      auth: 'daemon_bearer',
      handler: wrap((ctx) => ctx.sendJson(200, svc.getPromptTelemetry(ctx.params['id'] ?? ''))),
    },
  ];
}
