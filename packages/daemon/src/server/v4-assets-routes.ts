import {
  AbsorbExternalAssetResponseSchema,
  AdapterIdSchema,
  AssetsOverviewResponseSchema,
  DeleteMcpAssetResponseSchema,
  DeleteMemoryAssetResponseSchema,
  DeleteScenarioResponseSchema,
  EntityIdSchema,
  ListAssetBackupsResponseSchema,
  ListMcpAssetsResponseSchema,
  ListMemoryAssetsResponseSchema,
  McpAssetResponseSchema,
  MemoryAssetResponseSchema,
  PreviewMcpSyncResponseSchema,
  PromoteSkillResponseSchema,
  RollbackBackupRequestSchema,
  RollbackBackupResponseSchema,
  ScenarioResponseSchema,
  SkillsMatrixResponseSchema,
  SyncAssetResultResponseSchema,
  SyncOperationResultItemSchema,
  UpdateToolSyncSettingsResponseSchema,
  WithdrawSkillTargetsResponseSchema,
} from '@agent-delegate/shared';
import type { AssetHubService } from '../assets/index.js';
import { StateRootSecurityError } from '../config/index.js';
import type { McpHubService } from '../mcp-hub/index.js';
import type { ScenarioAssembler } from '../overlay/index.js';
import { DaemonServiceError, type ScenarioService } from '../services/index.js';
import { HttpRequestError } from './http-utils.js';
import type {
  DaemonRequestContext,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

export interface V4AssetsRouteDeps {
  readonly assets: Pick<
    AssetHubService,
    | 'getOverview'
    | 'syncUnified'
    | 'getSkillsMatrix'
    | 'syncSkills'
    | 'withdrawSkills'
    | 'updateToolSyncSettings'
    | 'listMcpAssets'
    | 'createMcpAsset'
    | 'updateMcpAsset'
    | 'deleteMcpAsset'
    | 'previewMcpSync'
    | 'syncMcpTargets'
    | 'listMemoryAssets'
    | 'createMemoryAsset'
    | 'updateMemoryAsset'
    | 'deleteMemoryAsset'
    | 'syncMemoryTargets'
    | 'absorbExternalAsset'
    | 'resolveConflict'
    | 'listBackups'
    | 'rollbackBackup'
  >;
  readonly scenarios: Pick<
    ScenarioService,
    'getScenario' | 'createScenario' | 'updateScenario' | 'deleteScenario' | 'promoteSkillToRole'
  >;
  readonly mcpHub: Pick<McpHubService, 'handleHttpRequest'>;
  readonly scenarioAssembler?: Pick<ScenarioAssembler, 'previewScenario'>;
  readonly defaultBodyMaxBytes?: number;
  readonly memoryBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
}

const DEFAULT_ASSETS_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MEMORY_BODY_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

function mapV4AssetsError(err: unknown): never {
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
      mapV4AssetsError(err);
    }
  };
}

function requireParam(ctx: DaemonRequestContext, name: string): string {
  return ctx.params[name] ?? '';
}

/**
 * Registers M5 Wave 3 Asset Sync Center, Scenario CRUD/Promote-Skill (`daemon_bearer`),
 * and Delegate MCP Hub (`/api/mcp/hub`, `auth: 'custom'` via `X-Delegate-Run-Token`) routes.
 * Note: `GET /api/scenarios` remains exclusively registered in `m3-routes.ts`.
 */
export function createV4AssetsRoutes(
  deps: V4AssetsRouteDeps,
): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_ASSETS_BODY_MAX_BYTES;
  const memoryMaxBytes = deps.memoryBodyMaxBytes ?? DEFAULT_MEMORY_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;

  const updateDefaultsHandler = wrapHandler(async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ maxBytes: smallMaxBytes });
    const updated = deps.assets.updateToolSyncSettings(body);
    ctx.sendJson(200, UpdateToolSyncSettingsResponseSchema.parse(updated));
  });

  const mcpHubHandler: DaemonRouteHandler = async (ctx) => {
    await deps.mcpHub.handleHttpRequest(ctx.req, ctx.res);
  };

  return [
    // Overview & Unified Sync
    {
      method: 'GET',
      path: '/api/assets/overview',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const overview = deps.assets.getOverview();
        ctx.sendJson(200, AssetsOverviewResponseSchema.parse(overview));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/sync',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = deps.assets.syncUnified(body);
        ctx.sendJson(200, SyncAssetResultResponseSchema.parse(result));
      }),
    },
    {
      method: 'PUT',
      path: '/api/assets/auto-receive',
      auth: 'daemon_bearer',
      handler: updateDefaultsHandler,
    },

    // Skills Matrix & Defaults
    {
      method: 'GET',
      path: '/api/assets/skills/matrix',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const matrix = deps.assets.getSkillsMatrix();
        ctx.sendJson(200, SkillsMatrixResponseSchema.parse(matrix));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/skills/sync',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = deps.assets.syncSkills(body);
        ctx.sendJson(200, SyncAssetResultResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/skills/withdraw',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = deps.assets.withdrawSkills(body);
        ctx.sendJson(200, WithdrawSkillTargetsResponseSchema.parse(result));
      }),
    },
    {
      method: 'PUT',
      path: '/api/assets/skills/defaults',
      auth: 'daemon_bearer',
      handler: updateDefaultsHandler,
    },

    // MCP Hub Assets & Sync
    {
      method: 'GET',
      path: '/api/assets/mcp',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const list = deps.assets.listMcpAssets();
        ctx.sendJson(200, ListMcpAssetsResponseSchema.parse(list));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/mcp',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const created = deps.assets.createMcpAsset(body);
        ctx.sendJson(201, McpAssetResponseSchema.parse(created));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/mcp/preview',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const preview = deps.assets.previewMcpSync(body);
        ctx.sendJson(200, PreviewMcpSyncResponseSchema.parse(preview));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/mcp/sync',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = deps.assets.syncMcpTargets(body);
        ctx.sendJson(200, SyncAssetResultResponseSchema.parse(result));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/assets/mcp/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const updated = deps.assets.updateMcpAsset(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, McpAssetResponseSchema.parse(updated));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/assets/mcp/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const deleted = deps.assets.deleteMcpAsset(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteMcpAssetResponseSchema.parse(deleted));
      }),
    },

    // Memory & Rules Assets & Sync
    {
      method: 'GET',
      path: '/api/assets/memory',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        for (const key of ['scope', 'targetId'] as const) {
          if (ctx.searchParams.getAll(key).length > 1) {
            throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate ${key} query parameter.`);
          }
        }
        const rawQuery: Record<string, string> = {};
        const scope = ctx.searchParams.get('scope');
        if (scope !== null) {
          rawQuery['scope'] = scope;
        }
        const targetId = ctx.searchParams.get('targetId');
        if (targetId !== null) {
          rawQuery['targetId'] = targetId;
        }
        const queryArg = Object.keys(rawQuery).length > 0 ? rawQuery : undefined;
        const list = deps.assets.listMemoryAssets(queryArg);
        ctx.sendJson(200, ListMemoryAssetsResponseSchema.parse(list));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/memory',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const created = deps.assets.createMemoryAsset(body);
        ctx.sendJson(201, MemoryAssetResponseSchema.parse(created));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/assets/memory/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const updated = deps.assets.updateMemoryAsset(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, MemoryAssetResponseSchema.parse(updated));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/assets/memory/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const deleted = deps.assets.deleteMemoryAsset(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteMemoryAssetResponseSchema.parse(deleted));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/memory/sync',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const result = deps.assets.syncMemoryTargets(body);
        ctx.sendJson(200, SyncAssetResultResponseSchema.parse(result));
      }),
    },

    // Absorb, Conflict Resolution & Rolling Backups
    {
      method: 'POST',
      path: '/api/assets/absorb',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const absorbed = deps.assets.absorbExternalAsset(body);
        ctx.sendJson(200, AbsorbExternalAssetResponseSchema.parse(absorbed));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/resolve-conflict',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: memoryMaxBytes });
        const resolved = deps.assets.resolveConflict(body);
        ctx.sendJson(200, SyncOperationResultItemSchema.parse(resolved));
      }),
    },
    {
      method: 'GET',
      path: '/api/assets/backups',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const backups = deps.assets.listBackups(30);
        ctx.sendJson(200, ListAssetBackupsResponseSchema.parse({ backups }));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/backups/:id/restore',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const restored = deps.assets.rollbackBackup(requireParam(ctx, 'id'));
        ctx.sendJson(200, RollbackBackupResponseSchema.parse(restored));
      }),
    },
    {
      method: 'POST',
      path: '/api/assets/backups/rollback',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({
          allowEmpty: true,
          maxBytes: smallMaxBytes,
        });
        const parsed = RollbackBackupRequestSchema.safeParse(body ?? {});
        if (!parsed.success || parsed.data.backupId === undefined) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'backupId is required to rollback backup.',
          );
        }
        const restored = deps.assets.rollbackBackup(parsed.data.backupId);
        ctx.sendJson(200, RollbackBackupResponseSchema.parse(restored));
      }),
    },

    // Scenarios Write / Detail / Promote-Skill (`GET /api/scenarios` stays in `m3-routes.ts`)
    {
      method: 'POST',
      path: '/api/scenarios',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const scenario = deps.scenarios.createScenario(body);
        ctx.sendJson(201, ScenarioResponseSchema.parse({ scenario }));
      }),
    },
    {
      method: 'GET',
      path: '/api/scenarios/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const scenario = deps.scenarios.getScenario(requireParam(ctx, 'id'));
        ctx.sendJson(200, ScenarioResponseSchema.parse({ scenario }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/scenarios/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const scenario = deps.scenarios.updateScenario(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, ScenarioResponseSchema.parse({ scenario }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/scenarios/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const deleted = deps.scenarios.deleteScenario(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteScenarioResponseSchema.parse(deleted));
      }),
    },
    {
      method: 'POST',
      path: '/api/scenarios/:id/promote-skill',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: smallMaxBytes });
        const promoted = deps.scenarios.promoteSkillToRole(requireParam(ctx, 'id'), body);
        ctx.sendJson(200, PromoteSkillResponseSchema.parse(promoted));
      }),
    },
    ...(deps.scenarioAssembler !== undefined
      ? [
          {
            method: 'POST' as const,
            path: '/api/scenarios/:id/preview',
            auth: 'daemon_bearer' as const,
            handler: wrapHandler(async (ctx) => {
              const scenarioId = requireParam(ctx, 'id');
              deps.scenarios.getScenario(scenarioId);
              const rawBody = await ctx.readJsonBody<unknown>({
                allowEmpty: true,
                maxBytes: smallMaxBytes,
              });
              if (
                rawBody !== undefined &&
                (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody))
              ) {
                throw new DaemonServiceError(
                  400,
                  'INVALID_BODY',
                  'Scenario preview body must be a JSON object if provided.',
                );
              }
              const bodyObj = (rawBody ?? {}) as Record<string, unknown>;
              let adapterId: ReturnType<typeof AdapterIdSchema.parse> | undefined;
              if (bodyObj['adapterId'] !== undefined) {
                const parsedAdapter = AdapterIdSchema.safeParse(bodyObj['adapterId']);
                if (!parsedAdapter.success) {
                  throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid adapterId.', {
                    details: parsedAdapter.error.issues,
                  });
                }
                adapterId = parsedAdapter.data;
              }
              let workspaceId: string | undefined;
              if (bodyObj['workspaceId'] !== undefined && bodyObj['workspaceId'] !== null) {
                const parsedWs = EntityIdSchema.safeParse(bodyObj['workspaceId']);
                if (!parsedWs.success) {
                  throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid workspaceId.', {
                    details: parsedWs.error.issues,
                  });
                }
                workspaceId = parsedWs.data;
              }
              let rosterAgentId: string | undefined;
              if (bodyObj['rosterAgentId'] !== undefined && bodyObj['rosterAgentId'] !== null) {
                const parsedRole = EntityIdSchema.safeParse(bodyObj['rosterAgentId']);
                if (!parsedRole.success) {
                  throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid rosterAgentId.', {
                    details: parsedRole.error.issues,
                  });
                }
                rosterAgentId = parsedRole.data;
              }
              let channelId: string | undefined;
              if (bodyObj['channelId'] !== undefined && bodyObj['channelId'] !== null) {
                const parsedChannel = EntityIdSchema.safeParse(bodyObj['channelId']);
                if (!parsedChannel.success) {
                  throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid channelId.', {
                    details: parsedChannel.error.issues,
                  });
                }
                channelId = parsedChannel.data;
              }
              const preview = deps.scenarioAssembler!.previewScenario({
                scenarioProfileId: scenarioId,
                ...(adapterId !== undefined ? { adapterId } : {}),
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                ...(rosterAgentId !== undefined ? { rosterAgentId } : {}),
                ...(channelId !== undefined ? { channelId } : {}),
              });
              ctx.sendJson(200, preview);
            }),
          },
        ]
      : []),

    // Delegate MCP Hub Runtime Endpoint (`auth: 'custom'` via X-Delegate-Run-Token)
    {
      method: 'POST',
      path: '/api/mcp/hub',
      auth: 'custom',
      handler: mcpHubHandler,
    },
    {
      method: 'GET',
      path: '/api/mcp/hub',
      auth: 'custom',
      handler: mcpHubHandler,
    },
    {
      method: 'DELETE',
      path: '/api/mcp/hub',
      auth: 'custom',
      handler: mcpHubHandler,
    },
  ];
}
