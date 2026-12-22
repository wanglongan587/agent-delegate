import { randomUUID } from 'node:crypto';
import {
  type AdapterId,
  type Channel,
  CreateRequirementCardRequestSchema,
  type Message,
  parseAgentMentions,
  type RequirementCard,
  type RequirementCardExtractionMeta,
  type RequirementCardListRole,
  type RosterAgent,
} from '@agent-delegate/shared';
import type {
  ChannelMembersRepository,
  ChannelsRepository,
  MessagesRepository,
} from '../db/repositories/channels.js';
import type { RequirementCardsRepository } from '../db/repositories/requirement-cards.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import { type DriverRunService, DriverRunServiceError } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import type { GroupService } from './group-service.js';
import {
  buildFallbackExtractionMeta,
  buildNormalizedTranscriptCorpus,
  buildRequirementCardExtractionPrompt,
  dedupeTrimmedStrings,
  DEFAULT_REQUIREMENT_CARD_EXTRACTION_TIMEOUT_MS,
  type ExtractionMemberInfo,
  formatExtractionFallbackReason,
  MAX_EXTRACTED_LIST_ITEMS,
  MAX_EXTRACTED_TITLE_CHARS,
  parseExtractedRequirementCardOutput,
  resolveExtractionModel,
  resolveRealRepoPath,
  sanitizeExtractionError,
  selectExtractionAdapter,
  validateExtractedCodePath,
} from './requirement-card-extractor.js';

/**
 * RequirementCardService — 圆桌需求卡真实结构化提取与转交。
 *
 * 诚实边界：
 * - 通过只读、无工具的 CLI 引擎（`disableAllTools: true, workspaceBound: false, readOnly: true,
 *   suppressBusEvents: true`）基于圆桌 transcript 提炼结构化 JSON。
 * - `agreedDecisions` / `excludedScope` 仅来自通过 Zod 校验的对话提取结果，无共识时诚实为空。
 * - `unresolved` 合并确定性「被点名且此后未发言」与提取出的未决项并去重。
 * - `relatedCodePaths` 合并消息 metadata 真实路径与经过安全/原文/存在性校验的对话路径并去重。
 * - 无可用引擎、超时、取消、CLI 异常或输出校验失败时，诚实降级为确定性基线并持久化
 *   `extraction: { mode: 'fallback', reasonCode, error, extractedAt }`，严禁编造内容。
 * - 转交 = 新建一条只带这张卡的干净规划频道；不自动触发规划者回合。
 */

const MAX_UNRESOLVED_ENTRIES = 50;
const MAX_RELATED_PATHS = 100;

export interface RequirementCardServiceOptions {
  readonly requirementCardsRepo: RequirementCardsRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly workspacesRepo?: Pick<WorkspacesRepository, 'findById'>;
  readonly driverRunService?: Pick<DriverRunService, 'create' | 'waitForRun' | 'abort' | 'disposeSession'>;
  readonly doctorService?: Pick<DoctorService, 'getCachedReport'>;
  readonly groups: Pick<GroupService, 'createChannel' | 'postMessage' | 'deleteChannel'>;
  readonly extractionAdapterId?: AdapterId;
  readonly extractionAdapterPreference?: readonly AdapterId[];
  readonly extractionModel?: string;
  readonly extractionTimeoutMs?: number;
  readonly isStoreOpen?: () => boolean;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export interface HandoffRequirementCardResult {
  readonly card: RequirementCard;
  readonly channel: Channel;
  readonly message: Message;
}

interface ExtractedFieldsResult {
  readonly title: string;
  readonly backgroundGoal: string;
  readonly agreedDecisions: readonly string[];
  readonly excludedScope: readonly string[];
  readonly unresolved: readonly string[];
  readonly relatedCodePaths: readonly string[];
  readonly extraSourceMessageIds: readonly number[];
  readonly extraction: RequirementCardExtractionMeta;
}

export class RequirementCardService {
  private readonly idGenerator: () => string;
  private readonly now: () => string;
  private readonly extractionTimeoutMs: number;
  private readonly activeRunIds = new Set<string>();
  private readonly inflightTasks = new Set<Promise<unknown>>();
  private disposed = false;

  constructor(private readonly options: RequirementCardServiceOptions) {
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.extractionTimeoutMs =
      typeof options.extractionTimeoutMs === 'number' &&
      Number.isFinite(options.extractionTimeoutMs) &&
      options.extractionTimeoutMs > 0
        ? Math.floor(options.extractionTimeoutMs)
        : DEFAULT_REQUIREMENT_CARD_EXTRACTION_TIMEOUT_MS;
  }

  private trackTask<T>(promise: Promise<T>): Promise<T> {
    this.inflightTasks.add(promise);
    const cleanup = (): void => {
      this.inflightTasks.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  abortAll(): void {
    this.disposed = true;
    const runs = this.options.driverRunService;
    if (runs !== undefined) {
      for (const runId of this.activeRunIds) {
        void runs.abort(runId).catch(() => {});
      }
    }
  }

  async whenIdle(): Promise<void> {
    await Promise.allSettled([...this.inflightTasks]);
  }

  private requireStoreOpen(): void {
    if (this.options.isStoreOpen !== undefined && !this.options.isStoreOpen()) {
      throw new DaemonServiceError(503, 'STORE_CLOSED', 'Store is closed.');
    }
  }

  private requireChannel(channelId: string): Channel {
    const channel = this.options.channelsRepo.findById(channelId);
    if (channel === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${channelId}" not found.`);
    }
    return channel;
  }

  private roomMembers(channelId: string): ExtractionMemberInfo[] {
    const members = this.options.channelMembersRepo.listByChannel(channelId);
    const out: ExtractionMemberInfo[] = [];
    for (const member of members) {
      const agent: RosterAgent | null = this.options.rosterAgentsRepo.findById(member.rosterAgentId);
      if (agent === null) {
        continue;
      }
      out.push({
        rosterAgentId: agent.id,
        displayName: agent.displayName,
        adapterId: agent.adapterId,
        model: agent.model,
        enabled: agent.enabled,
      });
    }
    return out;
  }

  private async runStructuredExtraction(input: {
    readonly channel: Channel;
    readonly firstUserMessage: Message;
    readonly messages: readonly Message[];
    readonly members: readonly ExtractionMemberInfo[];
    readonly deterministicUnresolved: readonly string[];
    readonly metadataPaths: readonly string[];
  }): Promise<ExtractedFieldsResult> {
    const extractedAt = this.now();
    const fallbackResult = (
      meta: RequirementCardExtractionMeta,
    ): ExtractedFieldsResult => ({
      title: input.channel.title,
      backgroundGoal: input.firstUserMessage.content,
      agreedDecisions: [],
      excludedScope: [],
      unresolved: input.deterministicUnresolved,
      relatedCodePaths: input.metadataPaths,
      extraSourceMessageIds: [],
      extraction: meta,
    });

    const runs = this.options.driverRunService;
    if (runs === undefined) {
      return fallbackResult(
        buildFallbackExtractionMeta({
          reasonCode: 'no_engine',
          error: '未配置可用的 CLI 提取引擎。',
          extractedAt,
          adapterId: null,
        }),
      );
    }

    if (this.disposed) {
      return fallbackResult(
        buildFallbackExtractionMeta({
          reasonCode: 'aborted',
          error: '服务正在关闭，已中断需求卡提取。',
          extractedAt,
          adapterId: null,
        }),
      );
    }

    const doctorReport = this.options.doctorService?.getCachedReport() ?? null;
    const adapterId = selectExtractionAdapter({
      explicitAdapterId: this.options.extractionAdapterId,
      roomMembers: input.members,
      doctorReport,
      preference: this.options.extractionAdapterPreference,
    });
    if (adapterId === null) {
      return fallbackResult(
        buildFallbackExtractionMeta({
          reasonCode: 'no_engine',
          error: '本机没有已安装且可用的 CLI 引擎用于需求卡提炼。',
          extractedAt,
          adapterId: null,
        }),
      );
    }

    const model = resolveExtractionModel({
      adapterId,
      doctorReport,
      explicitModel: this.options.extractionModel,
      roomMembers: input.members,
    });
    const memberNamesById = new Map(input.members.map((m) => [m.rosterAgentId, m.displayName]));
    const builtPrompt = buildRequirementCardExtractionPrompt({
      roomTitle: input.channel.title,
      firstUserMessage: input.firstUserMessage,
      messages: input.messages,
      memberNamesById,
      metadataPaths: input.metadataPaths,
      deterministicUnresolved: input.deterministicUnresolved,
    });

    const sessionId = `req_extract_${randomUUID().replace(/-/g, '')}`;
    let runId: string | null = null;
    try {
      let createdRunId: string;
      try {
        const created = await runs.create(
          {
            adapterId,
            sessionId,
            prompt: builtPrompt.prompt,
            ...(model !== undefined && model.trim().length > 0 ? { model: model.trim() } : {}),
            disableAllTools: true,
            workspaceBound: false,
            readOnly: true,
            timeoutMs: this.extractionTimeoutMs,
          },
          {
            suppressBusEvents: true,
            mcpSessionRole: 'group_member',
          },
        );
        createdRunId = created.runId;
      } catch (err) {
        const isUnavailable = err instanceof DriverRunServiceError && err.code === 'ADAPTER_UNAVAILABLE';
        const message = err instanceof Error ? err.message : String(err);
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: isUnavailable ? 'no_engine' : 'cli_error',
            error: isUnavailable
              ? `引擎 ${adapterId} 当前不可用：${message}`
              : `启动提取回合失败：${message}`,
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }

      runId = createdRunId;
      this.activeRunIds.add(runId);
      if (this.disposed) {
        await runs.abort(runId).catch(() => {});
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'aborted',
            error: '服务正在关闭，已中断需求卡提取。',
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }

      let completion;
      try {
        completion = await runs.waitForRun(runId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'cli_error',
            error: `等待提取回合结果失败：${message}`,
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }

      if (completion.status === 'timed_out') {
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'timeout',
            error: `需求卡提取超过 ${this.extractionTimeoutMs}ms 超时上限。`,
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }
      if (completion.status === 'aborted') {
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'aborted',
            error: completion.error ?? '需求卡提取回合已中断。',
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }
      if (completion.status !== 'completed') {
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'cli_error',
            error: completion.error ?? `CLI 提取回合以状态 ${completion.status} 结束。`,
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }

      const parsed = parseExtractedRequirementCardOutput(completion.text);
      if (!parsed.ok) {
        return fallbackResult(
          buildFallbackExtractionMeta({
            reasonCode: 'invalid_output',
            error: parsed.reason,
            extractedAt: this.now(),
            adapterId,
            model,
          }),
        );
      }

      const rawTitle = parsed.data.title?.trim() ?? '';
      const title =
        rawTitle.length > 0
          ? rawTitle.length <= MAX_EXTRACTED_TITLE_CHARS
            ? rawTitle
            : rawTitle.slice(0, MAX_EXTRACTED_TITLE_CHARS).trim() || input.channel.title
          : input.channel.title;

      const rawBackground = parsed.data.backgroundGoal?.trim() ?? '';
      const backgroundGoal =
        rawBackground.length > 0 ? rawBackground : input.firstUserMessage.content;

      const agreedDecisions = dedupeTrimmedStrings(
        parsed.data.agreedDecisions ?? [],
        MAX_EXTRACTED_LIST_ITEMS,
      );
      const excludedScope = dedupeTrimmedStrings(
        parsed.data.excludedScope ?? [],
        MAX_EXTRACTED_LIST_ITEMS,
      );
      const unresolved = dedupeTrimmedStrings(
        [...input.deterministicUnresolved, ...(parsed.data.unresolved ?? [])],
        MAX_UNRESOLVED_ENTRIES,
        (extra) => `（另有 ${extra} 条未决项未列出）`,
      );

      const workspace = this.options.workspacesRepo?.findById(input.channel.workspaceId) ?? null;
      const repoPath = workspace?.repoPath ?? null;
      const realRepoPath = resolveRealRepoPath(repoPath);
      const metadataPathSet = new Set(input.metadataPaths);
      const normalizedTranscriptCorpus = buildNormalizedTranscriptCorpus(input.messages);
      const validatedExtractedPaths: string[] = [];
      for (const candidate of parsed.data.relatedCodePaths ?? []) {
        const validPath = validateExtractedCodePath({
          rawPath: candidate,
          repoPath,
          realRepoPath,
          metadataPathSet,
          normalizedTranscriptCorpus,
        });
        if (validPath !== null) {
          validatedExtractedPaths.push(validPath);
        }
      }

      const relatedCodePaths = dedupeTrimmedStrings(
        [...input.metadataPaths, ...validatedExtractedPaths],
        MAX_RELATED_PATHS,
        (extra) => `（另有 ${extra} 个相关路径未列出）`,
      );

      return {
        title,
        backgroundGoal,
        agreedDecisions,
        excludedScope,
        unresolved,
        relatedCodePaths,
        extraSourceMessageIds: builtPrompt.includedMessageIds,
        extraction: {
          mode: 'llm',
          adapterId,
          ...(model !== undefined && model.trim().length > 0 ? { model: model.trim() } : {}),
          extractedAt: this.now(),
        },
      };
    } finally {
      if (runId !== null) {
        this.activeRunIds.delete(runId);
      }
      await runs.disposeSession(sessionId).catch(() => {});
    }
  }

  /** Extracts a structured requirement card from the room transcript via a read-only CLI engine, degrading honestly on failure. */
  async createFromRoom(channelId: string, rawInput: unknown): Promise<RequirementCard> {
    return this.trackTask(this.createFromRoomInternal(channelId, rawInput));
  }

  private async createFromRoomInternal(
    channelId: string,
    rawInput: unknown,
  ): Promise<RequirementCard> {
    this.requireStoreOpen();
    const parsedBody = CreateRequirementCardRequestSchema.safeParse(rawInput ?? {});
    if (!parsedBody.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create requirement card request.', {
        details: parsedBody.error.issues,
      });
    }

    const channel = this.requireChannel(channelId);
    if (channel.type !== 'group') {
      throw new DaemonServiceError(
        400,
        'NOT_A_GROUP_ROOM',
        'Requirement cards can only be created from a group room.',
      );
    }

    const messages = this.options.messagesRepo.listByChannel(channel.id);
    if (messages.length === 0) {
      throw new DaemonServiceError(
        409,
        'ROOM_HAS_NO_MESSAGES',
        '这个圆桌还没有任何发言，无法提炼需求卡。',
      );
    }

    const firstUserMessage = messages.find((m) => m.senderType === 'user');
    if (firstUserMessage === undefined) {
      throw new DaemonServiceError(
        409,
        'ROOM_HAS_NO_USER_MESSAGE',
        '这个圆桌还没有用户发言，无法确定背景目标。',
      );
    }

    const members = this.roomMembers(channel.id);
    const memberById = new Map(members.map((m) => [m.rosterAgentId, m]));
    const displayName = (agentId: string): string => memberById.get(agentId)?.displayName ?? agentId;

    const sourceMessageIds = new Set<number>([firstUserMessage.id]);
    const unresolved: string[] = [];
    const unresolvedSeen = new Set<string>();
    const relatedPaths: string[] = [];
    const relatedPathsSeen = new Set<string>();

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]!;
      const laterSpeakerIds = new Set<string>();
      for (let later = index + 1; later < messages.length; later += 1) {
        const sender = messages[later]!.senderAgentId;
        if (sender !== null) {
          laterSpeakerIds.add(sender);
        }
      }

      // --- 未决：谁点名了谁，被点名的人此后是否发过言 ---
      const mentions: Array<{ readonly targetId: string; readonly byLabel: string }> = [];
      if (message.senderType === 'user') {
        for (const targetId of message.metadata.mentionedAgentIds ?? []) {
          mentions.push({ targetId, byLabel: '你' });
        }
      } else if (message.senderType === 'agent' && message.senderAgentId !== null) {
        for (const targetId of parseAgentMentions(message.content, members)) {
          if (targetId === message.senderAgentId) {
            continue;
          }
          mentions.push({ targetId, byLabel: displayName(message.senderAgentId) });
        }
      }

      for (const mention of mentions) {
        const target = memberById.get(mention.targetId);
        if (target === undefined || !target.enabled) {
          continue;
        }
        sourceMessageIds.add(message.id);
        if (laterSpeakerIds.has(mention.targetId)) {
          continue;
        }
        const dedupeKey = `${mention.targetId}:${message.id}`;
        if (unresolvedSeen.has(dedupeKey)) {
          continue;
        }
        unresolvedSeen.add(dedupeKey);
        unresolved.push(
          `${mention.byLabel}点名了${target.displayName}，${target.displayName}此后还没有发言`,
        );
      }

      // --- 相关路径：真实 metadata ---
      for (const inspected of message.metadata.inspectedFiles ?? []) {
        if (!relatedPathsSeen.has(inspected)) {
          relatedPathsSeen.add(inspected);
          relatedPaths.push(inspected);
          sourceMessageIds.add(message.id);
        }
      }
      for (const changed of message.metadata.changedFiles ?? []) {
        if (!relatedPathsSeen.has(changed.path)) {
          relatedPathsSeen.add(changed.path);
          relatedPaths.push(changed.path);
          sourceMessageIds.add(message.id);
        }
      }
    }

    const cappedUnresolved = unresolved.slice(0, MAX_UNRESOLVED_ENTRIES);
    if (unresolved.length > MAX_UNRESOLVED_ENTRIES) {
      cappedUnresolved.push(
        `（另有 ${unresolved.length - MAX_UNRESOLVED_ENTRIES} 条未回应的点名未列出）`,
      );
    }
    const cappedPaths = relatedPaths.slice(0, MAX_RELATED_PATHS);
    if (relatedPaths.length > MAX_RELATED_PATHS) {
      cappedPaths.push(`（另有 ${relatedPaths.length - MAX_RELATED_PATHS} 个相关路径未列出）`);
    }

    const extracted = await this.runStructuredExtraction({
      channel,
      firstUserMessage,
      messages,
      members,
      deterministicUnresolved: cappedUnresolved,
      metadataPaths: cappedPaths,
    });

    this.requireStoreOpen();
    this.requireChannel(channel.id);

    for (const msgId of extracted.extraSourceMessageIds) {
      sourceMessageIds.add(msgId);
    }

    const sanitizedMeta: RequirementCardExtractionMeta =
      extracted.extraction.mode === 'fallback' && extracted.extraction.error !== undefined
        ? {
            ...extracted.extraction,
            error: sanitizeExtractionError(
              extracted.extraction.error,
              '需求卡结构化提取失败，已保留确定性基线。',
            ),
          }
        : extracted.extraction;

    return this.options.requirementCardsRepo.create({
      id: `card_${this.idGenerator()}`,
      workspaceId: channel.workspaceId,
      sourceGroupRoomId: channel.id,
      sourceMessageIds: [...sourceMessageIds].sort((a, b) => a - b),
      title: extracted.title,
      backgroundGoal: extracted.backgroundGoal,
      agreedDecisions: [...extracted.agreedDecisions],
      excludedScope: [...extracted.excludedScope],
      unresolved: [...extracted.unresolved],
      relatedCodePaths: [...extracted.relatedCodePaths],
      extraction: sanitizedMeta,
      createdAt: this.now(),
    });
  }

  findById(cardId: string): RequirementCard | null {
    return this.options.requirementCardsRepo.findById(cardId);
  }

  listByChannel(channelId: string, role: RequirementCardListRole): RequirementCard[] {
    this.requireStoreOpen();
    this.requireChannel(channelId);
    return role === 'target'
      ? this.options.requirementCardsRepo.listByTargetChannel(channelId)
      : this.options.requirementCardsRepo.listBySourceRoom(channelId);
  }

  /** Creates a clean planner channel carrying only this card, then marks the card handed off. */
  async handoff(cardId: string): Promise<HandoffRequirementCardResult> {
    this.requireStoreOpen();
    const card = this.options.requirementCardsRepo.findById(cardId);
    if (card === null) {
      throw new DaemonServiceError(
        404,
        'REQUIREMENT_CARD_NOT_FOUND',
        `RequirementCard "${cardId}" not found.`,
      );
    }
    if (card.status === 'handed_off') {
      throw new DaemonServiceError(
        409,
        'REQUIREMENT_CARD_ALREADY_HANDED_OFF',
        '这张需求卡已经转交过了。',
      );
    }

    const members = this.roomMembers(card.sourceGroupRoomId);
    const leadId = members.find((m) => m.enabled)?.rosterAgentId ?? null;

    const channel = this.options.groups.createChannel(card.workspaceId, {
      type: 'planner',
      title: card.title,
      plannerAgentId: leadId,
    });

    let message: Message;
    try {
      const posted = await this.options.groups.postMessage(
        channel.id,
        { content: renderCardMarkdown(card), triggerTurnLoop: false },
        { metadata: { requirementCardId: card.id } },
      );
      message = posted.message;
    } catch (err) {
      await this.options.groups.deleteChannel(channel.id).catch(() => {});
      throw err;
    }

    const updated = this.options.requirementCardsRepo.markHandedOff(
      card.id,
      channel.id,
      this.now(),
    );
    return { card: updated, channel, message };
  }
}

function renderCardMarkdown(card: RequirementCard): string {
  const lines: string[] = [
    `需求卡（来自圆桌「${card.title}」）`,
    '',
    `- 背景目标：${card.backgroundGoal}`,
    `- 已敲定决策：${card.agreedDecisions.length > 0 ? card.agreedDecisions.join('；') : '（本轮未能从对话中确定）'}`,
    `- 排除范围：${card.excludedScope.length > 0 ? card.excludedScope.join('；') : '（本轮未能从对话中确定）'}`,
    `- 未决：${card.unresolved.length > 0 ? card.unresolved.join('；') : '（没有未回应的点名）'}`,
    `- 相关路径：${card.relatedCodePaths.length > 0 ? card.relatedCodePaths.join('、') : '（本轮没有记录到相关路径）'}`,
  ];
  if (card.extraction?.mode === 'fallback') {
    lines.push(
      `- 提取状态：已降级为确定性基线（${formatExtractionFallbackReason(card.extraction)}）`,
    );
  }
  return lines.join('\n');
}
