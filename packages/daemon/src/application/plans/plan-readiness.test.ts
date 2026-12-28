// M5 ② 契约测试（红→绿）：计划进入 ready_to_merge 时发出的 plan.status_changed 必须带
// readiness: { mainAhead, conflictFiles, conflictCheckSupported }（07 §7「plan 事件带 mainAhead、
// conflictFiles」）。字段**可选**：旧载荷（无 readiness）继续通过。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PlanStatusChangedPayloadSchema,
  type PlannerChannel,
  type RosterAgent,
} from '@agent-delegate/contracts';
import type { ActiveMcpSession } from '../../adapters/drivers/core/mcp-permission-server.js';
import type { PlannerMcpToolsDeps } from '../../transport/mcp/planner-mcp-shared.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';

const NOW = '2026-12-12T00:00:00.000Z';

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
  activePlanId: 'plan_1',
  createdAt: NOW,
  updatedAt: NOW,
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

const runningPlan = {
  id: 'plan_1',
  workspaceId: 'ws_1',
  plannerChannelId: channel.id,
  plannerAgentId: agent.id,
  status: 'running',
  title: '归一化重构',
  summary: 's',
  baseRef: 'main',
  targetBranch: 'main',
  integrationBranch: 'delegate/plan_1/integration',
  integrationWorktreePath: '/tmp/integration',
  dirtySnapshotCommit: null,
  createdAt: NOW,
  updatedAt: NOW,
} as unknown as Record<string, unknown>;

function makeHandlers(
  published: Array<{ event_type?: string; payload?: unknown }>,
  readiness: { mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean },
  overrides: { readonly isGitPlan?: boolean; readonly readinessThrows?: boolean } = {},
): ReturnType<typeof createPlannerMcpToolHandlers> {
  const unexpected = (what: string) => (): never => {
    throw new Error(`UNEXPECTED: ${what}`);
  };
  const plan =
    overrides.isGitPlan === false
      ? { ...runningPlan, integrationBranch: null, baseRef: null }
      : runningPlan;
  let readinessCalls = 0;
  const deps = {
    store: {},
    workspacesRepo: { findById: () => ({ id: 'ws_1', repoPath: '/repo' }) },
    rosterAgentsRepo: { findById: (id: string) => (id === agent.id ? agent : null) },
    skillsIndexRepo: { findById: unexpected('skillsIndexRepo.findById') },
    channelsRepo: { findById: (id: string) => (id === channel.id ? channel : null) },
    messagesRepo: { create: unexpected('messagesRepo.create') },
    executionPlansRepo: {
      findById: (id: string) => (id === plan.id ? plan : null),
      listByChannel: () => [plan],
      update: (_id: string, patch: Record<string, unknown>) => ({ ...plan, ...patch }),
    },
    subtasksRepo: {
      listByPlan: () => [{ id: 'st_a', optional: false, status: 'merged' }],
      findById: unexpected('subtasksRepo.findById'),
    },
    subtaskRunsRepo: {},
    eventBus: { publish: (event: unknown) => published.push(event as never) },
    worktreeManager: {
      getPlanDiff: async () => ({ files: [] }),
      getMergeReadiness: async () => {
        readinessCalls += 1;
        if (overrides.readinessThrows === true) {
          throw new Error('git 不可用');
        }
        return readiness;
      },
      __readinessCalls: () => readinessCalls,
    },
    orchestrator: {},
    now: () => NOW,
  } as unknown as PlannerMcpToolsDeps;
  return createPlannerMcpToolHandlers(deps);
}

function readyToMergeEvent(published: Array<{ event_type?: string; payload?: unknown }>): {
  payload: unknown;
} {
  const event = published.find(
    (e) =>
      e.event_type === 'plan.status_changed' &&
      (e.payload as { status?: string })?.status === 'ready_to_merge',
  );
  assert.ok(event !== undefined, '必须发出 status=ready_to_merge 的 plan.status_changed');
  return event as { payload: unknown };
}

describe('M5 ② plan.status_changed readiness（07 §7）', () => {
  it('进入 ready_to_merge 时事件带 mainAhead / conflictFiles / conflictCheckSupported', async () => {
    const published: Array<{ event_type?: string; payload?: unknown }> = [];
    const handlers = makeHandlers(published, {
      mainAhead: 2,
      conflictFiles: ['src/engine/parser.ts'],
      conflictCheckSupported: true,
    });

    await handlers.submitFinalDelivery(
      { summary: 'done', verificationNotes: 'ok' } as never,
      session,
    );

    const payload = PlanStatusChangedPayloadSchema.parse(readyToMergeEvent(published).payload);
    assert.deepEqual(payload.readiness, {
      mainAhead: 2,
      conflictFiles: ['src/engine/parser.ts'],
      conflictCheckSupported: true,
    });
  });

  it('冲突检测失败（如 git 不可用）→ 不编造数字：事件照发，readiness 缺省', async () => {
    const published: Array<{ event_type?: string; payload?: unknown }> = [];
    const handlers = makeHandlers(
      published,
      { mainAhead: 0, conflictFiles: [], conflictCheckSupported: true },
      { readinessThrows: true },
    );

    await handlers.submitFinalDelivery(
      { summary: 'done', verificationNotes: 'ok' } as never,
      session,
    );

    const payload = PlanStatusChangedPayloadSchema.parse(readyToMergeEvent(published).payload);
    assert.equal(payload.readiness, undefined);
  });

  it('非 Git 计划（无集成工作树）→ 不调用冲突检测，readiness 缺省', async () => {
    const published: Array<{ event_type?: string; payload?: unknown }> = [];
    const handlers = makeHandlers(
      published,
      { mainAhead: 9, conflictFiles: ['x'], conflictCheckSupported: true },
      { isGitPlan: false },
    );

    await handlers.submitFinalDelivery(
      { summary: 'done', verificationNotes: 'ok' } as never,
      session,
    );

    const payload = PlanStatusChangedPayloadSchema.parse(readyToMergeEvent(published).payload);
    assert.equal(payload.readiness, undefined);
  });

  it('旧载荷（无 readiness）继续通过解析（向后兼容）', () => {
    const legacy = PlanStatusChangedPayloadSchema.parse({
      planId: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_plan',
      previousStatus: 'running',
      status: 'ready_to_merge',
    });
    assert.equal(legacy.readiness, undefined);
  });
});
