import type {
  AbortChannelResponse,
  AddChannelMemberRequest,
  ChannelMemberResponse,
  ChannelResponse,
  CreateChannelRequestInput,
  DeleteChannelResponse,
  DiscardChannelWorktreeResponse,
  GroupRoomDetailResponse,
  HandoffRequirementCardResponse,
  ListChannelMembersResponse,
  ListChannelMessagesQueryInput,
  ListChannelMessagesResponse,
  ListChannelsQuery,
  ListChannelsResponse,
  ListRequirementCardsResponse,
  PostChannelMessageRequestInput,
  PostChannelMessageResponse,
  QueueChannelMessageRequest,
  QueueChannelMessageRequestInput,
  QueueChannelMessageResponse,
  RemoveChannelMemberResponse,
  RequirementCardListRole,
  RequirementCardResponse,
  SteerChannelRequest,
  SteerChannelResponse,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
  UploadChannelAttachmentRequest,
  UploadChannelAttachmentResponse,
} from '@agent-delegate/contracts';
import { buildQueryString, type DaemonHttpTransport } from './http-transport.js';

export function createChannelsAndRoomsApi(transport: DaemonHttpTransport) {
  return {
    listChannels(workspaceId: string, query?: ListChannelsQuery): Promise<ListChannelsResponse> {
      const qs = buildQueryString({ type: query?.type });
      return transport.request<ListChannelsResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/channels${qs}`,
      );
    },
    createRequirementCard(channelId: string): Promise<RequirementCardResponse> {
      return transport.request<RequirementCardResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/requirement-cards`,
        {},
      );
    },
    listRequirementCards(
      channelId: string,
      role: RequirementCardListRole,
    ): Promise<ListRequirementCardsResponse> {
      return transport.request<ListRequirementCardsResponse>(
        'GET',
        `/api/channels/${encodeURIComponent(channelId)}/requirement-cards?role=${role}`,
      );
    },
    handoffRequirementCard(cardId: string): Promise<HandoffRequirementCardResponse> {
      return transport.request<HandoffRequirementCardResponse>(
        'POST',
        `/api/requirement-cards/${encodeURIComponent(cardId)}/handoff`,
        {},
      );
    },
    createChannel(workspaceId: string, body: CreateChannelRequestInput): Promise<ChannelResponse> {
      return transport.request<ChannelResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/channels`,
        body,
      );
    },
    getChannel(channelId: string): Promise<GroupRoomDetailResponse> {
      return transport.request<GroupRoomDetailResponse>(
        'GET',
        `/api/channels/${encodeURIComponent(channelId)}`,
      );
    },
    updateChannel(
      channelId: string,
      body: UpdateChannelRequest | UpdateGroupRoomRequest,
    ): Promise<ChannelResponse> {
      return transport.request<ChannelResponse>(
        'PATCH',
        `/api/channels/${encodeURIComponent(channelId)}`,
        body,
      );
    },
    deleteChannel(channelId: string): Promise<DeleteChannelResponse> {
      return transport.request<DeleteChannelResponse>(
        'DELETE',
        `/api/channels/${encodeURIComponent(channelId)}`,
      );
    },
    listChannelMembers(channelId: string): Promise<ListChannelMembersResponse> {
      return transport.request<ListChannelMembersResponse>(
        'GET',
        `/api/channels/${encodeURIComponent(channelId)}/members`,
      );
    },
    addChannelMember(
      channelId: string,
      body: AddChannelMemberRequest,
    ): Promise<ChannelMemberResponse> {
      return transport.request<ChannelMemberResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/members`,
        body,
      );
    },
    updateChannelMember(
      channelId: string,
      agentId: string,
      body: UpdateChannelMemberRequest,
    ): Promise<ChannelMemberResponse> {
      return transport.request<ChannelMemberResponse>(
        'PATCH',
        `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(agentId)}`,
        body,
      );
    },
    removeChannelMember(
      channelId: string,
      agentId: string,
    ): Promise<RemoveChannelMemberResponse> {
      return transport.request<RemoveChannelMemberResponse>(
        'DELETE',
        `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(agentId)}`,
      );
    },
    listMessages(
      channelId: string,
      query?: ListChannelMessagesQueryInput,
    ): Promise<ListChannelMessagesResponse> {
      const qs = buildQueryString({
        afterId: query?.afterId,
        limit: query?.limit,
        includeTimelineOutput: query?.includeTimelineOutput,
      });
      return transport.request<ListChannelMessagesResponse>(
        'GET',
        `/api/channels/${encodeURIComponent(channelId)}/messages${qs}`,
      );
    },
    postMessage(
      channelId: string,
      body: PostChannelMessageRequestInput,
    ): Promise<PostChannelMessageResponse> {
      return transport.request<PostChannelMessageResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/messages`,
        body,
      );
    },
    uploadChannelAttachment(
      channelId: string,
      body: UploadChannelAttachmentRequest,
    ): Promise<UploadChannelAttachmentResponse> {
      return transport.request<UploadChannelAttachmentResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/attachments`,
        body,
      );
    },
    getChannelAttachmentBlob(
      channelId: string,
      attachmentId: string,
    ): Promise<{ readonly blob: Blob; readonly mimeType: string }> {
      return transport.requestAuthenticatedBlob(
        `/api/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(attachmentId)}`,
        'attachment',
      );
    },
    steerChannel(channelId: string, body: SteerChannelRequest): Promise<SteerChannelResponse> {
      return transport.request<SteerChannelResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/steer`,
        body,
      );
    },
    queueChannelMessage(
      channelId: string,
      body: QueueChannelMessageRequestInput | QueueChannelMessageRequest,
    ): Promise<QueueChannelMessageResponse> {
      return transport.request<QueueChannelMessageResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/queue`,
        body,
      );
    },
    abortChannel(channelId: string): Promise<AbortChannelResponse> {
      return transport.request<AbortChannelResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/abort`,
        {},
      );
    },
    discardChannelWorktree(channelId: string): Promise<DiscardChannelWorktreeResponse> {
      return transport.request<DiscardChannelWorktreeResponse>(
        'POST',
        `/api/channels/${encodeURIComponent(channelId)}/worktree/discard`,
        {},
      );
    },
  };
}
