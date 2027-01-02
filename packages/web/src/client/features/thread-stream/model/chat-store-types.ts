import type {
  AbortChannelResponse,
  AddChannelMemberRequest,
  Channel,
  ChannelTasksResponse,
  ChannelMember,
  CreateChannelRequestInput,
  EventEnvelope,
  Message,
  PostChannelMessageRequestInput,
  QueueChannelMessageRequest,
  QueueChannelMessageRequestInput,
  QueueChannelMessageResponse,
  SteerChannelRequest,
  SteerChannelResponse,
  ToolCategory,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
} from '@agent-delegate/contracts';
import type { ApiClient } from '../../../shared/api/api-client.js';
import { foldPathToWorkspaceRelative } from '../../../shared/lib/path-linkifier.js';
import { type DaemonReconnectedInfo, useAppStore } from '../../../shared/state/app-store.js';
import type {
  ChatStoreSnapshot,
  RunStreamBuffer,
  SubtaskDrawerFocusIntent,
  ToolCallEntry,
} from '../../../shared/state/types.js';

export const PENDING_PERSIST_TIMEOUT_MS = 5_000;
export const pendingPersistTimersByRunId = new Map<string, ReturnType<typeof setTimeout>>();

type ChannelSubmissionKind = 'send' | 'queue' | 'steer';

export interface PendingChannelSubmission {
  readonly token: number;
  readonly kind: ChannelSubmissionKind;
  readonly submittedVersion: number;
}

export type ChannelQueueKnowledge =
  | { readonly kind: 'known_zero' }
  | { readonly kind: 'known_count'; readonly count: number }
  | {
      readonly kind: 'unknown';
      readonly reason: 'missing' | 'pending_queue' | 'reconnected';
      readonly minCount?: number;
    };

export function resolveChannelQueueKnowledge(
  state: Pick<
    ChatStoreExtendedSnapshot,
    | 'queuedCountByChannel'
    | 'queuedItemsByChannel'
    | 'pendingSubmissionByChannelId'
    | 'pendingQueueRequestsByChannelId'
    | 'queueUnknownAfterReconnectByChannelId'
  >,
  channelId: string | null,
): ChannelQueueKnowledge {
  if (channelId === null) {
    return { kind: 'unknown', reason: 'missing' };
  }
  const rawCount = state.queuedCountByChannel[channelId];
  const itemsLen = state.queuedItemsByChannel[channelId]?.length ?? 0;
  const pendingQueueReq =
    (state.pendingQueueRequestsByChannelId[channelId] ?? 0) > 0 ||
    state.pendingSubmissionByChannelId[channelId]?.kind === 'queue';
  if (pendingQueueReq) {
    const minCount = Math.max(typeof rawCount === 'number' ? rawCount : 0, itemsLen);
    return {
      kind: 'unknown',
      reason: 'pending_queue',
      ...(minCount > 0 ? { minCount } : {}),
    };
  }
  if (state.queueUnknownAfterReconnectByChannelId[channelId] === true) {
    const minCount = Math.max(typeof rawCount === 'number' ? rawCount : 0, itemsLen);
    return {
      kind: 'unknown',
      reason: 'reconnected',
      ...(minCount > 0 ? { minCount } : {}),
    };
  }
  if (rawCount === undefined) {
    return {
      kind: 'unknown',
      reason: 'missing',
      ...(itemsLen > 0 ? { minCount: itemsLen } : {}),
    };
  }
  if (rawCount === 0 && itemsLen > 0) {
    return { kind: 'unknown', reason: 'missing', minCount: itemsLen };
  }
  if (rawCount > 0) {
    return { kind: 'known_count', count: rawCount };
  }
  return { kind: 'known_zero' };
}

export function clearPendingPersistTimer(runId: string): void {
  const timer = pendingPersistTimersByRunId.get(runId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingPersistTimersByRunId.delete(runId);
  }
}

export function closeRunningToolCalls(
  toolCalls: readonly ToolCallEntry[],
): readonly ToolCallEntry[] {
  let changed = false;
  const next = toolCalls.map((tc) => {
    if (tc.status === 'running') {
      changed = true;
      return { ...tc, status: 'finished' as const };
    }
    return tc;
  });
  return changed ? next : toolCalls;
}

export interface ChatStoreActions {
  loadWorkspaceChannels(workspaceId: string): Promise<readonly Channel[]>;
  selectChannel(channelId: string | null): Promise<void>;
  createChannel(workspaceId: string, body: CreateChannelRequestInput): Promise<Channel>;
  upsertChannelRecord(channel: Channel): void;
  updateChannel(channelId: string, patch: UpdateChannelRequest): Promise<Channel>;
  updateGroupRoom(channelId: string, patch: UpdateGroupRoomRequest): Promise<Channel>;
  deleteChannel(channelId: string): Promise<void>;
  addChannelMember(channelId: string, body: AddChannelMemberRequest): Promise<ChannelMember>;
  updateChannelMember(
    channelId: string,
    agentId: string,
    body: UpdateChannelMemberRequest,
  ): Promise<ChannelMember>;
  removeChannelMember(channelId: string, agentId: string): Promise<void>;
  loadMessages(channelId: string, afterId?: number): Promise<readonly Message[]>;
  sendMessage(channelId: string, body: PostChannelMessageRequestInput): Promise<Message>;
  steerChannel(channelId: string, body: SteerChannelRequest): Promise<SteerChannelResponse>;
  queueChannelMessage(
    channelId: string,
    body: QueueChannelMessageRequestInput | QueueChannelMessageRequest,
  ): Promise<QueueChannelMessageResponse>;
  abortChannel(channelId: string): Promise<AbortChannelResponse>;
  pruneTerminalStreams(channelId?: string, options?: { readonly subtaskId?: string }): void;
  openSubtaskDrawer(subtaskId: string | null, intent?: SubtaskDrawerFocusIntent): void;
  setChannelDraft(channelId: string, draft: string): void;
  clearChannelDraft(channelId: string): void;
  clearChannelDraftIfVersion(channelId: string, expectedVersion: number): boolean;
  setRoomMentionDraft(channelId: string, mentionPrefix: string): void;
  consumeRoomMentionDraft(channelId: string): string | null;
  beginChannelSubmission(
    channelId: string,
    kind: ChannelSubmissionKind,
  ): PendingChannelSubmission | null;
  completeChannelSubmission(
    channelId: string,
    token: number,
    options: {
      readonly ok: boolean;
      readonly clearDraftOnSuccess?: boolean;
      readonly error?: string | null;
      readonly notice?: string | null;
    },
  ): { readonly cleared: boolean };
  beginChannelAbort(channelId: string): boolean;
  finishChannelAbort(channelId: string, error?: string | null): void;
  setChannelComposerError(channelId: string, message: string | null): void;
  setChannelComposerNotice(channelId: string, message: string | null): void;
  reconcileAfterDaemonReconnect(info: DaemonReconnectedInfo): Promise<void>;
  resyncAfterReplayTruncated(workspaceId: string | null): Promise<void>;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

interface ChatStoreExtendedSnapshot extends ChatStoreSnapshot {
  readonly channelTasks: Readonly<Record<string, ChannelTasksResponse>>;
  readonly taskTargetByChannel: Readonly<Record<string, number | null | undefined>>;
  readonly draftByChannelId: Readonly<Record<string, string>>;
  readonly draftVersionByChannelId: Readonly<Record<string, number>>;
  readonly roomMentionDraftByChannelId: Readonly<Record<string, string>>;
  readonly pendingSubmissionByChannelId: Readonly<Record<string, PendingChannelSubmission>>;
  readonly pendingQueueRequestsByChannelId: Readonly<Record<string, number>>;
  readonly queueUnknownAfterReconnectByChannelId: Readonly<Record<string, boolean>>;
  readonly abortingByChannelId: Readonly<Record<string, boolean>>;
  readonly composerErrorByChannelId: Readonly<Record<string, string | null>>;
  readonly composerNoticeByChannelId: Readonly<Record<string, string | null>>;
}

export type ChatStore = ChatStoreExtendedSnapshot & ChatStoreActions;

export interface ChatStoreDeps {
  getApiClient: () => ApiClient;
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function upsertChannel(list: readonly Channel[], channel: Channel): readonly Channel[] {
  const idx = list.findIndex((c) => c.id === channel.id);
  if (idx === -1) return [...list, channel];
  const next = [...list];
  next[idx] = channel;
  return next;
}

export function upsertMessage(list: readonly Message[], msg: Message): readonly Message[] {
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx !== -1) {
    const next = [...list];
    next[idx] = msg;
    return next;
  }
  const merged = [...list, msg];
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

export function mergeMessagesById(
  existing: readonly Message[],
  incoming: readonly Message[],
): readonly Message[] {
  const byId = new Map<number, Message>();
  for (const msg of existing) byId.set(msg.id, msg);
  for (const msg of incoming) byId.set(msg.id, msg);
  const merged = Array.from(byId.values());
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

export function upsertMember(
  list: readonly ChannelMember[],
  member: ChannelMember,
): readonly ChannelMember[] {
  const idx = list.findIndex((m) => m.rosterAgentId === member.rosterAgentId);
  if (idx === -1) return [...list, member];
  const next = [...list];
  next[idx] = member;
  return next;
}

function extractInspectedPaths(input: unknown): string[] {
  if (!isObjectRecord(input)) return [];
  const results: string[] = [];
  for (const key of ['path', 'filePath', 'file_path', 'targetFile', 'target_file', 'file']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) results.push(val.trim());
  }
  const paths = input['paths'];
  if (Array.isArray(paths)) {
    for (const item of paths) {
      if (typeof item === 'string' && item.trim().length > 0) results.push(item.trim());
    }
  }
  return results;
}

function isWriteOrEditTool(category: ToolCategory, toolName: string): boolean {
  return (
    category === 'edit' ||
    (category as string) === 'write' ||
    /^(edit|write|write_file|edit_file|multi_edit|multiedit|create_file|delete_file|apply_patch|patch_file|str_replace)/i.test(
      toolName,
    )
  );
}

export function mergePathsFromInput(
  prevInspected: readonly string[],
  prevEdited: readonly string[] | undefined,
  category: ToolCategory,
  toolName: string,
  input: unknown,
  workspaceId: string | null,
): { readonly inspectedFiles: readonly string[]; readonly editedFiles: readonly string[] } {
  const isWriteOrEdit = isWriteOrEditTool(category, toolName);
  const isReadOrSearch = !isWriteOrEdit && (category === 'read' || category === 'search');
  const rawPaths = isWriteOrEdit || isReadOrSearch ? extractInspectedPaths(input) : [];
  if (rawPaths.length === 0) {
    return { inspectedFiles: prevInspected, editedFiles: prevEdited ?? [] };
  }
  const wsRoot =
    workspaceId !== null
      ? (useAppStore.getState().workspaces.find((w) => w.id === workspaceId)?.repoPath ?? null)
      : null;
  const normalizedPaths = rawPaths.map((p) =>
    wsRoot !== null ? foldPathToWorkspaceRelative(p, wsRoot) : p,
  );
  const mergedInspected = [...prevInspected];
  const mergedEdited = [...(prevEdited ?? [])];
  if (isReadOrSearch) {
    for (const p of normalizedPaths) {
      if (p.length > 0 && !mergedInspected.includes(p)) mergedInspected.push(p);
    }
  } else if (isWriteOrEdit) {
    for (const p of normalizedPaths) {
      if (p.length > 0 && !mergedEdited.includes(p)) mergedEdited.push(p);
    }
  }
  return { inspectedFiles: mergedInspected, editedFiles: mergedEdited };
}

export function parseRawPointer(raw: unknown): ToolCallEntry['rawPointer'] {
  if (!isObjectRecord(raw) || typeof raw['logPath'] !== 'string') return undefined;
  return {
    logPath: raw['logPath'],
    ...(typeof raw['lineStart'] === 'number' ? { lineStart: raw['lineStart'] } : {}),
    ...(typeof raw['lineEnd'] === 'number' ? { lineEnd: raw['lineEnd'] } : {}),
  };
}

export function createEmptyStreamBuffer(
  runId: string,
  sessionId: string,
  event: EventEnvelope,
): RunStreamBuffer {
  return {
    runId,
    sessionId,
    channelId: event.channel_id,
    workspaceId: event.workspace_id,
    status: 'running',
    text: '',
    thinking: '',
    toolCalls: [],
    markers: [],
    inspectedFiles: [],
    editedFiles: [],
    usage: null,
    errorMessage: null,
    failureReason: null,
    startedAt: event.created_at,
    finishedAt: null,
  };
}

export function findChannelWorkspace(
  byWorkspace: Readonly<Record<string, readonly Channel[]>>,
  channelId: string,
): string | null {
  for (const [workspaceId, channels] of Object.entries(byWorkspace)) {
    if (channels.some((c) => c.id === channelId)) return workspaceId;
  }
  return null;
}

export function selectAdjacentSiblingChannel(
  byWorkspace: Readonly<Record<string, readonly Channel[]>>,
  deletedChannelId: string,
  explicitWorkspaceId?: string,
): string | null {
  const wsId = explicitWorkspaceId ?? findChannelWorkspace(byWorkspace, deletedChannelId);
  if (wsId === null) return null;
  const list = byWorkspace[wsId] ?? [];
  const idx = list.findIndex((c) => c.id === deletedChannelId);
  const remaining = list.filter((c) => c.id !== deletedChannelId);
  if (remaining.length === 0) return null;
  const fallbackIdx = idx >= 0 ? Math.min(idx, remaining.length - 1) : 0;
  return remaining[fallbackIdx]?.id ?? remaining[0]?.id ?? null;
}

export function toInitialChatSnapshot(): ChatStoreExtendedSnapshot {
  return {
    channelsByWorkspace: {},
    selectedChannelId: null,
    channelMembers: {},
    channelSessions: {},
    messagesByChannel: {},
    channelTasks: {},
    taskTargetByChannel: {},
    draftByChannelId: {},
    draftVersionByChannelId: {},
    roomMentionDraftByChannelId: {},
    pendingSubmissionByChannelId: {},
    pendingQueueRequestsByChannelId: {},
    queueUnknownAfterReconnectByChannelId: {},
    abortingByChannelId: {},
    composerErrorByChannelId: {},
    composerNoticeByChannelId: {},
    routingStatusByChannel: {},
    liveStreamsByRunId: {},
    subtaskDriverRunMetaByRunId: {},
    activeRunIdsByChannel: {},
    queuedCountByChannel: {},
    queuedItemsByChannel: {},
    subtaskDrawerId: null,
    subtaskDrawerFocusIntent: 'default',
    subtaskDrawerFocusNonce: 0,
    loadingChannels: false,
    loadingMessages: false,
    sendingMessage: false,
    error: null,
  };
}
