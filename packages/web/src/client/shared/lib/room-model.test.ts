// M3 圆桌与资产 · 纯推导断言（07 §4 S5 / S6 / S7；M3-WORKNOTES §4 C1/C3/C6）。
// 只测「真实状态 → 用户看到的字」这条推导链；断言查推导结果，不查数据源形状。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DriversModelsResponse, Message, RosterAgent } from '@agent-delegate/contracts';
import {
  deriveNextSpeaker,
  derivePickedAgentFromDraft,
  deriveUnansweredMentions,
  deriveUnresolvedLines,
  formatRoomMentionToken,
  pickDefaultRoomMembers,
  replaceOrRemoveAutoMentionToken,
  ROUTING_REASON_WORDS,
  routingReasonWord,
  toRoomMembers,
} from './room-model.js';
import { engineConsequenceChips, engineConsequenceDetailLines } from './engine-consequences.js';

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

const MEMBERS = [
  makeMember('ag_mp', 'Main Planner'),
  makeMember('ag_ar', 'Architect'),
  makeMember('ag_sr', 'Security Reviewer'),
];

describe('M3 C1-A · 未回应推导（真实点名信号）', () => {
  it('用户点名且此后未发言 → 未回应；已发言 → 不算', () => {
    const messages = [
      makeMessage(1, {
        senderType: 'user',
        content: '@Architect 你怎么看',
        mentionedAgentIds: ['ag_ar'],
      }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我先说' }),
      makeMessage(3, {
        senderType: 'user',
        content: '@Security Reviewer 呢',
        mentionedAgentIds: ['ag_sr'],
      }),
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
      makeMessage(1, {
        senderType: 'user',
        content: '@Architect 你怎么看',
        mentionedAgentIds: ['ag_ar'],
      }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_ar', content: '我回应了' }),
    ];
    assert.deepEqual(deriveUnansweredMentions(MEMBERS, messages), []);
  });

  it('agent 发言里点名（与 daemon 同算法）也能推导，且不把自己的点名算进去', () => {
    const messages = [
      makeMessage(1, {
        senderType: 'agent',
        senderAgentId: 'ag_sr',
        content: '@Architect 这条你接',
      }),
      makeMessage(2, {
        senderType: 'agent',
        senderAgentId: 'ag_mp',
        content: '@Main Planner 我自己',
      }),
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
      makeMessage(1, {
        senderType: 'user',
        content: '@Architect 你怎么看',
        mentionedAgentIds: ['ag_ar'],
      }),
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
      makeMessage(1, {
        senderType: 'user',
        content: '@Security Reviewer 你怎么看',
        mentionedAgentIds: ['ag_sr'],
      }),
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
      makeMessage(1, {
        senderType: 'user',
        content: '@Main Planner 你怎么看',
        mentionedAgentIds: ['ag_mp'],
      }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我说完了' }),
      makeMessage(3, {
        senderType: 'user',
        content: '@Main Planner 再说一句',
        mentionedAgentIds: ['ag_mp'],
      }),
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
      messages: [
        makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_mp', content: '只有我' }),
      ],
    });
    assert.equal(solo, null);
  });

  it('点名（C3-A）= 选人 + 诚实理由，且只在发出消息后才生效', () => {
    const next = deriveNextSpeaker({
      members: MEMBERS,
      messages: [
        makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_mp', content: '我说完了' }),
      ],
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
    assert.equal(
      routingReasonWord('default_responder_unavailable'),
      '指定的默认回复者不可用，回退给房间第一位成员',
    );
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

describe('Wave B6 · 圆桌可用性过滤、混排空格、草稿点名同步与默认成员排序', () => {
  it('M14-017: 引擎不可用的成员（available=false）不进入 deriveNextSpeaker 与未回应候选', () => {
    const members = [
      {
        id: 'ag_mp',
        displayName: 'Main Planner',
        enabled: true,
        available: false,
        unavailableLabel: '额度耗尽',
      },
      { id: 'ag_ar', displayName: 'Architect', enabled: true, available: true },
      { id: 'ag_sr', displayName: 'Security Reviewer', enabled: true, available: true },
    ];
    const messages = [
      makeMessage(1, {
        senderType: 'user',
        content: '@Main Planner 先看下',
        mentionedAgentIds: ['ag_mp'],
      }),
      makeMessage(2, { senderType: 'agent', senderAgentId: 'ag_ar', content: '我先补充' }),
    ];
    assert.deepEqual(deriveUnansweredMentions(members, messages), []);
    const next = deriveNextSpeaker({ members, messages, pickedAgentId: 'ag_mp' });
    assert.ok(next !== null);
    assert.equal(next!.agentId, 'ag_sr');
    assert.equal(next!.reasonCode, 'rotation');
  });

  it('M14-039: 中英文混排文案补齐空格（如「轮到 Main Planner 补充」）', () => {
    const next = deriveNextSpeaker({
      members: MEMBERS,
      messages: [
        makeMessage(1, { senderType: 'agent', senderAgentId: 'ag_ar', content: '我先说' }),
      ],
    });
    assert.ok(next !== null);
    assert.equal(next!.agentName, 'Main Planner');
    assert.equal(next!.reasonText, '房间里没有未回应的点名，轮到 Main Planner 补充');

    const lines = deriveUnresolvedLines(
      deriveUnansweredMentions(MEMBERS, [
        makeMessage(1, {
          senderType: 'agent',
          senderAgentId: 'ag_sr',
          content: '@Architect 怎么看',
        }),
      ]),
    );
    assert.equal(lines[0], 'Security Reviewer 点名了 Architect，Architect 此后还没有发言');
  });

  it('M14-009 / M14-010 / M14-031: 草稿点名与带空格名字双向同步，且仅替换/移除自动插入的 token', () => {
    assert.equal(formatRoomMentionToken('Main Planner'), '@"Main Planner"');
    assert.equal(formatRoomMentionToken('Architect'), '@Architect');

    const members = MEMBERS.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      enabled: m.enabled,
    }));
    assert.equal(derivePickedAgentFromDraft('@"Main Planner" 看下接口', members), 'ag_mp');
    assert.equal(derivePickedAgentFromDraft('@Main Planner 看下接口', members), 'ag_mp');
    assert.equal(derivePickedAgentFromDraft('普通提问', members), null);

    const switched = replaceOrRemoveAutoMentionToken(
      '前面背景 @"Main Planner" 后面补充',
      '@"Main Planner"',
      '@Architect',
    );
    assert.equal(switched.replaced, true);
    assert.equal(switched.nextDraft, '前面背景 @Architect 后面补充');

    const cancelled = replaceOrRemoveAutoMentionToken(
      '前面背景 @Architect 后面补充',
      '@Architect',
      null,
    );
    assert.equal(cancelled.replaced, true);
    assert.equal(cancelled.nextDraft, '前面背景 后面补充');

    const userEdited = replaceOrRemoveAutoMentionToken('用户已手动改写的句子', '@Architect', null);
    assert.equal(userEdited.replaced, false);
    assert.equal(userEdited.nextDraft, '用户已手动改写的句子');
  });

  it('M14-014: pickDefaultRoomMembers 过滤不可用引擎并稳定将 Main Planner / canDelegate 置顶', () => {
    const drivers: DriversModelsResponse = {
      probedAt: '2026-12-19T00:00:00.000Z',
      cached: true,
      engines: [
        {
          adapterId: 'codex',
          displayName: 'Codex',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/codex',
          version: '0.42.0',
          authStatus: 'authenticated',
          credentialSource: '~/.codex/auth.json',
          models: ['gpt-5.4'],
          defaultModel: 'gpt-5.4',
          modelVariants: {},
          supportedEfforts: ['medium'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-19T00:00:00.000Z',
          error: null,
        },
        {
          adapterId: 'claude-code',
          displayName: 'Claude Code',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'unauthenticated',
          credentialSource: null,
          models: ['sonnet'],
          defaultModel: 'sonnet',
          modelVariants: {},
          supportedEfforts: ['medium'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-19T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [],
    };
    const agents: RosterAgent[] = [
      { ...makeMember('ag_ar', 'Architect'), adapterId: 'codex', canDelegate: false },
      {
        ...makeMember('ag_unavail', 'Claude Reviewer'),
        adapterId: 'claude-code',
        canDelegate: false,
      },
      {
        ...makeMember('ag_mp', 'Main Planner'),
        adapterId: 'codex',
        canDelegate: true,
        isBuiltinPreset: true,
      },
      { ...makeMember('ag_qa', 'QA Specialist'), adapterId: 'codex', canDelegate: false },
    ];

    const picked = pickDefaultRoomMembers(agents, drivers, 3);
    assert.deepEqual(
      picked.members.map((a) => a.id),
      ['ag_mp', 'ag_ar', 'ag_qa'],
    );
    assert.deepEqual(
      picked.unavailableEnabled.map((a) => a.id),
      ['ag_unavail'],
    );

    const mapped = toRoomMembers(
      [
        {
          channelId: 'ch_1',
          rosterAgentId: 'ag_unavail',
          roleInRoom: null,
          addedAt: '2026-12-19T00:00:00.000Z',
        },
        {
          channelId: 'ch_1',
          rosterAgentId: 'ag_mp',
          roleInRoom: null,
          addedAt: '2026-12-19T00:00:00.000Z',
        },
      ],
      agents,
      drivers,
    );
    assert.equal(mapped[0]!.available, false);
    assert.equal(mapped[0]!.unavailableLabel, '未登录');
    assert.equal(mapped[1]!.available, true);
  });
});
