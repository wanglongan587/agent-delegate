import {
  AdapterIdSchema,
  AgentMemoResponseSchema,
  DeleteRosterAgentResponseSchema,
  DeleteSkillResponseSchema,
  DeleteWorkspaceResponseSchema,
  ImportLocalSkillsResponseSchema,
  InitPresetsRequestSchema,
  InitPresetsResponseSchema,
  ListRosterAgentsResponseSchema,
  ListSkillsResponseSchema,
  ListWorkspacesResponseSchema,
  RosterAgentResponseSchema,
  ScanLocalSkillsResponseSchema,
  SkillDetailResponseSchema,
  supportsPlannerMcp,
  SyncWorkspaceMemoryResponseSchema,
  WorkspaceMemoryResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/contracts';
import { StateRootSecurityError } from '../../config/index.js';
import type { DoctorService } from '../../application/doctor/doctor-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { SkillServicePort as SkillService } from '../../ports/local-fs.js';
import {
  type PresetInitializer,
  type RosterService,
  type WorkspaceService,
} from '../../application/workspaces/index.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface M3RouteDeps {
  readonly automaticMemory?: Pick<
    import('../../application/workspaces/automatic-memory-service.js').AutomaticMemoryService,
    'read' | 'change' | 'conflicts'
  >;
  readonly workspaces: Pick<
    WorkspaceService,
    | 'listWorkspaces'
    | 'getWorkspace'
    | 'createWorkspace'
    | 'updateWorkspace'
    | 'deleteWorkspace'
    | 'getWorkspaceMemory'
    | 'updateWorkspaceMemory'
    | 'syncWorkspaceMemory'
  >;
  readonly roster: Pick<
    RosterService,
    | 'listAgents'
    | 'getAgent'
    | 'createAgent'
    | 'updateAgent'
    | 'deleteAgent'
    | 'getAgentMemo'
    | 'updateAgentMemo'
  >;
  readonly skills: Pick<
    SkillService,
    | 'listSkills'
    | 'getSkillDetail'
    | 'createSkill'
    | 'updateSkill'
    | 'deleteSkill'
    | 'scanLocalSkills'
    | 'importLocalSkills'
  >;
  readonly doctor: Pick<DoctorService, 'getCachedReport' | 'getOrScan' | 'scan'>;
  readonly presets: Pick<PresetInitializer, 'initialize'> &
    Partial<Pick<PresetInitializer, 'waitForStartup'>>;
  readonly defaultBodyMaxBytes?: number;
  readonly memoryBodyMaxBytes?: number;
  readonly skillBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
  readonly defaultScanTimeoutMs?: number;
}

const DEFAULT_M3_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MEMORY_BODY_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB (accommodates JSON-escaped 1 MiB Markdown)
const DEFAULT_SKILL_BODY_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB (1 MiB SKILL.md + templates)
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapM3Error(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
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
      mapM3Error(err);
    }
  };
}

function requireParam(ctx: DaemonRequestContext, name: string): string {
  return ctx.params[name] ?? '';
}

async function ensureDoctorReadyForPlannerBinding(
  deps: Pick<M3RouteDeps, 'doctor' | 'roster'>,
  body: unknown,
  existingAgentId?: string,
): Promise<void> {
  if (deps.doctor.getCachedReport() !== null || !isPlainObject(body)) {
    return;
  }
  const existing =
    existingAgentId !== undefined
      ? (() => {
          try {
            return deps.roster.getAgent(existingAgentId);
          } catch {
            return null;
          }
        })()
      : null;
  const rawCanDelegate = body['canDelegate'];
  const effectiveCanDelegate =
    typeof rawCanDelegate === 'boolean'
      ? rawCanDelegate
      : existing !== null
        ? existing.canDelegate
        : true;
  if (!effectiveCanDelegate) {
    return;
  }
  const rawAdapterId = body['adapterId'];
  const candidateAdapter = rawAdapterId !== undefined ? rawAdapterId : existing?.adapterId;
  const parsedAdapter = AdapterIdSchema.safeParse(candidateAdapter);
  if (!parsedAdapter.success || supportsPlannerMcp(parsedAdapter.data, null)) {
    return;
  }
  await deps.doctor.getOrScan().catch(() => null);
}

/**
 * Builds the W2-M3 REST route table (all endpoints authenticated via master `daemon_bearer`).
 */
export function createM3Routes(deps: M3RouteDeps): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_M3_BODY_MAX_BYTES;
  const memoryMaxBytes = deps.memoryBodyMaxBytes ?? DEFAULT_MEMORY_BODY_MAX_BYTES;
  const skillMaxBytes = deps.skillBodyMaxBytes ?? DEFAULT_SKILL_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;

  return [
    // Workspaces
    {
      method: 'GET',
      path: '/api/workspaces',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const workspaces = deps.workspaces.listWorkspaces();
        const memoryConflicts = deps.automaticMemory?.conflicts();
        ctx.sendJson(
          200,
          ListWorkspacesResponseSchema.parse({
            workspaces,
            ...(memoryConflicts?.length ? { memoryConflicts } : {}),
          }),
        );
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const workspace = deps.workspaces.createWorkspace(body);
        ctx.sendJson(201, WorkspaceResponseSchema.parse({ workspace }));
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const workspace = deps.workspaces.getWorkspace(requireParam(ctx, 'id'));
        ctx.sendJson(200, WorkspaceResponseSchema.parse({ workspace }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/workspaces/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const workspace = deps.workspaces.updateWorkspace(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, WorkspaceResponseSchema.parse({ workspace }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/workspaces/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const deleted = await deps.workspaces.deleteWorkspace(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteWorkspaceResponseSchema.parse(deleted));
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:id/automatic-memory',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        if (!deps.automaticMemory)
          throw new HttpRequestError(503, 'MEMORY_DISABLED', 'Automatic memory is unavailable');
        ctx.sendJson(200, deps.automaticMemory.read(requireParam(ctx, 'id')));
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:id/automatic-memory',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        if (!deps.automaticMemory)
          throw new HttpRequestError(503, 'MEMORY_DISABLED', 'Automatic memory is unavailable');
        const body = await ctx.readJsonBody<unknown>({ maxBytes: 64 * 1024 });
        ctx.sendJson(200, await deps.automaticMemory.change(requireParam(ctx, 'id'), body));
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:id/memory',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const memory = deps.workspaces.getWorkspaceMemory(requireParam(ctx, 'id'));
        ctx.sendJson(200, WorkspaceMemoryResponseSchema.parse({ memory }));
      }),
    },
    {
      method: 'PUT',
      path: '/api/workspaces/:id/memory',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const memory = deps.workspaces.updateWorkspaceMemory(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, WorkspaceMemoryResponseSchema.parse({ memory }));
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:id/memory/sync',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const synced = deps.workspaces.syncWorkspaceMemory(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, SyncWorkspaceMemoryResponseSchema.parse(synced));
      }),
    },

    // Roster Agents
    {
      method: 'GET',
      path: '/api/roster-agents',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        for (const key of ['enabledOnly', 'adapterId'] as const) {
          if (ctx.searchParams.getAll(key).length > 1) {
            throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate ${key} query parameter.`);
          }
        }
        const rawQuery: Record<string, string | undefined> = {};
        const enabledOnly = ctx.searchParams.get('enabledOnly');
        if (enabledOnly !== null) {
          rawQuery['enabledOnly'] = enabledOnly;
        }
        const adapterId = ctx.searchParams.get('adapterId');
        if (adapterId !== null) {
          rawQuery['adapterId'] = adapterId;
        }
        const queryArg = Object.keys(rawQuery).length > 0 ? rawQuery : undefined;
        let agents = deps.roster.listAgents(queryArg);
        if (agents.length === 0 && deps.presets.waitForStartup !== undefined) {
          await deps.presets.waitForStartup(2000);
          agents = deps.roster.listAgents(queryArg);
        }
        ctx.sendJson(200, ListRosterAgentsResponseSchema.parse({ agents }));
      }),
    },
    {
      method: 'POST',
      path: '/api/roster-agents',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        await ensureDoctorReadyForPlannerBinding(deps, body);
        const agent = deps.roster.createAgent(body);
        ctx.sendJson(201, RosterAgentResponseSchema.parse({ agent }));
      }),
    },
    {
      method: 'GET',
      path: '/api/roster-agents/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const agent = deps.roster.getAgent(requireParam(ctx, 'id'));
        ctx.sendJson(200, RosterAgentResponseSchema.parse({ agent }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/roster-agents/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const id = requireParam(ctx, 'id');
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        await ensureDoctorReadyForPlannerBinding(deps, body, id);
        const agent = deps.roster.updateAgent(id, body);
        ctx.sendJson(200, RosterAgentResponseSchema.parse({ agent }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/roster-agents/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const deleted = deps.roster.deleteAgent(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteRosterAgentResponseSchema.parse(deleted));
      }),
    },
    {
      method: 'GET',
      path: '/api/roster-agents/:id/memo',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const memo = deps.roster.getAgentMemo(requireParam(ctx, 'id'));
        ctx.sendJson(200, AgentMemoResponseSchema.parse({ memo }));
      }),
    },
    {
      method: 'PUT',
      path: '/api/roster-agents/:id/memo',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const memo = deps.roster.updateAgentMemo(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, AgentMemoResponseSchema.parse({ memo }));
      }),
    },

    // Skills
    {
      method: 'GET',
      path: '/api/skills',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        let skills = deps.skills.listSkills();
        if (skills.length === 0 && deps.presets.waitForStartup !== undefined) {
          await deps.presets.waitForStartup(2000);
          skills = deps.skills.listSkills();
        }
        ctx.sendJson(200, ListSkillsResponseSchema.parse({ skills }));
      }),
    },
    {
      method: 'POST',
      path: '/api/skills',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: skillMaxBytes });
        const skill = deps.skills.createSkill(body);
        ctx.sendJson(201, SkillDetailResponseSchema.parse({ skill }));
      }),
    },
    {
      method: 'POST',
      path: '/api/skills/scan',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({
          allowEmpty: true,
          maxBytes: defaultMaxBytes,
        });
        const result = deps.skills.scanLocalSkills(body);
        ctx.sendJson(200, ScanLocalSkillsResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/skills/import',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = deps.skills.importLocalSkills(body);
        ctx.sendJson(200, ImportLocalSkillsResponseSchema.parse(result));
      }),
    },
    {
      method: 'GET',
      path: '/api/skills/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const skill = deps.skills.getSkillDetail(requireParam(ctx, 'id'));
        ctx.sendJson(200, SkillDetailResponseSchema.parse({ skill }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/skills/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: skillMaxBytes });
        const skill = deps.skills.updateSkill(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, SkillDetailResponseSchema.parse({ skill }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/skills/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const deleted = deps.skills.deleteSkill(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteSkillResponseSchema.parse(deleted));
      }),
    },

    // Presets
    {
      method: 'POST',
      path: '/api/presets/init',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        if (body !== undefined && !isPlainObject(body)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Init presets request body must be a JSON object if provided.',
          );
        }
        const parsed = InitPresetsRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw new HttpRequestError(400, 'INVALID_BODY', 'Invalid init presets request body.', {
            details: parsed.error.issues,
          });
        }
        const scanOpts = {
          includeQuota: false,
          ...(deps.defaultScanTimeoutMs !== undefined
            ? { timeoutMs: deps.defaultScanTimeoutMs }
            : {}),
        };
        const report =
          parsed.data?.forceRefreshAdapters === true
            ? await deps.doctor.scan(scanOpts)
            : (deps.doctor.getCachedReport() ?? (await deps.doctor.getOrScan(scanOpts)));
        const initialized = await deps.presets.initialize(report, {
          emitEvents: true,
          rebindDisabledPresets: parsed.data?.rebindDisabledPresets === true,
        });
        ctx.sendJson(200, InitPresetsResponseSchema.parse(initialized));
      }),
    },
  ];
}
