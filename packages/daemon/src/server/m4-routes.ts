import {
  ChannelMemberResponseSchema,
  ChannelResponseSchema,
  ContinueGroupRoomResponseSchema,
  DeleteChannelResponseSchema,
  GroupRoomDetailResponseSchema,
  HandoffRequirementCardResponseSchema,
  ListChannelMembersResponseSchema,
  ListChannelMessagesResponseSchema,
  ListChannelsResponseSchema,
  ListRequirementCardsResponseSchema,
  PauseGroupRoomResponseSchema,
  PostChannelMessageResponseSchema,
  PostDirectorInstructionResponseSchema,
  RemoveChannelMemberResponseSchema,
  RequirementCardResponseSchema,
} from '@agent-delegate/shared';
import { StateRootSecurityError } from '../config/index.js';
import type { GroupService, RequirementExtractor } from '../group/index.js';
import { DaemonServiceError } from '../services/index.js';
import { HttpRequestError } from './http-utils.js';
import type {
  DaemonRequestContext,
  DaemonRouteDefinition,
  DaemonRouteHandler,
} from './types.js';

export interface M4RouteDeps {
  readonly groups: Pick<
    GroupService,
    | 'listChannels'
    | 'createChannel'
    | 'getChannelDetail'
    | 'updateGroupRoom'
    | 'deleteChannel'
    | 'listMembers'
    | 'addMember'
    | 'updateMember'
    | 'removeMember'
    | 'listMessages'
    | 'postMessage'
    | 'postDirectorInstruction'
    | 'continueGroupRoom'
    | 'pauseGroupRoom'
  > &
    Partial<Pick<GroupService, 'updateChannel'>>;
  readonly requirementExtractor: Pick<
    RequirementExtractor,
    'extract' | 'listBySourceRoom' | 'listByWorkspace' | 'get' | 'update' | 'handoff'
  > &
    Partial<Pick<RequirementExtractor, 'extractWithMeta'>>;
  readonly defaultBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
}

const DEFAULT_M4_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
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

function mapM4Error(err: unknown): never {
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
      mapM4Error(err);
    }
  };
}

function requireParam(ctx: DaemonRequestContext, name: string): string {
  return ctx.params[name] ?? '';
}

/**
 * Builds the W2-M4 REST route table (all endpoints authenticated via master `daemon_bearer`).
 */
export function createM4Routes(deps: M4RouteDeps): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_M4_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;

  return [
    // Channels & GroupRooms
    {
      method: 'GET',
      path: '/api/workspaces/:workspaceId/channels',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        if (ctx.searchParams.getAll('type').length > 1) {
          throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate type query parameter.');
        }
        const typeParam = ctx.searchParams.get('type');
        const query = typeParam !== null ? { type: typeParam } : undefined;
        const channels = deps.groups.listChannels(requireParam(ctx, 'workspaceId'), query);
        ctx.sendJson(200, ListChannelsResponseSchema.parse({ channels }));
      }),
    },
    {
      method: 'POST',
      path: '/api/workspaces/:workspaceId/channels',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const channel = deps.groups.createChannel(requireParam(ctx, 'workspaceId'), body);
        ctx.sendJson(201, ChannelResponseSchema.parse({ channel }));
      }),
    },
    {
      method: 'GET',
      path: '/api/channels/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const detail = deps.groups.getChannelDetail(requireParam(ctx, 'id'));
        ctx.sendJson(200, GroupRoomDetailResponseSchema.parse(detail));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/channels/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const channelId = requireParam(ctx, 'id');
        const channel = deps.groups.updateChannel
          ? deps.groups.updateChannel(channelId, body)
          : deps.groups.updateGroupRoom(channelId, body);
        ctx.sendJson(200, ChannelResponseSchema.parse({ channel }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/channels/:id',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const deleted = await deps.groups.deleteChannel(requireParam(ctx, 'id'));
        ctx.sendJson(200, DeleteChannelResponseSchema.parse(deleted));
      }),
    },

    // Channel Members
    {
      method: 'GET',
      path: '/api/channels/:id/members',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const members = deps.groups.listMembers(requireParam(ctx, 'id'));
        ctx.sendJson(200, ListChannelMembersResponseSchema.parse({ members }));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/members',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const member = deps.groups.addMember(requireParam(ctx, 'id'), body);
        ctx.sendJson(201, ChannelMemberResponseSchema.parse({ member }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/channels/:id/members/:agentId',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const member = deps.groups.updateMember(
          requireParam(ctx, 'id'),
          requireParam(ctx, 'agentId'),
          body,
        );
        ctx.sendJson(200, ChannelMemberResponseSchema.parse({ member }));
      }),
    },
    {
      method: 'DELETE',
      path: '/api/channels/:id/members/:agentId',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const removed = await deps.groups.removeMember(
          requireParam(ctx, 'id'),
          requireParam(ctx, 'agentId'),
        );
        ctx.sendJson(200, RemoveChannelMemberResponseSchema.parse(removed));
      }),
    },

    // Channel Messages, Director Cues & Turn Control
    {
      method: 'GET',
      path: '/api/channels/:id/messages',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        for (const key of ['afterId', 'limit'] as const) {
          if (ctx.searchParams.getAll(key).length > 1) {
            throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate ${key} query parameter.`);
          }
        }
        const rawQuery: Record<string, string | undefined> = {};
        const afterId = ctx.searchParams.get('afterId');
        if (afterId !== null) {
          rawQuery['afterId'] = afterId;
        }
        const limit = ctx.searchParams.get('limit');
        if (limit !== null) {
          rawQuery['limit'] = limit;
        }
        const messages = deps.groups.listMessages(
          requireParam(ctx, 'id'),
          Object.keys(rawQuery).length > 0 ? rawQuery : undefined,
        );
        ctx.sendJson(200, ListChannelMessagesResponseSchema.parse({ messages }));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/messages',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = await deps.groups.postMessage(requireParam(ctx, 'id'), body);
        ctx.sendJson(201, PostChannelMessageResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/director',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const result = await deps.groups.postDirectorInstruction(requireParam(ctx, 'id'), body);
        ctx.sendJson(201, PostDirectorInstructionResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/continue',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        if (body !== undefined && !isPlainObject(body)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Continue group room request body must be a JSON object if provided.',
          );
        }
        const result = await deps.groups.continueGroupRoom(requireParam(ctx, 'id'), body);
        ctx.sendJson(202, ContinueGroupRoomResponseSchema.parse(result));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/pause',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const result = await deps.groups.pauseGroupRoom(requireParam(ctx, 'id'));
        ctx.sendJson(200, PauseGroupRoomResponseSchema.parse(result));
      }),
    },

    // Requirement Cards & Handoff
    {
      method: 'POST',
      path: '/api/channels/:id/extract-requirement',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        if (body !== undefined && !isPlainObject(body)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Extract requirement card request body must be a JSON object if provided.',
          );
        }
        const extracted = deps.requirementExtractor.extractWithMeta
          ? await deps.requirementExtractor.extractWithMeta(requireParam(ctx, 'id'), body)
          : { card: await deps.requirementExtractor.extract(requireParam(ctx, 'id'), body) };
        ctx.sendJson(201, RequirementCardResponseSchema.parse(extracted));
      }),
    },
    {
      method: 'GET',
      path: '/api/channels/:id/requirement-cards',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const cards = deps.requirementExtractor.listBySourceRoom(requireParam(ctx, 'id'));
        ctx.sendJson(200, ListRequirementCardsResponseSchema.parse({ cards }));
      }),
    },
    {
      method: 'GET',
      path: '/api/workspaces/:workspaceId/requirement-cards',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const cards = deps.requirementExtractor.listByWorkspace(requireParam(ctx, 'workspaceId'));
        ctx.sendJson(200, ListRequirementCardsResponseSchema.parse({ cards }));
      }),
    },
    {
      method: 'GET',
      path: '/api/requirement-cards/:cardId',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        const card = deps.requirementExtractor.get(requireParam(ctx, 'cardId'));
        ctx.sendJson(200, RequirementCardResponseSchema.parse({ card }));
      }),
    },
    {
      method: 'PATCH',
      path: '/api/requirement-cards/:cardId',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const card = deps.requirementExtractor.update(requireParam(ctx, 'cardId'), body);
        ctx.sendJson(200, RequirementCardResponseSchema.parse({ card }));
      }),
    },
    {
      method: 'POST',
      path: '/api/requirement-cards/:cardId/handoff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes: smallMaxBytes });
        if (body !== undefined && !isPlainObject(body)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Requirement card handoff request body must be a JSON object if provided.',
          );
        }
        const result = deps.requirementExtractor.handoff(requireParam(ctx, 'cardId'), body);
        ctx.sendJson(
          200,
          HandoffRequirementCardResponseSchema.parse({
            card: result.card,
            plannerChannel: result.plannerChannel,
            handoffMessage: result.handoffMessage,
          }),
        );
      }),
    },
  ];
}
