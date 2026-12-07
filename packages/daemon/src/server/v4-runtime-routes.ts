import {
  AbortChannelResponseSchema,
  CreatePlanFromRfcRequestSchema,
  CreatePlanFromRfcResponseSchema,
  DriversModelsResponseSchema,
  EntityIdSchema,
  QueueChannelMessageRequestSchema,
  QueueChannelMessageResponseSchema,
  RfcSynthesizeResponseSchema,
  SteerChannelRequestSchema,
  SteerChannelResponseSchema,
} from '@agent-delegate/shared';
import type { z } from 'zod/v4';
import type { EventBus } from '../bus/event-bus.js';
import { StateRootSecurityError } from '../config/index.js';
import type { ChannelsRepository, MessagesRepository } from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { ModelProbeService } from '../doctor/model-probe-service.js';
import type { GroupService, RequirementExtractor } from '../group/index.js';
import type { DagOrchestrator } from '../planner/dag-orchestrator.js';
import { DaemonServiceError } from '../services/index.js';
import type { ChannelQueueService } from '../services/channel-queue-service.js';
import { DriverRunServiceError, type DriverRunService } from './driver-run-service.js';
import { HttpRequestError } from './http-utils.js';
import type {
  DaemonRequestContext,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

export interface V4RuntimeRouteDeps {
  readonly modelProbe: Pick<ModelProbeService, 'getModels'>;
  readonly driverRunService: Pick<
    DriverRunService,
    'get' | 'getActiveRunsForChannel' | 'steerRun' | 'abort' | 'abortChannelRuns' | 'waitForRun'
  > &
    Partial<Pick<DriverRunService, 'waitForSessionTeardown'>>;
  readonly channelQueue: Pick<
    ChannelQueueService,
    'enqueue' | 'clear' | 'beginSteer' | 'endSteer' | 'drainNextIfIdle'
  >;
  readonly groups: Pick<
    GroupService,
    'updateChannel' | 'postMessage' | 'pauseGroupRoom' | 'resumeGroupFromSteer'
  >;
  readonly requirementExtractor: Pick<
    RequirementExtractor,
    'get' | 'handoff' | 'synthesizeRfcConsensus'
  >;
  readonly dagOrchestrator: Pick<
    DagOrchestrator,
    'abortPlannerChannel' | 'isPlannerCompatibleAdapter'
  >;
  readonly workspacesRepo: Pick<WorkspacesRepository, 'findById'>;
  readonly channelsRepo: Pick<ChannelsRepository, 'findById'>;
  readonly messagesRepo: Pick<MessagesRepository, 'create'>;
  readonly rosterAgentsRepo: Pick<RosterAgentsRepository, 'list' | 'findById'>;
  readonly eventBus: Pick<EventBus, 'publish' | 'addListener'>;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly defaultBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
  readonly steerResumeWaitMs?: number;
  readonly steerTeardownWaitMs?: number;
}

const DEFAULT_V4_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_STEER_RESUME_WAIT_MS = 5000;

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

function mapV4Error(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  if (err instanceof DriverRunServiceError) {
    if (err.code === 'RUN_NOT_FOUND') {
      throw new HttpRequestError(404, err.code, err.message, { cause: err });
    }
    throw new HttpRequestError(400, err.code, err.message, {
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
      mapV4Error(err);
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
 * Registers the 6 M2 V4 runtime REST routes (`auth: 'daemon_bearer'`).
 */
export function createV4RuntimeRoutes(
  deps: V4RuntimeRouteDeps,
): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_V4_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  const steerResumeWaitMs = deps.steerResumeWaitMs ?? DEFAULT_STEER_RESUME_WAIT_MS;
  const now = deps.now ?? (() => new Date().toISOString());
  const isStoreOpen = deps.isStoreOpen ?? (() => true);

  const channelSteerQueues = new Map<string, Promise<void>>();
  const withChannelSteerLock = async <T>(
    channelId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prev = channelSteerQueues.get(channelId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    channelSteerQueues.set(channelId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (channelSteerQueues.get(channelId) === tail) {
        channelSteerQueues.delete(channelId);
      }
    }
  };

  return [
    // 1. Model Probe Service
    {
      method: 'GET',
      path: '/api/drivers/models',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, ['refresh', 'workspaceId']);
        const refreshParam = ctx.searchParams.get('refresh');
        let refresh = false;
        if (refreshParam !== null) {
          if (
            refreshParam !== '0' &&
            refreshParam !== '1' &&
            refreshParam !== 'true' &&
            refreshParam !== 'false'
          ) {
            throw new HttpRequestError(
              400,
              'INVALID_QUERY',
              'Query parameter "refresh" must be 0 or 1.',
            );
          }
          refresh = refreshParam === '1' || refreshParam === 'true';
        }

        const rawWorkspaceId = ctx.searchParams.get('workspaceId');
        let workspacePath: string | null | undefined;
        if (rawWorkspaceId !== null) {
          const workspaceId = parseWithSchema(
            EntityIdSchema,
            rawWorkspaceId,
            'INVALID_ID',
            'workspaceId',
          );
          const workspace = deps.workspacesRepo.findById(workspaceId);
          if (workspace === null) {
            throw new HttpRequestError(
              404,
              'WORKSPACE_NOT_FOUND',
              `Workspace "${workspaceId}" not found.`,
            );
          }
          workspacePath = workspace.repoPath;
        }

        const models = await deps.modelProbe.getModels({
          refresh,
          ...(workspacePath !== undefined ? { workspacePath } : {}),
        });
        ctx.sendJson(200, DriversModelsResponseSchema.parse(models));
      }),
    },

    // 2. Mid-Flight Steer (Native + Abort/Resume)
    {
      method: 'POST',
      path: '/api/channels/:id/steer',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const channelId = requireParamId(ctx, 'id', 'channel');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          SteerChannelRequestSchema,
          rawBody,
          'INVALID_BODY',
          'steer channel request',
        );

        await withChannelSteerLock(channelId, async () => {
          const channel = deps.channelsRepo.findById(channelId);
          if (channel === null) {
            throw new HttpRequestError(
              404,
              'CHANNEL_NOT_FOUND',
              `Channel "${channelId}" not found.`,
            );
          }

          const activeRuns = deps.driverRunService.getActiveRunsForChannel(channelId, {
            includeSubtasks: false,
          });
          if (activeRuns.length === 0) {
            throw new HttpRequestError(
              409,
              'NO_ACTIVE_RUN',
              `Channel "${channelId}" has no active primary run to steer.`,
            );
          }
          const activeRun = activeRuns[activeRuns.length - 1]!;

          const modelChanged =
            body.modelOverride !== undefined &&
            (body.modelOverride === null
              ? channel.sessionModelOverride !== null
              : body.modelOverride !== activeRun.model);
          const effortChanged =
            body.effortOverride !== undefined &&
            (body.effortOverride === null
              ? channel.sessionEffortOverride !== null
              : body.effortOverride !== activeRun.reasoningEffort);
          const forceAbortResume = modelChanged || effortChanged;

          const shouldPersistOverride =
            (body.modelOverride !== undefined &&
              body.modelOverride !== channel.sessionModelOverride) ||
            (body.effortOverride !== undefined &&
              body.effortOverride !== channel.sessionEffortOverride);
          if (shouldPersistOverride) {
            deps.groups.updateChannel(channelId, {
              ...(body.modelOverride !== undefined
                ? { sessionModelOverride: body.modelOverride }
                : {}),
              ...(body.effortOverride !== undefined
                ? { sessionEffortOverride: body.effortOverride }
                : {}),
            });
          }

          deps.channelQueue.beginSteer(channelId);
          try {
            let mode: 'native' | 'abort_resume' = forceAbortResume ? 'abort_resume' : 'native';
            if (!forceAbortResume) {
              try {
                const steerRes = await deps.driverRunService.steerRun(
                  activeRun.runId,
                  body.prompt,
                );
                if (steerRes.mode === 'unsupported') {
                  mode = 'abort_resume';
                }
              } catch (err) {
                if (err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST') {
                  throw new HttpRequestError(
                    409,
                    'NO_ACTIVE_RUN',
                    `Active run "${activeRun.runId}" already finished before steer could be delivered.`,
                    { cause: err },
                  );
                }
                throw err;
              }
            }

            if (mode === 'native') {
              if (isStoreOpen()) {
                const msg = deps.messagesRepo.create({
                  channelId,
                  senderType: 'user',
                  senderAgentId: null,
                  content: body.prompt,
                  metadata: { steered: true },
                  createdAt: now(),
                });
                deps.eventBus.publish({
                  event_type: 'message.created',
                  workspace_id: channel.workspaceId,
                  channel_id: channelId,
                  created_at: msg.createdAt,
                  payload: { message: msg },
                });
              }
              ctx.sendJson(
                200,
                SteerChannelResponseSchema.parse({
                  channelId,
                  runId: activeRun.runId,
                  adapterId: activeRun.adapterId,
                  mode: 'native',
                  newRunId: null,
                }),
              );
              return;
            }

            // Path 2: abort_resume — await full aborted run termination, cliSessionId persistence, and pool release.
            if (channel.type === 'planner') {
              await deps.dagOrchestrator.abortPlannerChannel(channelId, { includeSubtasks: false });
            } else {
              await deps.groups.pauseGroupRoom(channelId);
            }
            await deps.driverRunService.abort(activeRun.runId).catch(() => {});
            await deps.driverRunService.waitForRun(activeRun.runId).catch(() => {});
            await (
              deps.steerTeardownWaitMs !== undefined
                ? deps.driverRunService.waitForSessionTeardown?.(
                    activeRun.sessionId,
                    deps.steerTeardownWaitMs,
                  )
                : deps.driverRunService.waitForSessionTeardown?.(activeRun.sessionId)
            )?.catch(() => {});

            let newRunId: string | null = null;
            let resolveNewRun!: (runId: string | null) => void;
            const newRunPromise = new Promise<string | null>((resolve) => {
              resolveNewRun = resolve;
            });
            let settledNewRun = false;
            const finishNewRun = (id: string | null): void => {
              if (settledNewRun) {
                return;
              }
              settledNewRun = true;
              resolveNewRun(id);
            };

            const unsubscribe = deps.eventBus.addListener((envelope) => {
              if (
                envelope.channel_id === channelId &&
                envelope.run_id !== null &&
                envelope.run_id !== activeRun.runId &&
                envelope.event_type === 'run.starting'
              ) {
                finishNewRun(envelope.run_id);
              }
            });
            const waitTimer = setTimeout(() => finishNewRun(null), steerResumeWaitMs);
            waitTimer.unref?.();

            try {
              let triggeredTurnLoop = false;
              if (channel.type === 'group') {
                const resumed = deps.groups.resumeGroupFromSteer(channelId, body.prompt, {
                  ...(body.modelOverride !== undefined
                    ? { modelOverride: body.modelOverride }
                    : {}),
                  ...(body.effortOverride !== undefined
                    ? { effortOverride: body.effortOverride }
                    : {}),
                });
                triggeredTurnLoop = resumed.triggeredTurnLoop;
              } else {
                const posted = await deps.groups.postMessage(
                  channelId,
                  { content: body.prompt, triggerTurnLoop: true },
                  {
                    ...(body.modelOverride !== undefined
                      ? { modelOverride: body.modelOverride }
                      : {}),
                    ...(body.effortOverride !== undefined
                      ? { effortOverride: body.effortOverride }
                      : {}),
                    immediate: true,
                    metadata: { steered: true },
                  },
                );
                triggeredTurnLoop = posted.triggeredTurnLoop;
              }

              if (triggeredTurnLoop) {
                const activeAfterDispatch = deps.driverRunService
                  .getActiveRunsForChannel(channelId, { includeSubtasks: false })
                  .find((r) => r.runId !== activeRun.runId);
                if (activeAfterDispatch !== undefined) {
                  finishNewRun(activeAfterDispatch.runId);
                }
                newRunId = await newRunPromise;
              } else {
                finishNewRun(null);
              }
            } finally {
              clearTimeout(waitTimer);
              unsubscribe();
            }

            ctx.sendJson(
              200,
              SteerChannelResponseSchema.parse({
                channelId,
                runId: activeRun.runId,
                adapterId: activeRun.adapterId,
                mode: 'abort_resume',
                newRunId,
              }),
            );
          } finally {
            await deps.channelQueue.endSteer(channelId);
          }
        });
      }),
    },

    // 3. Queue Message
    {
      method: 'POST',
      path: '/api/channels/:id/queue',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const channelId = requireParamId(ctx, 'id', 'channel');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          QueueChannelMessageRequestSchema,
          rawBody,
          'INVALID_BODY',
          'queue channel message request',
        );

        const channel = deps.channelsRepo.findById(channelId);
        if (channel === null) {
          throw new HttpRequestError(
            404,
            'CHANNEL_NOT_FOUND',
            `Channel "${channelId}" not found.`,
          );
        }

        if (body.roleId !== undefined && body.roleId !== null) {
          const roleAgent = deps.rosterAgentsRepo.findById(body.roleId);
          if (roleAgent === null) {
            throw new HttpRequestError(
              404,
              'ROSTER_AGENT_NOT_FOUND',
              `RosterAgent "${body.roleId}" not found.`,
            );
          }
          if (!roleAgent.enabled) {
            throw new HttpRequestError(
              400,
              'ROSTER_AGENT_DISABLED',
              `RosterAgent "${body.roleId}" is disabled.`,
            );
          }
        }

        const enqueued = deps.channelQueue.enqueue({
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          content: body.content,
          ...(body.roleId !== undefined ? { roleId: body.roleId } : {}),
          ...(body.mentionedAgentIds !== undefined
            ? { mentionedAgentIds: body.mentionedAgentIds }
            : {}),
          ...(body.mentionedSkillIds !== undefined
            ? { mentionedSkillIds: body.mentionedSkillIds }
            : {}),
          ...(body.modelOverride !== undefined ? { modelOverride: body.modelOverride } : {}),
          ...(body.effortOverride !== undefined ? { effortOverride: body.effortOverride } : {}),
        });

        await deps.channelQueue.drainNextIfIdle(channel.id);

        ctx.sendJson(
          201,
          QueueChannelMessageResponseSchema.parse({
            channelId: channel.id,
            ...enqueued,
          }),
        );
      }),
    },

    // 4. Abort Channel (Queue + Primary + Subtasks)
    {
      method: 'POST',
      path: '/api/channels/:id/abort',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const channelId = requireParamId(ctx, 'id', 'channel');
        const channel = deps.channelsRepo.findById(channelId);
        if (channel === null) {
          throw new HttpRequestError(
            404,
            'CHANNEL_NOT_FOUND',
            `Channel "${channelId}" not found.`,
          );
        }

        const clearedQueueCount = deps.channelQueue.clear(channel.id, channel.workspaceId);
        const preActiveRunIds = deps.driverRunService
          .getActiveRunsForChannel(channel.id, { includeSubtasks: true })
          .map((r) => r.runId);
        const abortedSet = new Set<string>();

        if (channel.type === 'group') {
          const pauseRes = await deps.groups.pauseGroupRoom(channel.id);
          for (const id of pauseRes.abortedRunIds) {
            abortedSet.add(id);
          }
        } else {
          const orchAborted = await deps.dagOrchestrator.abortPlannerChannel(channel.id, {
            includeSubtasks: true,
          });
          for (const id of orchAborted) {
            abortedSet.add(id);
          }
        }

        const extraAborted = await deps.driverRunService.abortChannelRuns(channel.id, {
          includeSubtasks: true,
        });
        for (const id of extraAborted) {
          abortedSet.add(id);
        }

        for (const runId of preActiveRunIds) {
          const detail = deps.driverRunService.get(runId);
          if (detail !== null && (detail.status === 'aborted' || detail.status === 'stopped')) {
            abortedSet.add(runId);
          }
        }

        const abortedRunIds = [...abortedSet];
        ctx.sendJson(
          200,
          AbortChannelResponseSchema.parse({
            channelId: channel.id,
            abortedRunIds,
            clearedQueueCount,
            status: abortedRunIds.length > 0 ? 'aborted' : 'idle',
          }),
        );
      }),
    },

    // 5. RFC Consensus Synthesis
    {
      method: 'POST',
      path: '/api/channels/:id/rfc-synthesize',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const channelId = requireParamId(ctx, 'id', 'channel');
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        if (body !== undefined && !isPlainObject(body)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'RFC synthesize request body must be a JSON object if provided.',
          );
        }
        const result = await deps.requirementExtractor.synthesizeRfcConsensus(channelId, body);
        ctx.sendJson(200, RfcSynthesizeResponseSchema.parse(result));
      }),
    },

    // 6. One-Click Plan Handoff from RFC Consensus Card
    {
      method: 'POST',
      path: '/api/plans/from-rfc',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          CreatePlanFromRfcRequestSchema,
          rawBody,
          'INVALID_BODY',
          'create plan from RFC request',
        );

        const card = deps.requirementExtractor.get(body.requirementCardId);
        const sourceRoom = deps.channelsRepo.findById(card.sourceGroupRoomId);

        let resolvedPlannerAgentId: string | null = null;
        if (body.plannerAgentId !== undefined) {
          const explicit = deps.rosterAgentsRepo.findById(body.plannerAgentId);
          if (explicit === null) {
            throw new HttpRequestError(
              404,
              'ROSTER_AGENT_NOT_FOUND',
              `RosterAgent "${body.plannerAgentId}" not found.`,
            );
          }
          if (!explicit.enabled) {
            throw new HttpRequestError(
              400,
              'ROSTER_AGENT_DISABLED',
              `RosterAgent "${body.plannerAgentId}" is disabled.`,
            );
          }
          if (!explicit.canDelegate || !deps.dagOrchestrator.isPlannerCompatibleAdapter(explicit.adapterId)) {
            throw new HttpRequestError(
              400,
              'INVALID_PLANNER_AGENT',
              !deps.dagOrchestrator.isPlannerCompatibleAdapter(explicit.adapterId)
                ? `RosterAgent "${explicit.id}" uses adapter "${explicit.adapterId}" which does not support Planner MCP tools.`
                : `RosterAgent "${explicit.id}" cannot be assigned as Planner because canDelegate is false.`,
            );
          }
          resolvedPlannerAgentId = explicit.id;
        } else {
          const enabledCompatible = deps.rosterAgentsRepo
            .list()
            .filter(
              (agent) =>
                agent.enabled && deps.dagOrchestrator.isPlannerCompatibleAdapter(agent.adapterId),
            );
          const picked =
            enabledCompatible.find((a) => a.canDelegate && a.id === 'preset_main_planner') ??
            enabledCompatible.find((a) => a.canDelegate) ??
            enabledCompatible[0] ??
            null;
          resolvedPlannerAgentId = picked?.id ?? null;
        }

        const handoffResult = deps.requirementExtractor.handoff(card.id, undefined, {
          forceNewPlannerChannel: true,
          plannerAgentId: resolvedPlannerAgentId,
          channelTitle: body.title ?? card.title,
          activeScenarioId: sourceRoom?.activeScenarioId ?? null,
          isolationMode: sourceRoom?.isolationMode ?? 'worktree',
          startPlannerTurn: body.startPlannerTurn,
        });

        ctx.sendJson(
          201,
          CreatePlanFromRfcResponseSchema.parse({
            card: handoffResult.card,
            plannerChannel: handoffResult.plannerChannel,
            handoffMessage: handoffResult.handoffMessage,
            inheritedScenarioId: handoffResult.plannerChannel.activeScenarioId,
          }),
        );
      }),
    },
  ];
}
