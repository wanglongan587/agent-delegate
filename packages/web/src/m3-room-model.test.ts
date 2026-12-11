// M3 圆桌与资产 · 纯推导断言（07 §4 S5 / S6 / S7；M3-WORKNOTES §4 C1/C3/C6）。
// 只测「真实状态 → 用户看到的字」这条推导链；断言查推导结果，不查数据源形状。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Message, RosterAgent } from '@agent-delegate/shared';
import {
  deriveNextSpeaker,
  deriveUnansweredMentions,
  deriveUnresolvedLines,
  ROUTING_REASON_WORDS,
  routingReasonWord,
} from './client/lib/room-model.js';
import {
  engineConsequenceChips,
  engineConsequenceDetailLines,
} from './client/lib/engine-consequences.js';

function makeMember(id: string, displayName: string, enabled = true): RosterAgent {
  return {
    id,
    displayName,
    avatar: null,
    monogram: null,
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '',
    adapterId: 'claude-code',
    model: null,
    reasoningEffort: null,
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: false,
    enabled,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeMessage(
  id: number,
  input: {
    readonly senderType: 'user' | 'agent' | 'system';
    readonly senderAgentId?: string | null;
    readonly content: string;
    readonly mentionedAgentIds?: readonly string[];
  },
): Message {
  return {
    id,
    channelId: 'ch_room',
    senderType: input.senderType,
    senderAgentId: input.senderAgentId ?? null,
    content: input.content,
    metadata: {
      ...(input.mentionedAgentIds !== undefined
        ? { mentionedAgentIds: [...input.mentionedAgentIds] }
        : {}),
    },
    createdAt: new Date(1_700_000_000_000 + id * 1000).toISOString(),
  };
}

const MEMBERS = [makeMember('ag_mp', 'Main Planner'), makeMember('ag_ar', 'Architect'), makeMember('ag_sr', 'Security Reviewer')];

describe('M3 C1-A · 未回应推导（真实点名信号）', () => {
  it('用户点名且此后未发言 → 未回应；已发言 → 不算', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '@Architect 你怎么看', mentionedAgentIds: ['ag_ar'] }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我先说' }),
      makeMessage(3, { senderType: 'user', content: '@Security Reviewer 呢', mentionedAgentIds: ['ag_sr'] }),
    ];
    const unanswered = deriveUnansweredMentions(MEMBERS, messages);
    assert.equal(unanswered.length, 2);
    assert.deepEqual(
      unanswered.map((u) => u.targetAgentId),
      ['ag_ar', 'ag_sr'],
    );
    assert.equal(unanswered[0]!.byLabel, '你');
    assert.equal(unanswered[0]!.messageId, 1);
  });

  it('被点名者此后发言 → 不再是未回应（真的推导，不是静态标记）', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '@Architect 你怎么看', mentionedAgentIds: ['ag_ar'] }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_ar', content: '我回应了' }),
    ];
    assert.deepEqual(deriveUnansweredMentions(MEMBERS, messages), []);
  });

  it('agent 发言里点名（与 daemon 同算法）也能推导，且不把自己的点名算进去', () => {
    const messages = [
      makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_sr', content: '@Architect 这条你接' }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '@Main Planner 我自己' }),
    ];
    const unanswered = deriveUnansweredMentions(MEMBERS, messages);
    assert.equal(unanswered.length, 1);
    assert.equal(unanswered[0]!.targetAgentId, 'ag_ar');
    assert.equal(unanswered[0]!.byLabel, 'Security Reviewer');
  });

  it('停用成员与未知 id 不参与推导', () => {
    const members = [makeMember('ag_mp', 'Main Planner'), makeMember('ag_off', 'Offline', false)];
    const messages = [
      makeMessage(1, {
        senderType: 'user',
        content: '@Offline @ghost',
        mentionedAgentIds: ['ag_off', 'ag_ghost'],
      }),
    ];
    assert.deepEqual(deriveUnansweredMentions(members, messages), []);
  });

  it('未决区块文案由未回应推导生成；没有未回应时不写未决', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '@Architect 你怎么看', mentionedAgentIds: ['ag_ar'] }),
    ];
    const lines = deriveUnresolvedLines(deriveUnansweredMentions(MEMBERS, messages));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /Architect/);
    assert.deepEqual(deriveUnresolvedLines([]), []);
  });
});

describe('M3 C1-A · 下一位 + 理由', () => {
  it('下一位 ≠ 最后发言者；优先未回应的人', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '@Security Reviewer 你怎么看', mentionedAgentIds: ['ag_sr'] }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我先说' }),
    ];
    const next = deriveNextSpeaker({ members: MEMBERS, messages });
    assert.ok(next !== null);
    assert.equal(next!.agentId, 'ag_sr');
    assert.notEqual(next!.agentId, 'ag_mp');
    assert.equal(next!.reasonCode, 'unanswered_mention');
    assert.match(next!.reasonText, /Security Reviewer/);
    assert.match(next!.reasonText, /还没有发言/);
  });

  it('刚说完的人即使被点名未回应也不会被选回自己（排除最后发言者）', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '@Main Planner 你怎么看', mentionedAgentIds: ['ag_mp'] }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我说完了' }),
      makeMessage(3, { senderType: 'user', content: '@Main Planner 再说一句', mentionedAgentIds: ['ag_mp'] }),
    ];
    const next = deriveNextSpeaker({ members: MEMBERS, messages });
    assert.ok(next !== null);
    assert.notEqual(next!.agentId, 'ag_mp');
  });

  it('没有未回应 → 轮转，理由如实写「没有未回应的点名」', () => {
    const messages = [
      makeMessage(1, { senderType: 'user', content: '开始' }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我说完了' }),
    ];
    const next = deriveNextSpeaker({ members: MEMBERS, messages });
    assert.ok(next !== null);
    assert.equal(next!.reasonCode, 'rotation');
    assert.match(next!.reasonText, /没有未回应的点名/);
    assert.notEqual(next!.agentId, 'ag_mp');
  });

  it('空房间 → 由第一位成员开场；只有一个成员且刚说完 → 没有下一位（不编造）', () => {
    const opening = deriveNextSpeaker({ members: MEMBERS, messages: [] });
    assert.ok(opening !== null);
    assert.equal(opening!.agentId, 'ag_mp');
    assert.equal(opening!.reasonCode, 'opening');

    const solo = deriveNextSpeaker({
      members: [makeMember('ag_mp', 'Main Planner')],
      messages: [makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_mp', content: '只有我' })],
    });
    assert.equal(solo, null);
  });

  it('点名（C3-A）= 选人 + 诚实理由，且只在发出消息后才生效', () => {
    const next = deriveNextSpeaker({
      members: MEMBERS,
      messages: [makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我说完了' })],
      pickedAgentId: 'ag_ar',
    });
    assert.ok(next !== null);
    assert.equal(next!.agentId, 'ag_ar');
    assert.equal(next!.reasonCode, 'picked');
    assert.match(next!.reasonText, /你点名了 Architect/);
    assert.match(next!.reasonText, /发出这条消息后/);
  });
});

describe('M3 C2-A · 路由理由中文词典', () => {
  it('每个 reasonCode 都有中文词，且不含裸枚举', () => {
    for (const [code, word] of Object.entries(ROUTING_REASON_WORDS)) {
      assert.ok(word.length > 0, code);
      assert.ok(!word.includes(code), `${code} 的中文词里出现了裸枚举`);
    }
    assert.equal(routingReasonWord('agent_mention'), '你点名了这位成员');
    assert.equal(routingReasonWord('relay_mention'), '被上一位的发言点名接力');
    assert.equal(routingReasonWord('default_responder_unavailable'), '指定的默认回复者不可用，回退给房间第一位成员');
    assert.equal(routingReasonWord(undefined), '路由理由未记录');
  });
});

describe('M3 C6-A · 引擎两条后果 chip（按事实）', () => {
  it('能挂起 / 不能挂起 由真实 capabilities 决定', () => {
    const suspendable = engineConsequenceChips({ interactiveApproval: true });
    assert.match(suspendable.canSuspend, /能挂起/);
    const pi = engineConsequenceChips({ interactiveApproval: false });
    assert.match(pi.canSuspend, /不能挂起/);
    assert.match(pi.canSuspend, /不会停下来问你/);
  });

  it('越界后果对所有引擎都写「不会在执行前被拦 + 回合结束后校验判失败」（不说假话）', () => {
    for (const interactiveApproval of [true, false]) {
      const chips = engineConsequenceChips({ interactiveApproval });
      assert.match(chips.onEscape, /不会在执行前被拦/);
      assert.match(chips.onEscape, /回合结束后校验/);
      assert.match(chips.onEscape, /判该子任务失败/);
      assert.match(chips.onEscape, /未合入/);
    }
    // 不能再出现设计原文里与事实不符的措辞
    const all = [
      engineConsequenceChips({ interactiveApproval: true }).onEscape,
      engineConsequenceChips({ interactiveApproval: false }).onEscape,
    ].join(' ');
    assert.ok(!all.includes('越界时停下来问你'), '设计原文措辞与事实不符，不得上屏');
  });

  it('不能挂起的引擎额外如实标注「没有执行前裁决」', () => {
    const pi = engineConsequenceChips({ interactiveApproval: false });
    assert.match(pi.onEscape, /没有执行前裁决/);
    const cc = engineConsequenceChips({ interactiveApproval: true });
    assert.ok(!cc.onEscape.includes('没有执行前裁决'));
  });

  it('详情行只说真实行为（含信任档矩阵），不写实现类文案', () => {
    const lines = engineConsequenceDetailLines({ interactiveApproval: true });
    assert.ok(lines.some((l) => l.includes('工作区之外')));
    const joined = lines.join(' ');
    assert.ok(!/tool_use|app-server|SSE/.test(joined));
  });
});
