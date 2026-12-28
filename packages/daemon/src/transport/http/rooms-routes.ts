import {
  ChannelMemberResponseSchema,
  ChannelResponseSchema,
  DeleteChannelResponseSchema,
  GroupRoomDetailResponseSchema,
  HandoffRequirementCardResponseSchema,
  ListChannelMembersResponseSchema,
  ListChannelMessagesResponseSchema,
  ListChannelsResponseSchema,
  ListRequirementCardsQuerySchema,
  ListRequirementCardsResponseSchema,
  PostChannelMessageResponseSchema,
  RemoveChannelMemberResponseSchema,
  RequirementCardResponseSchema,
  UploadChannelAttachmentResponseSchema,
} from '@agent-delegate/contracts';
import { StateRootSecurityError } from '../../config/index.js';
import type { GroupService } from '../../application/rooms/index.js';
import type { RequirementCardService } from '../../application/rooms/requirement-card-service.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { type ChannelAttachmentService } from '../../application/workspaces/index.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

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
  > &
    Partial<Pick<GroupService, 'updateChannel' | 'ensureDirectChannelWorktreeForChannel'>>;
  readonly defaultBodyMaxBytes?: number;
  /** M3 C4-A：需求卡服务（未接线时相关路由返回 503，不假装可用）。 */
  readonly requirementCards?: RequirementCardService;
  /** 图片附件服务（支持会话输入图片上传与只读鉴权获取）。 */
  readonly channelAttachments?: Pick<
    ChannelAttachmentService,
    'saveAttachment' | 'readAttachmentBinary'
  >;
}

const DEFAULT_M4_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const ATTACHMENT_UPLOAD_BODY_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB (10 MiB raw + base64 overhead)

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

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
      mapM4Error(err);
    }
  };
}

function requireParam(ctx: DaemonRequestContext, name: string): string {
  return ctx.params[name] ?? '';
}

function requireRequirementCards(deps: M4RouteDeps): RequirementCardService {
  if (deps.requirementCards === undefined) {
    throw new HttpRequestError(
      503,
      'REQUIREMENT_CARDS_UNAVAILABLE',
      'Requirement card service is not wired in this daemon build.',
    );
  }
  return deps.requirementCards;
}

/**
 * Builds the W2-M4 REST route table (all endpoints authenticated via master `daemon_bearer`).
 */
export function createM4Routes(deps: M4RouteDeps): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_M4_BODY_MAX_BYTES;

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
        if (deps.groups.ensureDirectChannelWorktreeForChannel !== undefined) {
          try {
            await deps.groups.ensureDirectChannelWorktreeForChannel(channel);
          } catch (err) {
            await deps.groups.deleteChannel(channel.id).catch(() => {});
            throw err;
          }
        }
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

    // Channel Messages
    {
      method: 'GET',
      path: '/api/channels/:id/messages',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        for (const key of ['afterId', 'limit', 'includeTimelineOutput'] as const) {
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
        const includeTimelineOutput = ctx.searchParams.get('includeTimelineOutput');
        if (includeTimelineOutput !== null) {
          rawQuery['includeTimelineOutput'] = includeTimelineOutput;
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

    // Channel Image Attachments
    {
      method: 'POST',
      path: '/api/channels/:id/attachments',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        if (deps.channelAttachments === undefined) {
          throw new HttpRequestError(
            503,
            'ATTACHMENTS_UNAVAILABLE',
            'Channel attachment service is not wired in this daemon build.',
          );
        }
        const body = await ctx.readJsonBody<unknown>({
          maxBytes: ATTACHMENT_UPLOAD_BODY_MAX_BYTES,
        });
        const saved = deps.channelAttachments.saveAttachment(requireParam(ctx, 'id'), body);
        ctx.sendJson(
          201,
          UploadChannelAttachmentResponseSchema.parse({
            attachment: {
              id: saved.id,
              kind: saved.kind,
              name: saved.name,
              mimeType: saved.mimeType,
              sizeBytes: saved.sizeBytes,
              ...(saved.width !== undefined ? { width: saved.width } : {}),
              ...(saved.height !== undefined ? { height: saved.height } : {}),
            },
          }),
        );
      }),
    },
    {
      method: 'GET',
      path: '/api/channels/:id/attachments/:attachmentId',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        // Bearer auth is enforced before route dispatch, so a query-string token never reaches this
        // handler on its own. With a valid Bearer header this defensive guard is still reachable:
        // reject any query-string `token` (case-insensitive) outright so clients never come to rely
        // on credentials that leak via logs/history.
        const hasTokenQuery = Array.from(ctx.searchParams.keys()).some(
          (key) => key.toLowerCase() === 'token',
        );
        if (hasTokenQuery) {
          throw new HttpRequestError(
            400,
            'INVALID_QUERY',
            'Query string token authentication is forbidden; use Authorization: Bearer header.',
          );
        }
        if (deps.channelAttachments === undefined) {
          throw new HttpRequestError(
            503,
            'ATTACHMENTS_UNAVAILABLE',
            'Channel attachment service is not wired in this daemon build.',
          );
        }
        const { attachment, buffer } = deps.channelAttachments.readAttachmentBinary(
          requireParam(ctx, 'id'),
          requireParam(ctx, 'attachmentId'),
        );
        if (ctx.res.writableEnded || ctx.res.destroyed) {
          return;
        }
        ctx.res.writeHead(200, {
          'Content-Type': attachment.mimeType,
          'Content-Length': buffer.length,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        });
        ctx.res.end(buffer);
      }),
    },

    // Requirement cards (M3 C4-A · 07 §7「需求卡」)
    {
      method: 'GET',
      path: '/api/channels/:id/requirement-cards',
      auth: 'daemon_bearer',
      handler: wrapHandler((ctx) => {
        if (ctx.searchParams.getAll('role').length > 1) {
          throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate role query parameter.');
        }
        const roleParam = ctx.searchParams.get('role');
        const parsedQuery = ListRequirementCardsQuerySchema.safeParse(
          roleParam !== null ? { role: roleParam } : {},
        );
        if (!parsedQuery.success) {
          throw new HttpRequestError(
            400,
            'INVALID_QUERY',
            'Invalid role query parameter: expected "source" or "target".',
          );
        }
        const cards = requireRequirementCards(deps).listByChannel(
          requireParam(ctx, 'id'),
          parsedQuery.data.role,
        );
        ctx.sendJson(200, ListRequirementCardsResponseSchema.parse({ cards }));
      }),
    },
    {
      method: 'POST',
      path: '/api/channels/:id/requirement-cards',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const body = await ctx.readJsonBody<unknown>({
          maxBytes: defaultMaxBytes,
          allowEmpty: true,
        });
        const card = await requireRequirementCards(deps).extractFromRoom(
          requireParam(ctx, 'id'),
          body ?? {},
        );
        ctx.sendJson(201, RequirementCardResponseSchema.parse({ card }));
      }),
    },
    {
      method: 'POST',
      path: '/api/requirement-cards/:id/handoff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const result = await requireRequirementCards(deps).handoff(requireParam(ctx, 'id'));
        ctx.sendJson(200, HandoffRequirementCardResponseSchema.parse(result));
      }),
    },
  ];
}
