import { randomUUID } from 'node:crypto';
import {
  type Channel,
  CreateRequirementCardRequestSchema,
  type Message,
  parseAgentMentions,
  type RequirementCard,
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
import { DaemonServiceError } from '../services/service-errors.js';
import type { GroupService } from './group-service.js';

/**
 * RequirementCardService — M3 C4-A（07 §4 S5「需求卡 + 转交」）。
 *
 * 诚实边界（每一条都必须能在 UI 上被验证）：
 * - 背景目标 = 房间标题 + **首条用户发言原文**（真实）。
 * - 未决 = **被点名且此后未发言**的推导（与前端 `room-model` 同算法：用户消息走
 *   `metadata.mentionedAgentIds`，agent 消息走共享 `parseAgentMentions`）。
 * - 相关路径 = 消息 `metadata.inspectedFiles` ∪ `metadata.changedFiles[].path`（真实）。
 * - **已敲定决策 / 排除范围 = 空**：transcript 里没有可靠的结构化来源，不编造。
 * - 转交 = 新建一条**只带这张卡**的干净规划频道；不自动触发规划者回合（不承诺做不到的事）。
 */

const MAX_UNRESOLVED_ENTRIES = 50;
const MAX_RELATED_PATHS = 100;

export interface RequirementCardServiceOptions {
  readonly requirementCardsRepo: RequirementCardsRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly groups: Pick<GroupService, 'createChannel' | 'postMessage' | 'deleteChannel'>;
  readonly isStoreOpen?: () => boolean;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export interface HandoffRequirementCardResult {
  readonly card: RequirementCard;
  readonly channel: Channel;
  readonly message: Message;
}

interface MentionableMember {
  readonly rosterAgentId: string;
  readonly displayName: string;
  readonly enabled: boolean;
}

export class RequirementCardService {
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(private readonly options: RequirementCardServiceOptions) {
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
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

  private enabledMembers(channelId: string): MentionableMember[] {
    const members = this.options.channelMembersRepo.listByChannel(channelId);
    const out: MentionableMember[] = [];
    for (const member of members) {
      const agent: RosterAgent | null = this.options.rosterAgentsRepo.findById(member.rosterAgentId);
      if (agent === null) {
        continue;
      }
      out.push({
        rosterAgentId: agent.id,
        displayName: agent.displayName,
        enabled: agent.enabled,
      });
    }
    return out;
  }

  /** Derives the card from the room transcript. Deterministic; no LLM, no client-supplied content. */
  createFromRoom(channelId: string, rawInput: unknown): RequirementCard {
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

    const members = this.enabledMembers(channel.id);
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
      for (const path of message.metadata.inspectedFiles ?? []) {
        if (!relatedPathsSeen.has(path)) {
          relatedPathsSeen.add(path);
          relatedPaths.push(path);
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

    return this.options.requirementCardsRepo.create({
      id: `card_${this.idGenerator()}`,
      workspaceId: channel.workspaceId,
      sourceGroupRoomId: channel.id,
      sourceMessageIds: [...sourceMessageIds].sort((a, b) => a - b),
      title: channel.title,
      backgroundGoal: firstUserMessage.content,
      // 无可靠结构化来源 → 如实为空（UI 显示「本轮未能从对话中确定」）。
      agreedDecisions: [],
      excludedScope: [],
      unresolved: cappedUnresolved,
      relatedCodePaths: cappedPaths,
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

    const members = this.enabledMembers(card.sourceGroupRoomId);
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
  return lines.join('\n');
}
