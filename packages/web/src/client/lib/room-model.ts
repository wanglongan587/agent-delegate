// M3 圆桌纯推导（07 §4 S5；M3-WORKNOTES §4 C1-A / C3-A）。
//
// 诚实边界：
// - 「未回应」只来自**真实点名信号**：用户消息的 `metadata.mentionedAgentIds`（daemon 落库）
//   与 agent 发言正文里的 @mention（与 daemon 路由同一套 `parseAgentMentions`）。
// - 生产 transcript 里没有「反驳」概念，因此不引入「被反驳」语义，也不上屏立场标签。
// - 「下一位」是**预测**（下一次有人发言时由真实路由决定）；理由只复述派生到的事实。
import {
  type GroupRoutingReasonCode,
  type Message,
  parseAgentMentions,
  type RosterAgent,
} from '@agent-delegate/shared';

export interface RoomMemberLike {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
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

function enabledMembers(members: readonly RoomMemberLike[]): readonly RoomMemberLike[] {
  return members.filter((m) => m.enabled);
}

/** 被点名、且此后没有发过言的成员（按时间顺序）。 */
export function deriveUnansweredMentions(
  members: readonly RoomMemberLike[],
  messages: readonly Message[],
): UnansweredMention[] {
  const enabled = enabledMembers(members);
  const byId = new Map(enabled.map((m) => [m.id, m]));
  const nameOf = (agentId: string): string => byId.get(agentId)?.displayName ?? agentId;
  const mentionables = enabled.map((m) => ({
    rosterAgentId: m.id,
    displayName: m.displayName,
    enabled: m.enabled,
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
    lines.push(`${item.byLabel}点名了${item.targetName}，${item.targetName}此后还没有发言`);
  }
  return lines;
}

export function deriveNextSpeaker(input: DeriveNextSpeakerInput): NextSpeaker | null {
  const enabled = enabledMembers(input.members);
  if (enabled.length === 0) {
    return null;
  }

  if (input.pickedAgentId !== undefined && input.pickedAgentId !== null) {
    const picked = enabled.find((m) => m.id === input.pickedAgentId);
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
    const opener = enabled[0]!;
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

  const candidates = enabled.filter((m) => m.id !== lastSpeakerId);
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
      reasonText: `${unanswered.byLabel}点名了${unanswered.targetName}，${unanswered.targetName}此后还没有发言`,
    };
  }

  const next = candidates[0]!;
  return {
    agentId: next.id,
    agentName: next.displayName,
    reasonCode: 'rotation',
    reasonText: `房间里没有未回应的点名，轮到${next.displayName}补充`,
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
