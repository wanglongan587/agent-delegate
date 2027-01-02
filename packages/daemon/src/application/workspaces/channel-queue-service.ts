import { DaemonServiceError } from '../../ports/service-errors.js';
import { randomUUID } from 'node:crypto';
import {
  type AdapterId,
  EntityIdSchema,
  type Message,
  type ReasoningEffort,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type {
  ChannelQueueRepositoryPort as ChannelQueueRepository,
  ChannelTurnQueueRowPort as ChannelTurnQueueRow,
} from '../../ports/repositories.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';

export interface QueuedChannelTurn {
  readonly legacyUnconfirmed?: boolean;
  readonly queueItemId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly createdAt: string;
}

export interface EnqueueChannelTurnInput {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
}

export interface EnqueueChannelTurnResult {
  readonly queueItemId: string;
  readonly position: number;
  readonly queuedCount: number;
  readonly queuedRunIds: readonly string[];
}

export interface ChannelQueueState {
  readonly channelId: string;
  readonly queuedCount: number;
  readonly queuedRunIds: readonly string[];
  readonly steeringInFlight: boolean;
}

export interface ReconcileChannelQueueStartupOptions {
  readonly channelsRepo?: Pick<ChannelsRepository, 'findById'>;
  readonly messagesRepo?: Pick<MessagesRepository, 'findById' | 'listByChannel' | 'create'>;
  readonly eventBus?: Pick<EventBus, 'publish'>;
}

export interface ChannelQueueStartupReconciliationResult {
  readonly restoredCount: number;
  readonly requeuedDispatchingIds: readonly string[];
  readonly consumedDispatchingIds: readonly string[];
  readonly noticedInterruptedIds: readonly string[];
  readonly deletedOrphanIds: readonly string[];
}

export interface ChannelQueueServiceOptions {
  readonly eventBus: EventBus;
  readonly channelQueueRepo?: ChannelQueueRepository;
  readonly deferDrainUntilListen?: boolean;
  readonly getLatestMessageId?: (channelId: string) => number | null;
  readonly isChannelIdle?: (channelId: string) => boolean | Promise<boolean>;
  readonly onDispatch?: (item: QueuedChannelTurn) => Promise<void> | void;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly onDispatchError?: (item: QueuedChannelTurn, error: unknown) => void;
}

function toQueuedChannelTurn(row: ChannelTurnQueueRow): QueuedChannelTurn {
  return {
    queueItemId: row.queueItemId,
    workspaceId: row.workspaceId,
    channelId: row.channelId,
    content: row.content,
    ...(row.legacyUnconfirmed ? { legacyUnconfirmed: true } : {}),
    ...(row.roleId !== undefined ? { roleId: row.roleId } : {}),
    ...(row.mentionedAgentIds !== undefined
      ? { mentionedAgentIds: [...row.mentionedAgentIds] }
      : {}),
    ...(row.mentionedSkillIds !== undefined
      ? { mentionedSkillIds: [...row.mentionedSkillIds] }
      : {}),
    ...(row.attachmentIds !== undefined ? { attachmentIds: [...row.attachmentIds] } : {}),
    ...(row.adapterOverride !== undefined ? { adapterOverride: row.adapterOverride } : {}),
    ...(row.modelOverride !== undefined ? { modelOverride: row.modelOverride } : {}),
    ...(row.effortOverride !== undefined ? { effortOverride: row.effortOverride } : {}),
    createdAt: row.createdAt,
  };
}

export class ChannelQueueService {
  private readonly eventBus: EventBus;
  private readonly channelQueueRepo: ChannelQueueRepository | undefined;
  private readonly getLatestMessageId: ((channelId: string) => number | null) | undefined;
  private isChannelIdleFn: (channelId: string) => boolean | Promise<boolean>;
  private onDispatchFn: (item: QueuedChannelTurn) => Promise<void> | void;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly onDispatchError: ((item: QueuedChannelTurn, error: unknown) => void) | undefined;

  private readonly queues = new Map<string, QueuedChannelTurn[]>();
  private readonly workspaceByChannel = new Map<string, string>();
  private readonly steeringCounts = new Map<string, number>();
  private readonly drainLocks = new Map<string, Promise<void>>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cancelRetry(channelId: string) {
    clearTimeout(this.retryTimers.get(channelId));
    this.retryTimers.delete(channelId);
  }
  private readonly dispatchingChannels = new Set<string>();
  private readonly pendingRedrain = new Set<string>();
  private drainReady: boolean;
  private pausedForShutdown = false;
  private disposed = false;

  constructor(options: ChannelQueueServiceOptions) {
    this.eventBus = options.eventBus;
    this.channelQueueRepo = options.channelQueueRepo;
    this.drainReady = options.deferDrainUntilListen !== true;
    this.getLatestMessageId = options.getLatestMessageId;
    this.isChannelIdleFn = options.isChannelIdle ?? (() => true);
    this.onDispatchFn = options.onDispatch ?? (() => undefined);
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => `q_${randomUUID()}`);
    this.onDispatchError = options.onDispatchError;
  }

  configureHandlers(handlers: {
    readonly isChannelIdle?: (channelId: string) => boolean | Promise<boolean>;
    readonly onDispatch?: (item: QueuedChannelTurn) => Promise<void> | void;
  }): void {
    if (handlers.isChannelIdle !== undefined) {
      this.isChannelIdleFn = handlers.isChannelIdle;
    }
    if (handlers.onDispatch !== undefined) {
      this.onDispatchFn = handlers.onDispatch;
    }
  }

  private isSteering(channelId: string): boolean {
    return (this.steeringCounts.get(channelId) ?? 0) > 0;
  }

  private safePublishQueueUpdated(
    workspaceId: string,
    channelId: string,
    items: readonly QueuedChannelTurn[],
  ): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish({
        event_type: 'channel.queue_updated',
        workspace_id: workspaceId,
        channel_id: channelId,
        payload: {
          workspaceId,
          channelId,
          queuedCount: items.length,
          queuedRunIds: items.map((item) => item.queueItemId),
        },
      });
    } catch {
      // EventBus or SQLite store may be closed during shutdown.
    }
  }

  private safePublishDispatchFailed(item: QueuedChannelTurn, error: unknown): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    try {
      const reason =
        error instanceof Error && error.message.trim().length > 0 ? error.message : String(error);
      this.eventBus.publish({
        event_type: 'channel.queue_item_failed',
        workspace_id: item.workspaceId,
        channel_id: item.channelId,
        payload: {
          workspaceId: item.workspaceId,
          channelId: item.channelId,
          queueItemId: item.queueItemId,
          reason,
        },
      });
    } catch {
      // EventBus or SQLite store may be closed during shutdown.
    }
  }

  private async withChannelDrainLock<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.drainLocks.get(channelId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.drainLocks.set(channelId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.drainLocks.get(channelId) === chained) {
        this.drainLocks.delete(channelId);
      }
    }
  }

  /**
   * Pre-traffic startup recovery: reconciles any leftover `'dispatching'` rows idempotently
   * (consuming rows whose user/agent turn was already persisted, requeueing rows interrupted before
   * persistence) and loads all persisted `'queued'` rows in `(channel_id, seq)` FIFO order into
   * memory without starting drains yet when `deferDrainUntilListen` is active.
   */
  reconcileStartup(
    opts?: ReconcileChannelQueueStartupOptions,
  ): ChannelQueueStartupReconciliationResult {
    if (this.channelQueueRepo === undefined || this.disposed || !this.isStoreOpen()) {
      return {
        restoredCount: 0,
        requeuedDispatchingIds: [],
        consumedDispatchingIds: [],
        noticedInterruptedIds: [],
        deletedOrphanIds: [],
      };
    }

    this.queues.clear();
    this.workspaceByChannel.clear();

    const requeuedDispatchingIds: string[] = [];
    const consumedDispatchingIds: string[] = [];
    const noticedInterruptedIds: string[] = [];
    const deletedOrphanIds: string[] = [];
    const eventPublisher = opts?.eventBus ?? this.eventBus;

    const dispatchingRows = this.channelQueueRepo.listDispatching();
    for (const row of dispatchingRows) {
      if (opts?.channelsRepo !== undefined && opts.channelsRepo.findById(row.channelId) === null) {
        this.channelQueueRepo.delete(row.queueItemId);
        deletedOrphanIds.push(row.queueItemId);
        continue;
      }

      let persistedMsg: Message | null = null;
      let channelMsgs: Message[] | null = null;

      if (opts?.messagesRepo !== undefined) {
        if (row.dispatchedMessageId !== undefined && row.dispatchedMessageId !== null) {
          persistedMsg = opts.messagesRepo.findById(row.dispatchedMessageId);
        }
        channelMsgs = opts.messagesRepo.listByChannel(row.channelId);
        if (persistedMsg?.channelId !== row.channelId || persistedMsg?.senderType !== 'user')
          persistedMsg = null;
      }

      if (persistedMsg !== null) {
        const hasFollowUp =
          channelMsgs !== null &&
          channelMsgs.some(
            (m) =>
              m.id > persistedMsg.id && (m.senderType === 'agent' || m.senderType === 'system'),
          );
        if (!hasFollowUp && opts?.messagesRepo !== undefined) {
          const preview = row.content.length > 80 ? `${row.content.slice(0, 77)}...` : row.content;
          const notice = opts.messagesRepo.create({
            channelId: row.channelId,
            senderType: 'system',
            senderAgentId: null,
            content: `[system] Queued turn "${preview}" was already recorded before daemon restart and interrupted before completion.`,
            metadata: {},
            createdAt: this.now(),
          });
          try {
            eventPublisher.publish({
              event_type: 'message.created',
              workspace_id: row.workspaceId,
              channel_id: row.channelId,
              created_at: notice.createdAt,
              payload: { message: notice },
            });
          } catch {
            // Best-effort notice publish during startup.
          }
          noticedInterruptedIds.push(row.queueItemId);
        }
        this.channelQueueRepo.delete(row.queueItemId);
        consumedDispatchingIds.push(row.queueItemId);
      } else {
        this.channelQueueRepo.requeueDispatching(row.queueItemId);
        requeuedDispatchingIds.push(row.queueItemId);
      }
    }

    const queuedRows = this.channelQueueRepo.listAll({ status: 'queued' });
    let restoredCount = 0;
    for (const row of queuedRows) {
      if (opts?.channelsRepo !== undefined && opts.channelsRepo.findById(row.channelId) === null) {
        this.channelQueueRepo.delete(row.queueItemId);
        deletedOrphanIds.push(row.queueItemId);
        continue;
      }
      const turn = toQueuedChannelTurn(row);
      let list = this.queues.get(turn.channelId);
      if (list === undefined) {
        list = [];
        this.queues.set(turn.channelId, list);
      }
      list.push(turn);
      this.workspaceByChannel.set(turn.channelId, turn.workspaceId);
      restoredCount += 1;
    }

    return {
      restoredCount,
      requeuedDispatchingIds,
      consumedDispatchingIds,
      noticedInterruptedIds,
      deletedOrphanIds,
    };
  }

  /**
   * Invoked strictly AFTER `server.start()` resolves (HTTP/WS ports & `baseUrlGetter()` live):
   * emits `channel.queue_updated` for restored queues and starts draining idle channels in FIFO order.
   */
  startDrainAfterListen(): void {
    if (this.disposed || this.pausedForShutdown || !this.isStoreOpen()) {
      return;
    }
    this.drainReady = true;
    const restoredEntries = [...this.queues.entries()].filter(([, items]) => items.length > 0);
    for (const [channelId, items] of restoredEntries) {
      this.safePublishQueueUpdated(items[0]!.workspaceId, channelId, items);
    }
    for (const [channelId] of restoredEntries) {
      void this.drainNextIfIdle(channelId).catch(() => {
        // Dispatch errors are already routed via onDispatchError.
      });
    }
  }

  /**
   * Stops any new queued turns from popping/dispatching while daemon shutdown tears down active
   * processes, preserving all `'queued'` rows in SQLite for the next startup.
   */
  pauseForShutdown(): void {
    this.pausedForShutdown = true;
    this.pendingRedrain.clear();
  }

  recordDispatchedMessage(queueItemId: string, messageId: number): void {
    if (this.channelQueueRepo !== undefined && this.isStoreOpen()) {
      this.channelQueueRepo.recordDispatchedMessage(queueItemId, messageId);
    }
  }

  enqueue(input: EnqueueChannelTurnInput): EnqueueChannelTurnResult {
    if (this.disposed) {
      throw new Error('ChannelQueueService is disposed.');
    }
    const workspaceId = EntityIdSchema.parse(input.workspaceId);
    const channelId = EntityIdSchema.parse(input.channelId);
    const rawId = this.idGenerator();
    const queueItemId = EntityIdSchema.parse(rawId);

    const item: QueuedChannelTurn = {
      queueItemId,
      workspaceId,
      channelId,
      content: input.content,
      ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
      ...(input.mentionedAgentIds !== undefined
        ? { mentionedAgentIds: [...input.mentionedAgentIds] }
        : {}),
      ...(input.mentionedSkillIds !== undefined
        ? { mentionedSkillIds: [...input.mentionedSkillIds] }
        : {}),
      ...(input.attachmentIds !== undefined ? { attachmentIds: [...input.attachmentIds] } : {}),
      ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
      ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
      ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
      createdAt: this.now(),
    };

    if (this.channelQueueRepo !== undefined && this.isStoreOpen()) {
      this.channelQueueRepo.enqueue(item);
    }

    let list = this.queues.get(channelId);
    if (list === undefined) {
      list = [];
      this.queues.set(channelId, list);
    }
    list.push(item);
    this.workspaceByChannel.set(channelId, workspaceId);

    const queuedRunIds = list.map((entry) => entry.queueItemId);
    this.safePublishQueueUpdated(workspaceId, channelId, list);

    return {
      queueItemId,
      position: list.length,
      queuedCount: list.length,
      queuedRunIds,
    };
  }

  list(channelId: string): readonly QueuedChannelTurn[] {
    const list = this.queues.get(channelId);
    return list === undefined ? [] : [...list];
  }

  getState(channelId: string): ChannelQueueState {
    const list = this.queues.get(channelId) ?? [];
    return {
      channelId,
      queuedCount: list.length,
      queuedRunIds: list.map((item) => item.queueItemId),
      steeringInFlight: this.isSteering(channelId),
    };
  }

  clear(channelId: string, workspaceId?: string): number {
    this.cancelRetry(channelId);
    const existing = this.queues.get(channelId);
    let clearedCount = existing?.length ?? 0;
    this.queues.delete(channelId);
    this.pendingRedrain.delete(channelId);

    if (this.channelQueueRepo !== undefined && this.isStoreOpen()) {
      const repoCleared = this.channelQueueRepo.clearChannel(channelId);
      clearedCount = Math.max(clearedCount, repoCleared);
    }

    const resolvedWorkspaceId = workspaceId ?? this.workspaceByChannel.get(channelId);
    if (workspaceId === undefined) {
      this.workspaceByChannel.delete(channelId);
    } else {
      this.workspaceByChannel.set(channelId, workspaceId);
    }

    if (resolvedWorkspaceId !== undefined) {
      this.safePublishQueueUpdated(resolvedWorkspaceId, channelId, []);
    }
    return clearedCount;
  }

  beginSteer(channelId: string): void {
    if (this.disposed) {
      return;
    }
    const prev = this.steeringCounts.get(channelId) ?? 0;
    this.steeringCounts.set(channelId, prev + 1);
  }

  async endSteer(channelId: string, opts?: { readonly drainIfIdle?: boolean }): Promise<boolean> {
    const prev = this.steeringCounts.get(channelId) ?? 0;
    if (prev <= 1) {
      this.steeringCounts.delete(channelId);
    } else {
      this.steeringCounts.set(channelId, prev - 1);
    }

    if (
      this.disposed ||
      this.pausedForShutdown ||
      !this.drainReady ||
      this.isSteering(channelId) ||
      opts?.drainIfIdle === false
    ) {
      return false;
    }
    const remaining = this.queues.get(channelId);
    if (remaining === undefined || remaining.length === 0) {
      return false;
    }
    return this.drainNextIfIdle(channelId);
  }

  async drainNextIfIdle(channelId: string): Promise<boolean> {
    if (this.disposed || this.pausedForShutdown || !this.drainReady || !this.isStoreOpen()) {
      return false;
    }
    if (this.isSteering(channelId)) {
      return false;
    }
    if (this.dispatchingChannels.has(channelId)) {
      this.pendingRedrain.add(channelId);
      return false;
    }

    let dispatchedAny = false;

    for (;;) {
      const nextItem = await this.withChannelDrainLock(
        channelId,
        async (): Promise<QueuedChannelTurn | null> => {
          if (
            this.disposed ||
            this.pausedForShutdown ||
            !this.drainReady ||
            !this.isStoreOpen() ||
            this.isSteering(channelId) ||
            this.dispatchingChannels.has(channelId)
          ) {
            return null;
          }
          const list = this.queues.get(channelId);
          if (list === undefined || list.length === 0) {
            return null;
          }
          if (
            list[0]?.legacyUnconfirmed &&
            (this.channelQueueRepo?.findById(list[0].queueItemId)?.legacyUnconfirmed ??
              !this.channelQueueRepo)
          ) {
            this.safePublishDispatchFailed(
              list[0],
              new Error('升级前的排队请求缺少分工或执行回执，需核对后再继续。'),
            );
            return null;
          }
          let idle: boolean;
          try {
            idle = await this.isChannelIdleFn(channelId);
          } catch {
            idle = false;
          }
          if (
            !idle ||
            this.disposed ||
            this.pausedForShutdown ||
            !this.drainReady ||
            !this.isStoreOpen() ||
            this.isSteering(channelId)
          ) {
            return null;
          }
          this.cancelRetry(channelId);
          const popped = list.shift()!;
          if (list.length === 0) {
            this.queues.delete(channelId);
          }
          if (this.channelQueueRepo !== undefined && this.isStoreOpen()) {
            const afterMessageId = this.getLatestMessageId?.(channelId) ?? null;
            this.channelQueueRepo.markDispatching(popped.queueItemId, {
              afterMessageId,
              dispatchStartedAt: this.now(),
            });
          }
          this.dispatchingChannels.add(channelId);
          this.safePublishQueueUpdated(popped.workspaceId, channelId, list);
          return popped;
        },
      );

      if (nextItem === null) {
        break;
      }

      dispatchedAny = true;
      let dispatchFailed = false;
      try {
        await this.onDispatchFn(nextItem);
        if (this.channelQueueRepo !== undefined && this.isStoreOpen()) {
          this.channelQueueRepo.markCompleted(nextItem.queueItemId);
        }
      } catch (err) {
        // Admission failed before the message was recorded. Other errors may follow a write.
        if (
          err instanceof DaemonServiceError &&
          err.code === 'ROUTING_UNAVAILABLE' &&
          !this.channelQueueRepo?.findById(nextItem.queueItemId)?.dispatchedMessageId
        ) {
          this.pendingRedrain.delete(channelId);
          if (!this.disposed && this.isStoreOpen()) {
            if (
              this.channelQueueRepo &&
              !this.channelQueueRepo.requeueDispatching(nextItem.queueItemId)
            )
              break;
            if (!this.pausedForShutdown) {
              const timer = setTimeout(() => {
                this.retryTimers.delete(channelId);
                void this.drainNextIfIdle(channelId).catch(() => {});
              }, 60000);
              timer.unref();
              this.retryTimers.set(channelId, timer);
            }
            const waiting = this.queues.get(channelId) ?? [];
            waiting.unshift(nextItem);
            this.queues.set(channelId, waiting);
            this.safePublishQueueUpdated(nextItem.workspaceId, channelId, waiting);
            this.safePublishDispatchFailed(nextItem, err);
          }
          break;
        }
        dispatchFailed = true;
        this.safePublishDispatchFailed(nextItem, err);
        if (
          !this.pausedForShutdown &&
          !this.disposed &&
          this.channelQueueRepo !== undefined &&
          this.isStoreOpen()
        ) {
          this.channelQueueRepo.markCompleted(nextItem.queueItemId);
        }
        this.onDispatchError?.(nextItem, err);
      } finally {
        this.dispatchingChannels.delete(channelId);
      }

      if (this.disposed || this.pausedForShutdown || !this.isStoreOpen()) {
        break;
      }

      const shouldContinue = dispatchFailed || this.pendingRedrain.delete(channelId);
      if (!shouldContinue) {
        break;
      }
      const remaining = this.queues.get(channelId);
      if (remaining === undefined || remaining.length === 0 || this.isSteering(channelId)) {
        break;
      }
    }

    return dispatchedAny;
  }

  dispose(): void {
    this.disposed = true;
    this.pausedForShutdown = true;
    // Preserve persisted 'queued' rows in SQLite across graceful shutdown/restart.
    this.queues.clear();
    this.workspaceByChannel.clear();
    this.steeringCounts.clear();
    for (const id of this.retryTimers.keys()) this.cancelRetry(id);
    this.dispatchingChannels.clear();
    this.pendingRedrain.clear();
  }
}
