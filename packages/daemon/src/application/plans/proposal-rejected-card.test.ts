// M5 ① 卡片持久化契约（红→绿）：提案被拦必须落成 senderType:'system' 消息，重载不丢。
// 依据：07 §6 失败态「两个子任务改同一文件 → 计划期拦（不能不管）」+ §4 S2 回合时间线 +
// P5（内部文本不上屏）+ owner 裁决「① 卡片持久化 = system 消息 metadata.planProposalRejected」。
// 断言四件事：
//   1) 被拒时写入**恰好一条** system 消息，metadata.planProposalRejected 与事件载荷同一组冲突对；
//   2) 该消息走 message.created 事件上屏（不必等重载），且可被 MessageSchema 往返解析（重载后仍在）；
//   3) 消息正文是中文事实摘要，**不含任何内部枚举 / 工具回执 / JSON**（07 P5）；
//   4) 计划本身没有被创建（不读计划列表、不取消 tier1、不写计划/子任务）。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type Message,
  MessageSchema,
  type PlannerChannel,
  PlanProposalRejectedPayloadSchema,
  type RosterAgent,
} from '@agent-delegate/contracts';
import type { ActiveMcpSession } from '../../adapters/drivers/core/mcp-permission-server.js';
import {
  AllowPathOverlapError,
  type PlannerMcpToolsDeps,
} from '../../transport/mcp/planner-mcp-shared.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';

const channel = {
  id: 'ch_plan',
  workspaceId: 'ws_1',
  type: 'planner',
  title: 'Planner',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_planner',
  activePlanId: null,
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
} as unknown as PlannerChannel;

const agent = {
  id: 'ag_planner',
  displayName: 'Lead Planner',
  adapterId: 'claude-code',
  enabled: true,
} as unknown as RosterAgent;

const session = {
  sessionId: 'pln_client',
  runId: 'run_pln',
  adapterId: 'claude-code',
  token: 'tok',
  processRunId: null,
  workspaceId: 'ws_1',
  channelId: channel.id,
  subtaskId: null,
  agentId: agent.id,
  mcpSessionRole: 'planner',
  abortController: new AbortController(),
} as unknown as ActiveMcpSession;

interface Capture {
  readonly published: Array<{ event_type?: string; payload?: unknown }>;
  readonly created: Message[];
}

function makeHandlers(capture: Capture): ReturnType<typeof createPlannerMcpToolHandlers> {
  const unexpected = (what: string) => (): never => {
    throw new Error(`UNEXPECTED: ${what}`);
  };
  let nextId = 100;
  const deps = {
    store: {},
    workspacesRepo: { findById: unexpected('workspacesRepo.findById') },
    rosterAgentsRepo: { findById: (id: string) => (id === agent.id ? agent : null) },
    skillsIndexRepo: { findById: unexpected('skillsIndexRepo.findById') },
    channelsRepo: { findById: (id: string) => (id === channel.id ? channel : null) },
    messagesRepo: {
      create: (input: {
        channelId: string;
        senderType: string;
        senderAgentId: string | null;
        content: string;
        metadata?: unknown;
        createdAt: string;
      }) => {
        const message = MessageSchema.parse({ ...input, id: nextId++ });
        capture.created.push(message);
        return message;
      },
    },
    executionPlansRepo: {
      listByChannel: unexpected('executionPlansRepo.listByChannel'),
      create: unexpected('executionPlansRepo.create'),
    },
    subtasksRepo: {
      findById: unexpected('subtasksRepo.findById'),
      create: unexpected('subtasksRepo.create'),
    },
    subtaskRunsRepo: {},
    eventBus: { publish: (event: unknown) => capture.published.push(event as never) },
    worktreeManager: {},
    orchestrator: {
      assertPlannerAgentCompatible: () => {},
      cancelTier1Plan: unexpected('orchestrator.cancelTier1Plan'),
    },
  } as unknown as PlannerMcpToolsDeps;
  return createPlannerMcpToolHandlers(deps);
}

function overlappingPlan(): {
  title: string;
  summary: string;
  subtasks: Array<Record<string, unknown>>;
} {
  return {
    title: 'Overlapping plan',
    summary: 'Two subtasks touch the same file',
    subtasks: [
      {
        id: 'st_a',
        title: 'A',
        prompt: 'edit a',
        dependsOn: [],
        assigneeRosterId: agent.id,
        allowPaths: ['src/engine'],
        optional: false,
      },
      {
        id: 'st_b',
        title: 'B',
        prompt: 'edit b',
        dependsOn: [],
        assigneeRosterId: agent.id,
        allowPaths: ['src/engine/parser.ts'],
        optional: false,
      },
    ],
  };
}

const INTERNAL_TEXT =
  /allow_paths_overlap|proposal_rejected|ALLOW_PATHS_OVERLAP|planProposalRejected|\{|\}|"|\[/;

describe('M5 ① 提案被拦卡片持久化（system 消息）', () => {
  it('被拒 → 恰好一条 system 消息，metadata 与事件载荷同一组冲突对，且走 message.created 上屏', async () => {
    const capture: Capture = { published: [], created: [] };
    const handlers = makeHandlers(capture);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(overlappingPlan() as never, session);
      },
      (err: unknown) => err instanceof AllowPathOverlapError,
    );

    assert.equal(capture.created.length, 1, '必须恰好写入一条卡片消息');
    const message = capture.created[0]!;
    assert.equal(message.channelId, channel.id);
    assert.equal(message.senderType, 'system');
    assert.equal(message.senderAgentId, null);

    // 重载不丢：列表响应用 MessageSchema 解析，metadata 必须原样往返。
    const reloaded = MessageSchema.parse(JSON.parse(JSON.stringify(message)));
    const meta = reloaded.metadata.planProposalRejected;
    assert.ok(meta !== undefined, 'metadata.planProposalRejected 必须存在');
    assert.equal(meta.reason, 'allow_paths_overlap');
    assert.equal(meta.plannerAgentId, agent.id);
    assert.deepEqual(meta.overlaps, [
      { subtaskIds: ['st_a', 'st_b'], paths: [['src/engine', 'src/engine/parser.ts']] },
    ]);

    // 事件载荷与卡片 metadata 同一组数字（07 铁律：同一交付在各处显示同一组数字）。
    const rejectedEvent = capture.published.find((e) => e.event_type === 'plan.proposal_rejected');
    assert.ok(rejectedEvent !== undefined, '必须发布 plan.proposal_rejected');
    const payload = PlanProposalRejectedPayloadSchema.parse(rejectedEvent.payload);
    assert.deepEqual(payload.overlaps, meta.overlaps);

    const createdEvent = capture.published.find((e) => e.event_type === 'message.created');
    assert.ok(createdEvent !== undefined, '卡片消息必须发布 message.created（不必等重载）');
    const createdPayload = createdEvent.payload as { message: unknown };
    assert.deepEqual(MessageSchema.parse(createdPayload.message).id, message.id);
  });

  it('卡片正文是中文事实摘要，不含内部枚举 / 工具回执 / JSON（07 P5）', async () => {
    const capture: Capture = { published: [], created: [] };
    const handlers = makeHandlers(capture);

    await assert.rejects(async () => {
      await handlers.proposePlan(overlappingPlan() as never, session);
    });

    const content = capture.created[0]!.content;
    assert.match(content, /提案被拦/);
    assert.match(content, /st_a 与 st_b 都会碰 src\/engine（含 src\/engine\/parser\.ts）/);
    assert.match(content, /计划没有创建/);
    assert.doesNotMatch(content, INTERNAL_TEXT, `正文泄漏内部文本：${content}`);
  });

  it('旧消息（无 planProposalRejected metadata）继续通过解析（向后兼容）', () => {
    const legacy = MessageSchema.parse({
      id: 7,
      channelId: channel.id,
      senderType: 'system',
      senderAgentId: null,
      content: '计划已创建',
      metadata: {},
      createdAt: '2026-12-12T00:00:00.000Z',
    });
    assert.equal(legacy.metadata.planProposalRejected, undefined);
  });
});
