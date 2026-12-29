// M5 ① 契约测试（红→绿）：propose_plan 计划期 allowPaths 重叠检测（07 §7 / §6）。
// 断言三件事：
//   1) 重叠 → 拒绝，并抛出携带冲突对的结构化错误（agent 能据此改计划）；
//   2) 重叠 → 发布 plan.proposal_rejected 事件（前端据此画「提案被拦」卡）；
//   3) 被拒提案**不得产生任何副作用**（不读计划列表、不取消 tier1 计划、不写库）。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type Message,
  type PlannerChannel,
  MessageSchema,
  PlanProposalRejectedPayloadSchema,
  type RosterAgent,
} from '@agent-delegate/contracts';
import type { ActiveMcpSession } from '../../adapters/drivers/core/mcp-permission-server.js';
import {
  AllowPathOverlapError,
  type PlannerMcpToolsDeps,
} from '../../transport/mcp/planner-mcp-shared.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';

const channel: PlannerChannel = {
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

const agent: RosterAgent = {
  id: 'ag_planner',
  displayName: 'Lead Planner',
  adapterId: 'claude-code',
  enabled: true,
} as unknown as RosterAgent;

const readonlyAgent: RosterAgent = {
  id: 'ag_reviewer',
  displayName: 'Readonly Reviewer',
  adapterId: 'claude-code',
  permissionMode: 'readonly_review',
  enabled: true,
} as unknown as RosterAgent;

function findRosterAgent(id: string): RosterAgent | null {
  if (id === agent.id) return agent;
  if (id === readonlyAgent.id) return readonlyAgent;
  return null;
}

const session: ActiveMcpSession = {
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

function makeHandlers(published: unknown[]): ReturnType<typeof createPlannerMcpToolHandlers> {
  const unexpected = (what: string) => (): never => {
    throw new Error(`UNEXPECTED: ${what}`);
  };
  let nextMessageId = 500;
  const deps = {
    store: {},
    workspacesRepo: { findById: unexpected('workspacesRepo.findById') },
    rosterAgentsRepo: { findById: findRosterAgent },
    skillsIndexRepo: { findById: unexpected('skillsIndexRepo.findById') },
    channelsRepo: { findById: (id: string) => (id === channel.id ? channel : null) },
    // M5 ① 卡片持久化：被拒时**允许**写一条 system 卡片消息（唯一允许的副作用），
    // 持久化契约本身另见 proposal-rejected-card.test.ts。
    messagesRepo: {
      create: (input: Record<string, unknown>) =>
        MessageSchema.parse({ ...input, id: nextMessageId++ }),
    },
    executionPlansRepo: { listByChannel: unexpected('executionPlansRepo.listByChannel') },
    subtasksRepo: {
      findById: unexpected('subtasksRepo.findById'),
      create: unexpected('subtasksRepo.create'),
    },
    subtaskRunsRepo: {},
    eventBus: { publish: (event: unknown) => published.push(event) },
    worktreeManager: {},
    orchestrator: {
      assertPlannerAgentCompatible: () => {},
      cancelTier1Plan: unexpected('orchestrator.cancelTier1Plan'),
    },
  } as unknown as PlannerMcpToolsDeps;
  return createPlannerMcpToolHandlers(deps);
}

interface TestSubtask {
  id: string;
  title: string;
  prompt: string;
  dependsOn: string[];
  assigneeRosterId: string;
  allowPaths: string[];
  optional: boolean;
}

function proposeInput(
  allowPathsA: string[],
  allowPathsB: string[],
): {
  title: string;
  summary: string;
  subtasks: TestSubtask[];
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
        allowPaths: allowPathsA,
        optional: false,
      },
      {
        id: 'st_b',
        title: 'B',
        prompt: 'edit b',
        dependsOn: [],
        assigneeRosterId: agent.id,
        allowPaths: allowPathsB,
        optional: false,
      },
    ],
  };
}

const plan = {
  id: 'plan_1',
  workspaceId: 'ws_1',
  plannerChannelId: channel.id,
  plannerAgentId: agent.id,
  status: 'awaiting_approval',
} as unknown as {
  id: string;
  workspaceId: string;
  plannerChannelId: string;
  plannerAgentId: string;
  status: string;
};

function makeUpdateHandlers(
  published: unknown[],
  messages: Message[] = [],
): ReturnType<typeof createPlannerMcpToolHandlers> {
  const unexpected = (what: string) => (): never => {
    throw new Error(`UNEXPECTED: ${what}`);
  };
  const deps = {
    store: { withTransaction: unexpected('store.withTransaction') },
    workspacesRepo: { findById: unexpected('workspacesRepo.findById') },
    rosterAgentsRepo: { findById: findRosterAgent },
    skillsIndexRepo: { findById: unexpected('skillsIndexRepo.findById') },
    channelsRepo: {
      findById: (id: string) => (id === channel.id ? { ...channel, activePlanId: plan.id } : null),
    },
    messagesRepo: {
      create: (input: Record<string, unknown>) => {
        const message = MessageSchema.parse({ ...input, id: 600 });
        messages.push(message);
        return message;
      },
    },
    executionPlansRepo: {
      findById: (id: string) => (id === plan.id ? plan : null),
      listByChannel: () => [plan],
    },
    subtasksRepo: {
      findById: () => null,
      listByPlan: () => [
        { id: 'st_a', allowPaths: ['src/a.ts'], dependsOn: [], status: 'pending' },
      ],
      create: unexpected('subtasksRepo.create'),
      update: unexpected('subtasksRepo.update'),
    },
    subtaskRunsRepo: {},
    eventBus: { publish: (event: unknown) => published.push(event) },
    worktreeManager: {},
    orchestrator: {
      assertPlannerAgentCompatible: () => {},
      abortSubtaskExecution: unexpected('orchestrator.abortSubtaskExecution'),
    },
  } as unknown as PlannerMcpToolsDeps;
  return createPlannerMcpToolHandlers(deps);
}

describe('M5 ① update_plan_dag · 不得绕过计划期拦截', () => {
  it('新增子任务与现有子任务并行重叠 → 拒绝 + 事件 + 无副作用', async () => {
    const published: unknown[] = [];
    const messages: Message[] = [];
    const handlers = makeUpdateHandlers(published, messages);

    await assert.rejects(
      async () => {
        await handlers.updatePlanDag(
          {
            add: [
              {
                id: 'st_b',
                title: 'B',
                prompt: 'edit a too',
                dependsOn: [],
                allowPaths: ['src/a.ts'],
                optional: false,
                assigneeRosterId: agent.id,
              },
            ],
            update: [],
            cancel: [],
            reason: 'M5 ① 契约测试',
          },
          session,
        );
      },
      (err: unknown) => {
        assert.ok(
          err instanceof AllowPathOverlapError,
          `期望 AllowPathOverlapError，实际 ${String(err)}`,
        );
        assert.deepEqual(err.overlaps[0]?.subtaskIds, ['st_a', 'st_b']);
        return true;
      },
    );

    const event = published.find(
      (e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected',
    ) as { payload: unknown } | undefined;
    assert.ok(event !== undefined, '必须发布 plan.proposal_rejected');
    const payload = PlanProposalRejectedPayloadSchema.parse(event.payload);
    assert.equal(payload.reason, 'allow_paths_overlap');
    assert.equal(payload.channelId, channel.id);

    // M5 P3-5：update_plan_dag 被拒 → 计划仍在，卡片必须写「计划没有改动」而不是「没有创建」。
    const created = messages.find((m) => m.senderType === 'system');
    assert.ok(created !== undefined, 'update_plan_dag 被拒也必须落一条卡片消息');
    assert.equal(created.metadata.planProposalRejected?.planStillExists, true);
    assert.match(created.content, /计划没有改动/);
    assert.doesNotMatch(created.content, /没有创建/);
  });

  it('新增并行可写空 allowPaths 子任务与现有 scoped 子任务重叠 → 拒绝且 planStillExists=true', async () => {
    const published: unknown[] = [];
    const messages: Message[] = [];
    const handlers = makeUpdateHandlers(published, messages);

    await assert.rejects(
      async () => {
        await handlers.updatePlanDag(
          {
            add: [
              {
                id: 'st_whole',
                title: 'Whole workspace',
                prompt: 'edit anywhere',
                dependsOn: [],
                allowPaths: [],
                optional: false,
                assigneeRosterId: agent.id,
              },
            ],
            update: [],
            cancel: [],
            reason: 'empty allowPaths overlap regression',
          },
          session,
        );
      },
      (err: unknown) => {
        assert.ok(
          err instanceof AllowPathOverlapError,
          `期望 AllowPathOverlapError，实际 ${String(err)}`,
        );
        assert.match(err.message, /整个工作区（含 src\/a\.ts）/);
        return true;
      },
    );

    const created = messages.find((m) => m.senderType === 'system');
    assert.ok(created !== undefined);
    assert.equal(created.metadata.planProposalRejected?.planStillExists, true);
    assert.match(created.content, /整个工作区（含 src\/a\.ts）/);
    assert.doesNotMatch(created.content, /allow_paths_overlap|ALLOW_PATHS_OVERLAP/);
  });

  it('新增子任务串行（dependsOn 现有子任务）→ 放行（不做副作用断言，只证明未被重叠检查拦下）', async () => {
    const published: unknown[] = [];
    const handlers = makeUpdateHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.updatePlanDag(
          {
            add: [
              {
                id: 'st_b',
                title: 'B',
                prompt: 'edit a after a',
                dependsOn: ['st_a'],
                allowPaths: ['src/a.ts'],
                optional: false,
                assigneeRosterId: agent.id,
              },
            ],
            update: [],
            cancel: [],
            reason: 'M5 ① 契约测试',
          },
          session,
        );
      },
      (err: unknown) => {
        assert.ok(!(err instanceof AllowPathOverlapError), `串行不应被判重叠：${String(err)}`);
        return true;
      },
    );
  });
});

describe('M5 ① propose_plan · allowPaths 重叠检测', () => {
  it('重叠 → 拒绝，并抛出携带冲突对的结构化错误', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput(['src/a.ts'], ['src/a.ts']), session);
      },
      (err: unknown) => {
        assert.ok(
          err instanceof AllowPathOverlapError,
          `期望 AllowPathOverlapError，实际 ${String(err)}`,
        );
        assert.equal(err.code, 'ALLOW_PATHS_OVERLAP');
        assert.equal(err.overlaps.length, 1);
        assert.deepEqual(err.overlaps[0]?.subtaskIds, ['st_a', 'st_b']);
        assert.match(err.message, /st_a 与 st_b 都会碰 src\/a\.ts/);
        return true;
      },
    );
  });

  it('重叠 → 发布 plan.proposal_rejected 事件（载荷可被契约 schema 解析）', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(async () => {
      await handlers.proposePlan(proposeInput(['src/engine'], ['src/engine/parser.ts']), session);
    });

    const event = published.find(
      (e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected',
    ) as
      | { event_type: string; channel_id?: string; workspace_id?: string; payload: unknown }
      | undefined;
    assert.ok(event !== undefined, '必须发布 plan.proposal_rejected');
    assert.equal(event.channel_id, channel.id);
    assert.equal(event.workspace_id, channel.workspaceId);

    const payload = PlanProposalRejectedPayloadSchema.parse(event.payload);
    assert.equal(payload.reason, 'allow_paths_overlap');
    assert.equal(payload.channelId, channel.id);
    assert.equal(payload.overlaps.length, 1);
    assert.deepEqual(payload.overlaps[0]?.subtaskIds, ['st_a', 'st_b']);
    assert.deepEqual(payload.overlaps[0]?.paths, [['src/engine', 'src/engine/parser.ts']]);
    assert.match(payload.message, /st_a 与 st_b 都会碰 src\/engine（含 src\/engine\/parser\.ts）/);
  });

  it('被拒提案不得产生副作用（不读计划列表 / 不取消 tier1 / 不写计划与子任务）', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput(['src/a.ts'], ['src/a.ts']), session);
      },
      (err: unknown) => {
        // 若实现把检查放在副作用之后，这里会拿到 UNEXPECTED 而不是 AllowPathOverlapError。
        // （卡片消息写入是**唯一**允许的副作用，由 proposal-rejected-card.test.ts 单独约束。）
        assert.ok(err instanceof AllowPathOverlapError, `被拒提案不应触碰后续依赖：${String(err)}`);
        return true;
      },
    );
  });

  it('串行（dependsOn）→ 不判重叠（07 §6 的「串行化」补救必须可行）', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);
    const input = proposeInput(['src/a.ts'], ['src/a.ts']);
    input.subtasks[1]!.dependsOn = ['st_a'];

    await assert.rejects(
      async () => {
        await handlers.proposePlan(input, session);
      },
      (err: unknown) => {
        assert.ok(
          !(err instanceof AllowPathOverlapError),
          `串行子任务不应被判重叠：${String(err)}`,
        );
        // 走到「列出现有计划」即证明重叠检查已放行
        assert.match(String(err), /UNEXPECTED: executionPlansRepo\.listByChannel/);
        return true;
      },
    );
    assert.equal(
      published.some((e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected'),
      false,
    );
  });

  it('两个并行可写子任务均为空 allowPaths → 拒绝并输出「整个工作区」', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput([], []), session);
      },
      (err: unknown) => {
        assert.ok(
          err instanceof AllowPathOverlapError,
          `期望 AllowPathOverlapError，实际 ${String(err)}`,
        );
        assert.deepEqual(err.overlaps, [{ subtaskIds: ['st_a', 'st_b'], paths: [['.', '.']] }]);
        assert.match(err.message, /st_a 与 st_b 都会碰 整个工作区/);
        assert.doesNotMatch(err.message, /allow_paths_overlap|ALLOW_PATHS_OVERLAP/);
        return true;
      },
    );
    const event = published.find(
      (e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected',
    ) as { payload: unknown } | undefined;
    assert.ok(event !== undefined, '必须发布 plan.proposal_rejected');
    const payload = PlanProposalRejectedPayloadSchema.parse(event.payload);
    assert.match(payload.message, /整个工作区/);
  });

  it('一个空 allowPaths 与一个限定路径并行 → 拒绝并输出「整个工作区（含 src/a.ts）」', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput([], ['src/a.ts']), session);
      },
      (err: unknown) => {
        assert.ok(
          err instanceof AllowPathOverlapError,
          `期望 AllowPathOverlapError，实际 ${String(err)}`,
        );
        assert.deepEqual(err.overlaps, [
          { subtaskIds: ['st_a', 'st_b'], paths: [['.', 'src/a.ts']] },
        ]);
        assert.match(err.message, /st_a 与 st_b 都会碰 整个工作区（含 src\/a\.ts）/);
        return true;
      },
    );
  });

  it('readonly_review 子任务（空 allowPaths）与可写子任务并行 → 放行', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);
    const input = proposeInput([], []);
    input.subtasks[0]!.assigneeRosterId = readonlyAgent.id;

    await assert.rejects(
      async () => {
        await handlers.proposePlan(input, session);
      },
      (err: unknown) => {
        assert.ok(!(err instanceof AllowPathOverlapError), `只读子任务不应判重叠：${String(err)}`);
        assert.match(String(err), /UNEXPECTED: executionPlansRepo\.listByChannel/);
        return true;
      },
    );
    assert.equal(
      published.some((e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected'),
      false,
    );

    const scopedInput = proposeInput([], ['src/a.ts']);
    scopedInput.subtasks[0]!.assigneeRosterId = readonlyAgent.id;
    await assert.rejects(
      async () => {
        await handlers.proposePlan(scopedInput, session);
      },
      (err: unknown) => {
        assert.ok(!(err instanceof AllowPathOverlapError), `只读子任务不应判重叠：${String(err)}`);
        assert.match(String(err), /UNEXPECTED: executionPlansRepo\.listByChannel/);
        return true;
      },
    );
  });

  it('不重叠 → 通过重叠检查继续往下走，且不发布 rejected 事件', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput(['src/a.ts'], ['src/b.ts']), session);
      },
      (err: unknown) => {
        assert.ok(!(err instanceof AllowPathOverlapError), '不重叠的提案不应被重叠检查拒绝');
        // 走到「列出现有计划」这一步即证明重叠检查已通过（该 fake 故意抛 UNEXPECTED）
        assert.match(String(err), /UNEXPECTED: executionPlansRepo\.listByChannel/);
        return true;
      },
    );
    assert.equal(
      published.some((e) => (e as { event_type?: string }).event_type === 'plan.proposal_rejected'),
      false,
    );
  });

  it('PR-1C: lockfiles / migrations / barrel index.ts 并行冲突时在错误与卡片中输出串行化建议', async () => {
    const published: unknown[] = [];
    const handlers = makeHandlers(published);

    await assert.rejects(
      async () => {
        await handlers.proposePlan(proposeInput(['pnpm-lock.yaml'], ['pnpm-lock.yaml']), session);
      },
      (err: unknown) => {
        assert.ok(err instanceof AllowPathOverlapError);
        assert.match(err.message, /建议串行化/);
        assert.match(err.message, /dependsOn/);
        const guidance = (err as { serializationGuidance?: Array<{ kind: string }> })
          .serializationGuidance;
        assert.equal(guidance?.length, 1);
        assert.equal(guidance?.[0]?.kind, 'lockfile');
        return true;
      },
    );

    const publishedUpdate: unknown[] = [];
    const updateMessages: Message[] = [];
    const updateHandlers = makeUpdateHandlers(publishedUpdate, updateMessages);
    await assert.rejects(
      async () => {
        await updateHandlers.updatePlanDag(
          {
            add: [
              {
                id: 'st_idx',
                title: 'Barrel edit',
                prompt: 'update index',
                dependsOn: [],
                allowPaths: ['src/index.ts'],
                optional: false,
                assigneeRosterId: agent.id,
              },
              {
                id: 'st_idx2',
                title: 'Barrel edit 2',
                prompt: 'update index 2',
                dependsOn: [],
                allowPaths: ['src/index.ts'],
                optional: false,
                assigneeRosterId: agent.id,
              },
            ],
            update: [],
            cancel: [],
            reason: 'PR-1C serialization guidance check',
          },
          session,
        );
      },
      (err: unknown) => {
        assert.ok(err instanceof AllowPathOverlapError);
        const guidance = (err as { serializationGuidance?: Array<{ kind: string }> })
          .serializationGuidance;
        assert.equal(guidance?.[0]?.kind, 'barrel_index');
        return true;
      },
    );
    assert.match(updateMessages[0]?.content ?? '', /建议串行化/);
  });
});
