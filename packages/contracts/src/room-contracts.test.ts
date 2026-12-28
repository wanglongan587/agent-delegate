import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CreateRequirementCardRequestSchema,
  GROUP_ROUTING_REASON_CODES,
  GroupRoutingDecisionSchema,
  GroupTurnStatePayloadSchema,
  HandoffRequirementCardResponseSchema,
  ListRequirementCardsQuerySchema,
  ListRequirementCardsResponseSchema,
  MessageMetadataSchema,
  parseAgentMentions,
  parseEveryoneMention,
  RequirementCardResponseSchema,
  RequirementCardSchema,
} from './index.js';

/**
 * M3 契约测试（C2-A 路由理由 + C4-A 需求卡）。
 * 依据：07-FINAL-DESIGN §7「路由理由」「需求卡」两行；M3-WORKNOTES §4 C2/C4。
 * 全部为**向后兼容增量**：旧载荷（无新字段）必须继续通过。
 */

const LEGACY_DECISION = {
  target: 'ag_bob',
  confidence: 'high' as const,
  nextSpeakerIds: ['ag_bob'],
  reason: 'Explicit @mention routing.',
  isLeadFallback: false,
};

const LEGACY_TURN_STATE = {
  channelId: 'ch_room',
  state: 'started' as const,
  rosterAgentId: 'ag_bob',
  runId: 'run_1',
  sessionId: 'sess_1',
  adapterId: 'claude-code' as const,
};

describe('M3 C2-A · 路由理由契约（向后兼容增量）', () => {
  it('persisted failure metadata accepts valid failureReason values and rejects unknown ones', () => {
    for (const reason of ['rate_limited', 'aborted', 'error']) {
      const parsed = MessageMetadataSchema.parse({
        adapterId: 'claude-code',
        failureReason: reason,
      });
      assert.equal(parsed.failureReason, reason);
    }
    assert.equal(
      MessageMetadataSchema.safeParse({ adapterId: 'claude-code', failureReason: 'bogus' }).success,
      false,
    );
  });
  it('reasonCode 枚举覆盖全部真实发射点', () => {
    assert.deepEqual(
      [...GROUP_ROUTING_REASON_CODES].sort(),
      [
        'agent_mention',
        'default_responder',
        'default_responder_unavailable',
        'everyone_mention',
        'lead_fallback',
        'lead_unavailable',
        'member_unavailable_skipped',
        'no_members',
        'relay_mention',
        'router_disposed',
        'router_model',
        'single_member',
      ].sort(),
    );
  });

  it('旧 decision（无 reasonCode）继续通过', () => {
    const parsed = GroupRoutingDecisionSchema.parse(LEGACY_DECISION);
    assert.equal(parsed.reasonCode, undefined);
    assert.equal(parsed.reason, 'Explicit @mention routing.');
  });

  it('新 decision 携带 reasonCode 时通过，且 reason 原样保留', () => {
    const parsed = GroupRoutingDecisionSchema.parse({
      ...LEGACY_DECISION,
      reasonCode: 'agent_mention',
    });
    assert.equal(parsed.reasonCode, 'agent_mention');
    assert.equal(parsed.reason, 'Explicit @mention routing.');
  });

  it('未知 reasonCode 被拒绝（枚举不是自由文本）', () => {
    assert.equal(
      GroupRoutingDecisionSchema.safeParse({ ...LEGACY_DECISION, reasonCode: 'whatever' }).success,
      false,
    );
  });

  it('旧 group.turn_state（无 speakerId/reasonCode/reason）继续通过', () => {
    const parsed = GroupTurnStatePayloadSchema.parse(LEGACY_TURN_STATE);
    assert.equal(parsed.speakerId, undefined);
    assert.equal(parsed.reasonCode, undefined);
    assert.equal(parsed.reason, undefined);
  });

  it('新 group.turn_state 携带 speakerId + reasonCode + reason（07 §7「turn_started 带 speakerId/reason」的落点）', () => {
    const parsed = GroupTurnStatePayloadSchema.parse({
      ...LEGACY_TURN_STATE,
      speakerId: 'ag_bob',
      reasonCode: 'agent_mention',
      reason: 'Explicit @mention routing.',
    });
    assert.equal(parsed.speakerId, 'ag_bob');
    assert.equal(parsed.reasonCode, 'agent_mention');
    assert.equal(parsed.reason, 'Explicit @mention routing.');
  });

  it('turn_state 的 speakerId 允许 null（idle 态无发言者）', () => {
    const parsed = GroupTurnStatePayloadSchema.parse({
      channelId: 'ch_room',
      state: 'idle',
      speakerId: null,
      reasonCode: null,
      reason: null,
    });
    assert.equal(parsed.speakerId, null);
  });
});

describe('M3 C4-A · 需求卡契约', () => {
  const CARD = {
    id: 'card_1',
    workspaceId: 'ws_1',
    sourceGroupRoomId: 'ch_room',
    targetPlannerChannelId: null,
    sourceMessageIds: [11, 12],
    title: '架构红蓝评审',
    backgroundGoal: '把行尾归一化收敛到 parser。',
    agreedDecisions: [],
    excludedScope: [],
    unresolved: ['Bob 点名了 Alice，Alice 此后还没有发言'],
    relatedCodePaths: ['src/engine/parser.ts'],
    status: 'draft' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('卡片含五栏（含未决）且数组字段必填', () => {
    const parsed = RequirementCardSchema.parse(CARD);
    assert.deepEqual(parsed.unresolved, CARD.unresolved);
    assert.deepEqual(parsed.agreedDecisions, []);
    assert.deepEqual(parsed.excludedScope, []);
    assert.deepEqual(parsed.relatedCodePaths, ['src/engine/parser.ts']);
  });

  it('缺 unresolved 的旧形状被拒绝（未决是设计要求的栏位）', () => {
    const { unresolved: _omitted, ...withoutUnresolved } = CARD;
    assert.equal(RequirementCardSchema.safeParse(withoutUnresolved).success, false);
  });

  it('创建请求体为空对象（内容由服务端从房间 transcript 真实派生）', () => {
    assert.equal(CreateRequirementCardRequestSchema.safeParse({}).success, true);
    assert.equal(CreateRequirementCardRequestSchema.safeParse({ title: 'x' }).success, false);
  });

  it('列表查询默认 role=source，可显式 target（转交后的新频道）', () => {
    assert.equal(ListRequirementCardsQuerySchema.parse({}).role, 'source');
    assert.equal(ListRequirementCardsQuerySchema.parse({ role: 'target' }).role, 'target');
    assert.equal(ListRequirementCardsQuerySchema.safeParse({ role: 'other' }).success, false);
  });

  it('响应 DTO 形状', () => {
    assert.equal(RequirementCardResponseSchema.parse({ card: CARD }).card.id, 'card_1');
    assert.equal(ListRequirementCardsResponseSchema.parse({ cards: [CARD] }).cards.length, 1);
    const handoff = HandoffRequirementCardResponseSchema.parse({
      card: { ...CARD, status: 'handed_off', targetPlannerChannelId: 'ch_new' },
      channel: {
        id: 'ch_new',
        workspaceId: 'ws_1',
        type: 'planner',
        title: '架构红蓝评审',
        pinned: false,
        isolationMode: 'worktree',
        defaultRoleId: null,
        plannerAgentId: 'ag_lead',
        activePlanId: null,
        sessionAdapterOverride: null,
        sessionModelOverride: null,
        sessionEffortOverride: null,
        autoApprovePlans: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      message: {
        id: 1,
        channelId: 'ch_new',
        senderType: 'user',
        senderAgentId: null,
        content: '需求卡',
        metadata: { requirementCardId: 'card_1' },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
    assert.equal(handoff.card.status, 'handed_off');
    assert.equal(handoff.message.metadata.requirementCardId, 'card_1');
  });

  it('消息 metadata 增可选 requirementCardId（旧消息不受影响）', () => {
    assert.equal(MessageMetadataSchema.parse({}).requirementCardId, undefined);
    assert.equal(
      MessageMetadataSchema.parse({ requirementCardId: 'card_1' }).requirementCardId,
      'card_1',
    );
  });
});

describe('M3 C1-A · mention 解析同源（web 与 daemon 用同一实现）', () => {
  const members = [
    { rosterAgentId: 'ag_alice', displayName: 'Alice', enabled: true },
    { rosterAgentId: 'ag_bob', displayName: 'Bob', enabled: true },
    { rosterAgentId: 'ag_off', displayName: 'Offline', enabled: false },
  ];

  it('按 id / 显示名 / 带引号显示名都能解析，且去重保序', () => {
    assert.deepEqual(parseAgentMentions('@Bob 先说', members), ['ag_bob']);
    assert.deepEqual(parseAgentMentions('@ag_alice 和 @Bob', members), ['ag_alice', 'ag_bob']);
    assert.deepEqual(parseAgentMentions('@Bob 再 @Bob', members), ['ag_bob']);
  });

  it('停用成员不参与', () => {
    assert.deepEqual(parseAgentMentions('@Offline', members), []);
  });

  it('邮箱 / 标识符里的 @ 不误判', () => {
    assert.deepEqual(parseAgentMentions('联系 user@example.com 或 foo@Bob', members), []);
  });

  it('explicitMentionedIds 与正文合并去重', () => {
    assert.deepEqual(parseAgentMentions('@Bob', members, ['ag_alice', 'ag_bob']), [
      'ag_alice',
      'ag_bob',
    ]);
  });

  it('@所有人 / @everyone', () => {
    assert.equal(parseEveryoneMention('@所有人 请看'), true);
    assert.equal(parseEveryoneMention('@everyone please look'), true);
    assert.equal(parseEveryoneMention('user@example.com'), false);
  });
});
