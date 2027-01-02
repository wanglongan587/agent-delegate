import { WakeupChannelCoordinator } from './wakeup-channel-coordinator.js';
import { finalizeLocalTier1PlansAfterWakeup } from './planner-post-turn-finalizer.js';
import { readTaskRecord, taskOrigin } from './executor-record.js';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { type Message, TaskRoutingReceiptSchema } from '@agent-delegate/contracts';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { changeDigest, reviewResult, continuingTask, taskHistory } from './delegation-record.js';
import { pendingReview } from './independent-review.js';

it('rejects a delayed approval after a same-size rewrite, missing evidence or an unrecognized verdict', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ad-revision-'));
  try {
    const file = path.join(dir, 'a.ts');
    const files = [{ path: 'a.ts', status: 'modified' as const, added: 1, removed: 1 }];
    writeFileSync(file, 'const n=1');
    const before = changeDigest(nodeLocalFs, dir, files);
    assert.ok(before);
    assert.equal(reviewResult('REVIEW: APPROVED', before, before), 'approved');
    assert.equal(reviewResult('REVIEW: CHANGES_REQUESTED', before, before), 'changes_requested');
    assert.equal(reviewResult('done', before, before), 'pending');
    writeFileSync(file, 'const n=2');
    assert.equal(
      reviewResult('REVIEW: APPROVED', before, changeDigest(nodeLocalFs, dir, files)),
      'pending',
    );
    assert.equal(reviewResult('REVIEW: APPROVED', undefined, undefined), 'pending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it('resumes only review for the latest unreviewed run and carries only task-scoped references', () => {
  const receipt = TaskRoutingReceiptSchema.parse({
    tier: 'L1',
    executionMode: 'direct_specialist',
    selectedRoleId: 'ag',
    selectedRoleName: '开发',
    selectedAdapterId: 'pi',
    taskMessageId: 1,
    changeDigest: 'digest',
    reviewState: 'pending',
  });
  const first: Message = {
    channelId: 'ch',
    id: 1,
    content: '原始要求',
    senderType: 'user',
    senderAgentId: null,
    metadata: {},
    createdAt: new Date().toISOString(),
  };
  const output: Message = {
    ...first,
    id: 2,
    senderType: 'agent',
    senderAgentId: 'ag',
    metadata: { routingReceipt: receipt, runId: 'run_1' },
  };
  const history = [first, output, { ...first, channelId: 'other', id: 3 }];
  assert.equal(continuingTask(history, 'ch', '按第二种修，别改接口'), 1);
  const chain = [...history, { ...first, id: 4, metadata: { routingReceipt: receipt } }];
  for (const prompt of [
    '为上面的函数补充单元测试',
    '请给刚才的实现补测试',
    '针对上述方案做一次审核',
    '对前面的改动进行验证',
    '帮我为这个函数生成测试',
  ]) {
    assert.equal(continuingTask(chain, 'ch', prompt), 1, prompt);
  }
  for (const prompt of [
    '为其他项目写测试',
    '给新模块加日志',
    '请为季度报表设计接口',
    '针对这个月统计用量',
  ]) {
    assert.equal(continuingTask(chain, 'ch', prompt), undefined, prompt);
  }
  assert.deepEqual(taskHistory(history, 'ch', 1), [first, output]);
  assert.equal(pendingReview(history, 'ch'), output);
  const reviewed: Message = {
    ...output,
    id: 4,
    metadata: {
      routingReceipt: {
        ...receipt,
        isVerificationTurn: true,
        reviewState: 'approved',
        reviewedRunId: 'run_1',
      },
    },
  };
  assert.equal(pendingReview([...history, reviewed], 'ch'), undefined);
});

it('rejects a stale or out-of-scope planner task binding before proposing either plan type', () => {
  const channel = { id: 'ch', workspaceId: 'ws' } as Parameters<typeof taskOrigin>[1];
  const session = {
    taskMessageId: 1,
    channelId: 'ch',
    workspaceId: 'ws',
    mcpSessionRole: 'planner',
    abortController: new AbortController(),
  } as Parameters<typeof taskOrigin>[2];
  const repo = {
    listByChannel: () => [
      { id: 1, channelId: 'ch', senderType: 'user', metadata: {} },
      { id: 2, channelId: 'other', senderType: 'user', metadata: {} },
      { id: 3, channelId: 'ch', senderType: 'agent', metadata: {} },
      { id: 4, channelId: 'ch', senderType: 'user', metadata: { offstage: true } },
    ],
  } as unknown as Parameters<typeof taskOrigin>[0];
  assert.deepEqual(taskOrigin(repo, channel, session), { sourceTaskId: 1 });
  for (const update of [
    { workspaceId: 'other' },
    { channelId: 'other' },
    { mcpSessionRole: 'executor' as const },
    { taskMessageId: 2 },
    { taskMessageId: 3 },
    { taskMessageId: 4 },
    { taskMessageId: 0 },
  ]) {
    assert.throws(() => taskOrigin(repo, channel, { ...session, ...update }), /不匹配/);
  }
  session.abortController.abort();
  assert.throws(() => taskOrigin(repo, channel, session), /不匹配/);
});

it('binds task lookup to the current execution, plan and channel and never returns unrelated text', () => {
  const ctx = {
    messagesRepo: {
      listRecent: () => [
        { id: 1, channelId: 'ch', senderType: 'user', content: '要点'.repeat(220), metadata: {} },
        { id: 2, channelId: 'ch', senderType: 'user', content: '无关任务', metadata: {} },
        {
          id: 3,
          channelId: 'elsewhere',
          senderType: 'agent',
          content: '不同对话',
          metadata: { routingReceipt: { taskMessageId: 1 } },
        },
        {
          id: 4,
          channelId: 'ch',
          senderType: 'system',
          metadata: { planId: 'plan', sourceTaskId: 1 },
        },
        {
          id: 5,
          channelId: 'ch',
          senderType: 'user',
          content: '之后的任务',
          metadata: { routingReceipt: { taskMessageId: 1 } },
        },
      ],
    },
    subtasksRepo: {
      findById: () => ({
        id: 'st',
        planId: 'plan',
        assigneeRosterId: 'a',
        status: 'running',
        prompt: '实现方案',
        allowPaths: ['src'],
        verifyCommand: 'pnpm test',
      }),
    },
    subtaskRunsRepo: {
      listBySubtask: () => [
        {
          id: 'previous',
          subtaskId: 'st',
          status: 'completed',
          verifyExitCode: 1,
          verifyOutputTail: 'token=private failure',
        },
        { status: 'running', processRunId: 'run' },
      ],
    },
    executionPlansRepo: {
      findById: () => ({ id: 'plan', workspaceId: 'ws', plannerChannelId: 'ch' }),
    },
  } as unknown as Parameters<typeof readTaskRecord>[0];
  const session: Parameters<typeof readTaskRecord>[2] = {
    adapterId: 'pi',
    sessionId: 'session',
    token: 'test',
    runId: 'r',
    abortController: new AbortController(),
    mcpSessionRole: 'executor',
    subtaskId: 'st',
    agentId: 'a',
    processRunId: 'run',
    workspaceId: 'ws',
    channelId: 'ch',
  };
  const summary = readTaskRecord(ctx, {}, session);
  assert.deepEqual(
    summary.messages.map((m) => m.id),
    [1],
  );
  assert.equal(summary.messages[0]?.content.length, 220);
  assert.equal(summary.previousVerification, undefined);
  assert.deepEqual(
    readTaskRecord(ctx, { includeVerification: true }, session).previousVerification,
    { runId: 'previous', exitCode: 1, output: 'token=[REDACTED] failure' },
  );
  assert.equal(
    readTaskRecord(ctx, { messageId: 1 }, session).messages[0]?.content,
    '要点'.repeat(220),
  );
  for (const id of [2, 3, 4, 5])
    assert.throws(() => readTaskRecord(ctx, { messageId: id }, session), /not part/);
  for (const key of ['workspaceId', 'agentId', 'channelId', 'processRunId'])
    assert.throws(() => readTaskRecord(ctx, {}, { ...session, [key]: 'old' }), /unavailable/);
  session.abortController.abort();
  assert.throws(() => readTaskRecord(ctx, {}, session), /unavailable/);
});

it('holds a successful local delegation until the exact current run clears independent review', () => {
  const plan = {
    id: 'plan',
    plannerChannelId: 'ch',
    status: 'running',
    summary: '[tier1] local',
    integrationWorktreePath: null,
  };
  const subtask = { id: 'st', status: 'awaiting_review', verifyCommand: 'pnpm test' };
  const channel = { id: 'ch', activePlanId: 'plan', type: 'planner' };
  const ctx = {
    store: { withTransaction: (apply: () => unknown) => apply() },
    executionPlansRepo: {
      listByChannel: () => [plan],
      update: (_id: string, data: object) => Object.assign(plan, data),
    },
    subtasksRepo: {
      listByPlan: () => [subtask],
      update: (_id: string, data: object) => Object.assign(subtask, data),
    },
    subtaskRunsRepo: {
      listBySubtask: () => [{ id: 'run', verifyExitCode: 0, status: 'completed' }],
    },
    channelsRepo: {
      findById: () => channel,
      update: (_id: string, data: object) => Object.assign(channel, data),
    },
    isSubtaskActive: () => false,
    safePublish: () => {},
    now: () => new Date().toISOString(),
    currentGroup: () => ({ classifierConfig: { sources: [{ roleId: 'reviewer' }] } }),
  } as unknown as Parameters<typeof finalizeLocalTier1PlansAfterWakeup>[0];
  const finish = (runId?: string) =>
    finalizeLocalTier1PlansAfterWakeup(
      ctx,
      channel as Parameters<typeof finalizeLocalTier1PlansAfterWakeup>[1],
      '完成',
      runId ? { planId: 'plan', runId } : undefined,
    );
  assert.equal(finish(), false);
  assert.equal(finish('old'), false);
  assert.equal(subtask.status, 'awaiting_review');
  assert.equal(channel.activePlanId, 'plan');
  assert.equal(finish('run'), true);
  assert.equal(subtask.status, 'merged');
  assert.equal(channel.activePlanId, null);
  assert.equal(finish('run'), false);
});

it('cancelling a deferred handoff never consumes the next real user turn', async () => {
  let reads = 0;
  const channel = {
    id: 'ch',
    type: 'planner',
    workspaceId: 'ws',
    plannerAgentId: 'lead',
    defaultRoleId: null as string | null,
  };
  let notify = () => {};
  const ctx = {
    isDisposed: () => false,
    isStoreOpen: () => true,
    channelsRepo: { findById: () => channel },
    workspacesRepo: {
      findById: () => {
        reads++;
        return null;
      },
    },
    notifyChannelTurnIdleIfReady: () => notify(),
  } as unknown as ConstructorParameters<typeof WakeupChannelCoordinator>[0];
  const coordinator = new WakeupChannelCoordinator(ctx, new Map(), 5);
  for (const userTurn of [false, true]) {
    const idle = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('handoff never settled')), 2000);
      notify = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    channel.defaultRoleId = 'lead';
    const input = { plannerChannelId: 'ch', trigger: 'user_message' as const };
    coordinator.enqueueWakeup({ ...input, handoffOnly: true, orchestratorReadOnly: true });
    assert.equal(coordinator.hasBusyTurnOrQueue('ch'), true);
    channel.defaultRoleId = null;
    if (userTurn) coordinator.enqueueWakeup(input);
    await idle;
    assert.equal(coordinator.hasBusyTurnOrQueue('ch'), false);
    assert.equal(reads, userTurn ? 1 : 0);
  }
});
