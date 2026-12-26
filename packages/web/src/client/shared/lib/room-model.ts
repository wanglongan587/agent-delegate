// M3 圆桌纯推导（07 §4 S5；M3-WORKNOTES §4 C1-A / C3-A）。
//
// 诚实边界：
// - 「未回应」只来自**真实点名信号**：用户消息的 `metadata.mentionedAgentIds`（daemon 落库）
//   与 agent 发言正文里的 @mention（与 daemon 路由同一套 `parseAgentMentions`）。
// - 生产 transcript 里没有「反驳」概念，因此不引入「被反驳」语义，也不上屏立场标签。
// - 「下一位」是**预测**（下一次有人发言时由真实路由决定）；理由只复述派生到的事实。
import {
  type ChannelMember,
  type DriversModelsResponse,
  type GroupRoutingReasonCode,
  type Message,
  parseAgentMentions,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { getAgentAvailability } from './engine-availability.js';

export interface RoomMemberLike {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
  /** 可选引擎可用性标记；未提供时（例如旧单测）按可用处理。 */
  readonly available?: boolean;
  /** `available === false` 时的简短不可用原因（例如「未登录」「额度耗尽」）。 */
  readonly unavailableLabel?: string;
}

export interface UnansweredMention {
  readonly targetAgentId: string;
  readonly targetName: string;
  /** 「你」或点名者的显示名。 */
  readonly byLabel: string;
  readonly byAgentId: string | null;
  readonly messageId: number;
}

export type NextSpeakerReasonCode = 'picked' | 'opening' | 'unanswered_mention' | 'rotation';

export interface NextSpeaker {
  readonly agentId: string;
  readonly agentName: string;
  readonly reasonCode: NextSpeakerReasonCode;
  readonly reasonText: string;
}

export interface DeriveNextSpeakerInput {
  readonly members: readonly RoomMemberLike[];
  readonly messages: readonly Message[];
  /** C3-A：点名 = 预填 @成员；发出消息前只是「待生效」的意图。 */
  readonly pickedAgentId?: string | null;
}

export interface DefaultRoomMembersSelection {
  readonly members: readonly RosterAgent[];
  readonly unavailableEnabled: readonly RosterAgent[];
}

export function isSpeakableMember(member: RoomMemberLike): boolean {
  return member.enabled && member.available !== false;
}

function speakableMembers(members: readonly RoomMemberLike[]): readonly RoomMemberLike[] {
  return members.filter(isSpeakableMember);
}

/** 中英文混排边界自动补空格，避免出现「轮到Main Planner补充」。 */
function joinSpaced(left: string, right: string): string {
  if (left.length === 0) {
    return right;
  }
  if (right.length === 0) {
    return left;
  }
  const leftTail = left[left.length - 1]!;
  const rightHead = right[0]!;
  const needsSpace =
    (/[A-Za-z0-9_)"']/.test(leftTail) && /[\u4e00-\u9fff]/.test(rightHead)) ||
    (/[\u4e00-\u9fff]/.test(leftTail) && /[A-Za-z0-9_("']/.test(rightHead)) ||
    (/[A-Za-z0-9]/.test(leftTail) && /[A-Za-z0-9]/.test(rightHead));
  return needsSpace ? `${left} ${right}` : `${left}${right}`;
}

function formatMentionSentence(byLabel: string, targetName: string): string {
  const actorVerb = byLabel === '你' ? '你点名了' : joinSpaced(byLabel, '点名了');
  const head = joinSpaced(actorVerb, targetName);
  const tail = joinSpaced(targetName, '此后还没有发言');
  return `${head}，${tail}`;
}

/** 被点名、且此后没有发过言的可用成员（按时间顺序）。 */
export function deriveUnansweredMentions(
  members: readonly RoomMemberLike[],
  messages: readonly Message[],
): UnansweredMention[] {
  const speakable = speakableMembers(members);
  const byId = new Map(speakable.map((m) => [m.id, m]));
  const allById = new Map(members.map((m) => [m.id, m]));
  const nameOf = (agentId: string): string =>
    byId.get(agentId)?.displayName ?? allById.get(agentId)?.displayName ?? agentId;
  const mentionables = speakable.map((m) => ({
    rosterAgentId: m.id,
    displayName: m.displayName,
    enabled: true,
  }));

  const out: UnansweredMention[] = [];
  const seen = new Set<string>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const laterSpeakerIds = new Set<string>();
    for (let later = index + 1; later < messages.length; later += 1) {
      const sender = messages[later]!.senderAgentId;
      if (sender !== null) {
        laterSpeakerIds.add(sender);
      }
    }

    const mentions: Array<{ readonly targetId: string; readonly byLabel: string; readonly byAgentId: string | null }> = [];
    if (message.senderType === 'user') {
      for (const targetId of message.metadata.mentionedAgentIds ?? []) {
        mentions.push({ targetId, byLabel: '你', byAgentId: null });
      }
    } else if (message.senderType === 'agent' && message.senderAgentId !== null) {
      for (const targetId of parseAgentMentions(message.content, mentionables)) {
        if (targetId === message.senderAgentId) {
          continue;
        }
        mentions.push({
          targetId,
          byLabel: nameOf(message.senderAgentId),
          byAgentId: message.senderAgentId,
        });
      }
    }

    for (const mention of mentions) {
      const target = byId.get(mention.targetId);
      if (target === undefined) {
        continue;
      }
      if (laterSpeakerIds.has(mention.targetId)) {
        continue;
      }
      const dedupeKey = `${mention.targetId}:${message.id}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      out.push({
        targetAgentId: target.id,
        targetName: target.displayName,
        byLabel: mention.byLabel,
        byAgentId: mention.byAgentId,
        messageId: message.id,
      });
    }
  }

  return out;
}

/** 未决区块文案：同一目标只列一次（区块是摘要，逐条明细在需求卡里）。 */
export function deriveUnresolvedLines(unanswered: readonly UnansweredMention[]): string[] {
  const lines: string[] = [];
  const seenTargets = new Set<string>();
  for (const item of unanswered) {
    if (seenTargets.has(item.targetAgentId)) {
      continue;
    }
    seenTargets.add(item.targetAgentId);
    lines.push(formatMentionSentence(item.byLabel, item.targetName));
  }
  return lines;
}

export function deriveNextSpeaker(input: DeriveNextSpeakerInput): NextSpeaker | null {
  const speakable = speakableMembers(input.members);
  if (speakable.length === 0) {
    return null;
  }

  if (input.pickedAgentId !== undefined && input.pickedAgentId !== null) {
    const picked = speakable.find((m) => m.id === input.pickedAgentId);
    if (picked !== undefined) {
      return {
        agentId: picked.id,
        agentName: picked.displayName,
        reasonCode: 'picked',
        reasonText: `你点名了 ${picked.displayName}，发出这条消息后由 ${picked.displayName} 先说`,
      };
    }
  }

  if (input.messages.length === 0) {
    const opener = speakable[0]!;
    return {
      agentId: opener.id,
      agentName: opener.displayName,
      reasonCode: 'opening',
      reasonText: '房间还没有发言，由房间里的第一位成员开场',
    };
  }

  let lastSpeakerId: string | null = null;
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const sender = input.messages[index]!.senderAgentId;
    if (sender !== null) {
      lastSpeakerId = sender;
      break;
    }
  }

  const candidates = speakable.filter((m) => m.id !== lastSpeakerId);
  if (candidates.length === 0) {
    return null;
  }

  const candidateIds = new Set(candidates.map((m) => m.id));
  const unanswered = deriveUnansweredMentions(input.members, input.messages).find((u) =>
    candidateIds.has(u.targetAgentId),
  );
  if (unanswered !== undefined) {
    return {
      agentId: unanswered.targetAgentId,
      agentName: unanswered.targetName,
      reasonCode: 'unanswered_mention',
      reasonText: formatMentionSentence(unanswered.byLabel, unanswered.targetName),
    };
  }

  const next = candidates[0]!;
  return {
    agentId: next.id,
    agentName: next.displayName,
    reasonCode: 'rotation',
    reasonText: `房间里没有未回应的点名，${joinSpaced(joinSpaced('轮到', next.displayName), '补充')}`,
  };
}

/** 统一格式化群聊点名 token（含空格时使用引号，避免截断或歧义）。 */
export function formatRoomMentionToken(displayName: string): string {
  const trimmed = displayName.trim();
  return /\s/.test(trimmed) ? `@"${trimmed}"` : `@${trimmed}`;
}

/** 从草稿文本中派生当前被点名的首位可用成员 ID（与 daemon 同算法，支持带/不带引号）。 */
export function derivePickedAgentFromDraft(
  draft: string,
  members: readonly RoomMemberLike[],
): string | null {
  if (draft.trim().length === 0) {
    return null;
  }
  const speakable = speakableMembers(members);
  if (speakable.length === 0) {
    return null;
  }
  const mentionables = speakable.map((m) => ({
    rosterAgentId: m.id,
    displayName: m.displayName,
    enabled: true,
  }));
  const matched = parseAgentMentions(draft, mentionables);
  return matched[0] ?? null;
}

/**
 * 仅替换或移除点名栏自动插入的 token，保留用户已输入的前后草稿内容。
 * - `nextToken === null`：取消点名时仅移除先前自动插入的 token（及紧邻的多余空白）。
 * - `nextToken !== null`：切换点名成员时仅将先前自动插入的 token 替换为新 token。
 * - 若用户已手动删改 `prevToken`，不误删用户输入。
 */
export function replaceOrRemoveAutoMentionToken(
  draft: string,
  prevToken: string | null,
  nextToken: string | null,
): { readonly nextDraft: string; readonly replaced: boolean } {
  const prevTrimmed = prevToken?.trim() ?? '';
  const nextTrimmed = nextToken?.trim() ?? '';
  if (prevTrimmed.length === 0) {
    return { nextDraft: draft, replaced: false };
  }
  const idx = draft.indexOf(prevTrimmed);
  if (idx === -1) {
    return { nextDraft: draft, replaced: false };
  }
  const before = draft.slice(0, idx);
  const after = draft.slice(idx + prevTrimmed.length);

  if (nextTrimmed.length > 0) {
    const needTrailSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
    const needLeadSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    return {
      nextDraft: `${before}${needLeadSpace}${nextTrimmed}${needTrailSpace}${after}`,
      replaced: true,
    };
  }

  let cleanBefore = before;
  let cleanAfter = after;
  if (cleanAfter.startsWith(' ')) {
    cleanAfter = cleanAfter.slice(1);
  } else if (cleanBefore.endsWith(' ')) {
    cleanBefore = cleanBefore.slice(0, -1);
  }
  if (cleanBefore.length > 0 && cleanAfter.length > 0 && !/\s$/.test(cleanBefore) && !/^\s/.test(cleanAfter)) {
    cleanBefore = `${cleanBefore} `;
  }
  return {
    nextDraft: `${cleanBefore}${cleanAfter}`,
    replaced: true,
  };
}

/** 将频道成员 + 花名册 + 引擎探测结果映射为带可用性状态的 RoomMemberLike 列表。 */
export function toRoomMembers(
  members: readonly ChannelMember[],
  rosterAgents: readonly RosterAgent[],
  driversModels: DriversModelsResponse | null,
): RoomMemberLike[] {
  const rosterMap = new Map(rosterAgents.map((a) => [a.id, a]));
  return members.map((member) => {
    const agent = rosterMap.get(member.rosterAgentId);
    if (agent === undefined) {
      return {
        id: member.rosterAgentId,
        displayName: member.rosterAgentId,
        enabled: false,
        available: false,
        unavailableLabel: '角色已移除',
      };
    }
    const availability = getAgentAvailability(agent, driversModels);
    return {
      id: member.rosterAgentId,
      displayName: agent.displayName,
      enabled: agent.enabled,
      available: availability.available,
      ...(!availability.available ? { unavailableLabel: availability.label } : {}),
    };
  });
}

function isPreferredRoomLead(agent: RosterAgent): number {
  if (!agent.canDelegate) {
    return 0;
  }
  if (agent.isBuiltinPreset || /main\s*planner|主规划/i.test(agent.displayName)) {
    return 2;
  }
  return 1;
}

/**
 * 统一挑选新建圆桌的默认成员：
 * 1) 过滤掉停用或当前引擎不可用的角色；
 * 2) 稳定地将 Main Planner / `canDelegate` 角色置为首位开场成员（Lead）；
 * 3) 同时返回因引擎不可用被过滤的已启用角色，便于诚实提示。
 */
export function pickDefaultRoomMembers(
  rosterAgents: readonly RosterAgent[],
  driversModels: DriversModelsResponse | null,
  limit = 3,
): DefaultRoomMembersSelection {
  const enabled = rosterAgents.filter((a) => a.enabled);
  const available: RosterAgent[] = [];
  const unavailableEnabled: RosterAgent[] = [];
  for (const agent of enabled) {
    if (getAgentAvailability(agent, driversModels).available) {
      available.push(agent);
    } else {
      unavailableEnabled.push(agent);
    }
  }
  const ordered = [...available].sort((a, b) => isPreferredRoomLead(b) - isPreferredRoomLead(a));
  return {
    members: ordered.slice(0, Math.max(0, limit)),
    unavailableEnabled,
  };
}

/** 路由理由中文词典（07 P5：裸枚举与英文理由不上屏；原话在「路由器原话」里单独展示）。 */
export const ROUTING_REASON_WORDS: Readonly<Record<GroupRoutingReasonCode, string>> = {
  everyone_mention: '你 @ 了所有人',
  agent_mention: '你点名了这位成员',
  relay_mention: '被上一位的发言点名接力',
  default_responder: '房间的默认回复策略指定了这位成员',
  default_responder_unavailable: '指定的默认回复者不可用，回退给房间第一位成员',
  member_unavailable_skipped: '该成员当前暂不可发言，已自动跳过或改由其他可用成员发言',
  lead_unavailable: '房间 Lead 不可用，已由首位可用成员接替',
  router_model: '路由模型选中了这位成员',
  lead_fallback: '路由器不可用或不确定，回退给房间第一位成员',
  single_member: '房间里只有一位成员',
  no_members: '房间里没有可用成员',
  router_disposed: '路由器已停止',
};

export function routingReasonWord(code: GroupRoutingReasonCode | null | undefined): string {
  if (code === null || code === undefined) {
    return '路由理由未记录';
  }
  return ROUTING_REASON_WORDS[code] ?? '路由理由未记录';
}

/** 成员显示名（未知名回退到 id，绝不空字符串）。 */
export function memberDisplayName(
  members: readonly RoomMemberLike[],
  agentId: string | null | undefined,
): string {
  if (agentId === null || agentId === undefined) {
    return '未知成员';
  }
  return members.find((m) => m.id === agentId)?.displayName ?? agentId;
}

export type { RosterAgent };
