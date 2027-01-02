import { randomUUID } from 'node:crypto';
import {
  type AdapterId,
  type Channel,
  CreateRequirementCardRequestSchema,
  type Message,
  parseAgentMentions,
  type RequirementCard,
  type RequirementCardListRole,
  type RosterAgent,
} from '@agent-delegate/contracts';
import type { DriverRunService } from '../runs/index.js';
import type {
  ChannelMembersRepositoryPort as ChannelMembersRepository,
  ChannelsRepositoryPort as ChannelsRepository,
} from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { RequirementCardsRepositoryPort as RequirementCardsRepository } from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import {
  DEFAULT_L1_ADAPTER_PREFERENCE,
  resolveL1RouterModel,
} from '../../domain/room/openmaus-routing-policy.js';
import { buildRequirementClauses } from '../../domain/plan/spec-trace-policy.js';
import {
  buildRequirementCardExtractionPrompt,
  capRequirementCardList,
  MAX_RELATED_PATHS,
  MAX_UNRESOLVED_ENTRIES,
  type MentionableRoomMember,
  mergeUniqueRequirementList,
  parseRequirementCardExtractionResponse,
  renderRequirementCardMarkdown,
  type RequirementCardExtractionResult,
} from './requirement-card-extraction.js';
import { extractDeterministicStructuredFields } from './requirement-card-structured-fallback.js';
import { DaemonServiceError, isSqliteForeignKeyError } from '../../ports/service-errors.js';
import type { GroupService } from './group-service.js';

const WAIT_TIMEOUT_BUFFER_MS = 2_000;
export const DEFAULT_REQUIREMENT_CARD_EXTRACTION_TIMEOUT_MS = 25_000;

export interface RequirementCardRawExtractionOutput {
  readonly status: string;
  readonly text: string;
}

export interface RequirementCardRawExtractorInput {
  readonly channel: Channel;
  readonly prompt: string;
  readonly timeoutMs: number;
}

export type RequirementCardRawExtractor = (
  input: RequirementCardRawExtractorInput,
) => Promise<RequirementCardRawExtractionOutput | null>;

export interface RequirementCardServiceOptions {
  readonly requirementCardsRepo: RequirementCardsRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly groups: Pick<GroupService, 'createChannel' | 'postMessage' | 'deleteChannel'>;
  readonly driverRunService?: Pick<
    DriverRunService,
    'create' | 'waitForRun' | 'abort' | 'disposeSession'
  >;
  readonly doctorService?: Pick<DoctorService, 'getCachedReport'>;
  readonly extractor?: RequirementCardRawExtractor;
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

interface DeterministicBaseline {
  readonly channel: Channel;
  readonly messages: readonly Message[];
  readonly members: readonly MentionableRoomMember[];
  readonly firstUserMessage: Message;
  readonly sourceMessageIds: readonly number[];
  readonly backgroundGoal: string;
  readonly unresolved: readonly string[];
  readonly relatedCodePaths: readonly string[];
}

export class RequirementCardService {
  private readonly idGenerator: () => string;
  private readonly now: () => string;
  private readonly extractionTimeoutMs: number;
  private readonly activeExtractionRunIds = new Set<string>();

  constructor(private readonly options: RequirementCardServiceOptions) {
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.extractionTimeoutMs =
      options.extractionTimeoutMs ?? DEFAULT_REQUIREMENT_CARD_EXTRACTION_TIMEOUT_MS;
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

  private enabledMembers(channelId: string): MentionableRoomMember[] {
    const members = this.options.channelMembersRepo.listByChannel(channelId);
    const out: MentionableRoomMember[] = [];
    for (const member of members) {
      const agent: RosterAgent | null = this.options.rosterAgentsRepo.findById(
        member.rosterAgentId,
      );
      if (agent === null) {
        continue;
      }
      out.push({
        rosterAgentId: agent.id,
        displayName: agent.displayName,
        enabled: agent.enabled,
        adapterId: agent.adapterId,
      });
    }
    return out;
  }

  private deriveBaseline(channelId: string, rawInput: unknown): DeterministicBaseline {
    this.requireStoreOpen();
    const parsedBody = CreateRequirementCardRequestSchema.safeParse(rawInput ?? {});
    if (!parsedBody.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        'Invalid create requirement card request.',
        {
          details: parsedBody.error.issues,
        },
      );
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

    const members = this.enabledMembers(channel.id);
    const memberById = new Map(members.map((m) => [m.rosterAgentId, m]));
    const displayName = (agentId: string): string =>
      memberById.get(agentId)?.displayName ?? agentId;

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

      for (const filePath of message.metadata.inspectedFiles ?? []) {
        if (!relatedPathsSeen.has(filePath)) {
          relatedPathsSeen.add(filePath);
          relatedPaths.push(filePath);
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

    return {
      channel,
      messages,
      members,
      firstUserMessage,
      sourceMessageIds: [...sourceMessageIds].sort((a, b) => a - b),
      backgroundGoal: firstUserMessage.content,
      unresolved,
      relatedCodePaths: relatedPaths,
    };
  }

  private selectExtractionAdapter(members: readonly MentionableRoomMember[]): AdapterId | null {
    const report = this.options.doctorService?.getCachedReport() ?? null;
    if (report === null) {
      return null;
    }
    const authenticated = new Set(
      report.adapters
        .filter((entry) => entry.installed && entry.authStatus === 'authenticated')
        .map((entry) => entry.adapterId),
    );
    const preference: AdapterId[] = [];
    const seen = new Set<AdapterId>();
    for (const member of members) {
      if (member.enabled && !seen.has(member.adapterId)) {
        seen.add(member.adapterId);
        preference.push(member.adapterId);
      }
    }
    for (const adapterId of this.options.extractionAdapterPreference ??
      DEFAULT_L1_ADAPTER_PREFERENCE) {
      if (!seen.has(adapterId)) {
        seen.add(adapterId);
        preference.push(adapterId);
      }
    }
    for (const adapterId of preference) {
      if (authenticated.has(adapterId)) {
        return adapterId;
      }
    }
    return null;
  }

  private async runStructuredExtraction(
    baseline: DeterministicBaseline,
  ): Promise<RequirementCardExtractionResult | null> {
    if (this.options.extractor === undefined && this.options.driverRunService === undefined) {
      return null;
    }
    const prompt = buildRequirementCardExtractionPrompt({
      channel: baseline.channel,
      messages: baseline.messages,
      firstUserMessage: baseline.firstUserMessage,
      members: baseline.members,
    });
    const timeoutMs = this.extractionTimeoutMs;

    if (this.options.extractor !== undefined) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutSentinel = Symbol('extractor_timeout');
      try {
        const result = await Promise.race([
          this.options.extractor({ channel: baseline.channel, prompt, timeoutMs }),
          new Promise<typeof timeoutSentinel>((resolve) => {
            timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
          }),
        ]);
        if (result === timeoutSentinel || result === null || result.status !== 'completed') {
          return null;
        }
        return parseRequirementCardExtractionResponse(result.text);
      } catch {
        return null;
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    }

    const driverRunService = this.options.driverRunService!;
    const adapterId = this.selectExtractionAdapter(baseline.members);
    if (adapterId === null) {
      return null;
    }
    const model = resolveL1RouterModel({
      adapterId,
      doctorReport: this.options.doctorService?.getCachedReport() ?? null,
      ...(this.options.extractionModel !== undefined
        ? { explicitL1Model: this.options.extractionModel }
        : {}),
    });

    const sessionId = `req_card_extract_${this.idGenerator()}`;
    let runId: string;
    try {
      const created = await driverRunService.create(
        {
          adapterId,
          sessionId,
          prompt,
          ...(model !== undefined && model.trim().length > 0 ? { model: model.trim() } : {}),
          disableAllTools: true,
          workspaceBound: false,
          readOnly: true,
          timeoutMs,
        },
        {
          suppressBusEvents: true,
          mcpSessionRole: 'group_member',
        },
      );
      runId = created.runId;
    } catch {
      await driverRunService.disposeSession(sessionId).catch(() => {});
      return null;
    }

    this.activeExtractionRunIds.add(runId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutSentinel = Symbol('run_timeout');
    try {
      const completion = await Promise.race([
        driverRunService.waitForRun(runId),
        new Promise<typeof timeoutSentinel>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs + WAIT_TIMEOUT_BUFFER_MS);
        }),
      ]);
      if (completion === timeoutSentinel) {
        await driverRunService.abort(runId).catch(() => {});
        return null;
      }
      if (completion.status !== 'completed') {
        return null;
      }
      return parseRequirementCardExtractionResponse(completion.text);
    } catch {
      await driverRunService.disposeSession(sessionId).catch(() => {});
      return null;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      this.activeExtractionRunIds.delete(runId);
      try {
        await driverRunService.disposeSession(sessionId);
      } catch {
        // Best-effort cleanup; extraction result is already decided.
      }
    }
  }

  abortAll(): void {
    const runIds = [...this.activeExtractionRunIds];
    for (const runId of runIds) {
      void this.options.driverRunService?.abort(runId).catch(() => {});
    }
  }

  createFromRoom(channelId: string, rawInput: unknown): RequirementCard {
    const baseline = this.deriveBaseline(channelId, rawInput);
    const cappedUnresolved = capRequirementCardList(
      baseline.unresolved,
      MAX_UNRESOLVED_ENTRIES,
      (extra) => `（另有 ${extra} 条未回应的点名未列出）`,
    );
    const cappedPaths = capRequirementCardList(
      baseline.relatedCodePaths,
      MAX_RELATED_PATHS,
      (extra) => `（另有 ${extra} 个相关路径未列出）`,
    );

    return this.options.requirementCardsRepo.create({
      id: `card_${this.idGenerator()}`,
      workspaceId: baseline.channel.workspaceId,
      sourceGroupRoomId: baseline.channel.id,
      sourceMessageIds: [...baseline.sourceMessageIds],
      title: baseline.channel.title,
      backgroundGoal: baseline.backgroundGoal,
      agreedDecisions: [],
      acceptanceCriteria: [],
      excludedScope: [],
      unresolved: cappedUnresolved,
      relatedCodePaths: cappedPaths,
      clauses: [],
      createdAt: this.now(),
    });
  }

  async extractFromRoom(channelId: string, rawInput: unknown): Promise<RequirementCard> {
    const baseline = this.deriveBaseline(channelId, rawInput);
    const extracted = await this.runStructuredExtraction(baseline);
    this.requireStoreOpen();
    if (this.options.channelsRepo.findById(baseline.channel.id) === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${baseline.channel.id}" not found.`,
      );
    }

    const deterministic = extractDeterministicStructuredFields(baseline.messages);
    const mergedSourceMessageIds = [
      ...new Set([...baseline.sourceMessageIds, ...deterministic.sourceMessageIds]),
    ].sort((a, b) => a - b);

    const mergedUnresolved =
      extracted !== null
        ? mergeUniqueRequirementList(baseline.unresolved, extracted.unresolved)
        : baseline.unresolved;
    const mergedPaths = mergeUniqueRequirementList(
      mergeUniqueRequirementList(baseline.relatedCodePaths, deterministic.relatedCodePaths),
      extracted?.relatedCodePaths ?? [],
    );

    const cappedUnresolved = capRequirementCardList(
      mergedUnresolved,
      MAX_UNRESOLVED_ENTRIES,
      (extra) => `（另有 ${extra} 条未回应的点名未列出）`,
    );
    const cappedPaths = capRequirementCardList(
      mergedPaths,
      MAX_RELATED_PATHS,
      (extra) => `（另有 ${extra} 个相关路径未列出）`,
    );

    const agreedDecisions = mergeUniqueRequirementList(
      extracted?.agreedDecisions ?? [],
      deterministic.agreedDecisions,
    );
    const acceptanceCriteria = mergeUniqueRequirementList(
      extracted?.acceptanceCriteria ?? [],
      deterministic.acceptanceCriteria,
    );
    const excludedScope = mergeUniqueRequirementList(
      extracted?.excludedScope ?? [],
      deterministic.excludedScope,
    );
    const clauses = buildRequirementClauses({
      agreedDecisions,
      acceptanceCriteria,
      excludedScope,
      ...(extracted?.clauses !== undefined && extracted.clauses.length > 0
        ? { clauses: extracted.clauses }
        : {}),
      defaultMessageIds: mergedSourceMessageIds,
    });

    try {
      return this.options.requirementCardsRepo.create({
        id: `card_${this.idGenerator()}`,
        workspaceId: baseline.channel.workspaceId,
        sourceGroupRoomId: baseline.channel.id,
        sourceMessageIds: mergedSourceMessageIds,
        title: baseline.channel.title,
        backgroundGoal:
          extracted?.backgroundGoal ?? deterministic.backgroundGoal ?? baseline.backgroundGoal,
        agreedDecisions,
        acceptanceCriteria,
        excludedScope,
        unresolved: cappedUnresolved,
        relatedCodePaths: cappedPaths,
        clauses,
        createdAt: this.now(),
      });
    } catch (err) {
      if (isSqliteForeignKeyError(err)) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${baseline.channel.id}" not found.`,
          { cause: err },
        );
      }
      throw err;
    }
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

    const members = this.enabledMembers(card.sourceGroupRoomId);
    const leadId = members.find((m) => m.enabled)?.rosterAgentId ?? null;

    const handoffTitle = card.title.startsWith('规划 · ') ? card.title : `规划 · ${card.title}`;
    const channel = this.options.groups.createChannel(card.workspaceId, {
      type: 'planner',
      title: handoffTitle,
      plannerAgentId: leadId,
    });

    let message: Message;
    try {
      const posted = await this.options.groups.postMessage(
        channel.id,
        { content: renderRequirementCardMarkdown(card), triggerTurnLoop: false },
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
