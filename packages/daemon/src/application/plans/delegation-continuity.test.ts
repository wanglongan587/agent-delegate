import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TaskRoutingReceiptSchema,
  type Message,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore, DEFAULT_MIGRATIONS } from '../../adapters/sqlite/index.js';
import { SqliteDelegationLedger } from '../../adapters/sqlite/repositories/delegation.js';
import type { DelegationStep } from '../../ports/delegation.js';
import type {
  DagOrchestratorContext,
  DirectSpecialistTurnInput,
  WakeupChannelState,
} from './dag-orchestrator-types.js';
import {
  acknowledgeRecovery,
  recoverAfterDiagnosis,
  recoverDelegations,
} from './delegation-recovery.js';
import { changeDigest, missingDesign } from './delegation-record.js';
import { prepareLead, settleLead, hasWorkers } from './lead-handoff.js';
import { reviewEvidence } from './review-evidence.js';
import { independentReview, pendingReview } from './independent-review.js';
import { assessReview, repairReview, repairScope } from './review-repair.js';
import { taskMessagesFor, materials } from './task-context.js';
import {
  checkedCompletion,
  claimDirectStep,
  preserveFailure,
  handoffRequest,
  testRequest,
} from './delegation-handoff.js';
import { scheduleChecks, specialistFailure, stopPendingCheck } from './specialist-continuation.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import type { DriverRunCompletion } from '../runs/index.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ad-continuity-'));
  const dbPath = path.join(dir, 'state.sqlite');
  let store = new SqliteStore({ dbPath, migrations: DEFAULT_MIGRATIONS.slice(0, -1) });
  t.after(() => {
    if (store.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const ws = store.repos.workspaces.create({ id: 'ws', name: '工作区', repoPath: dir });
  const exec = store.repos.rosterAgents.create({
    id: 'worker',
    displayName: '执行',
    adapterId: 'pi',
    model: 'small',
  });
  const lead = store.repos.rosterAgents.create({
    id: 'lead',
    displayName: '审核',
    adapterId: 'codex',
    model: 'large',
    canDelegate: true,
  });
  const ch = store.repos.channels.create({
    id: 'ch',
    type: 'planner',
    title: '持续任务',
    workspaceId: ws.id,
    plannerAgentId: lead.id,
    isolationMode: 'local',
  }) as PlannerChannel;
  const original = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'user',
    senderAgentId: null,
    content: '保留原来的参数',
    metadata: {},
  });
  store.close();
  store = new SqliteStore({ dbPath });
  const group = {
    id: 'team',
    revision: 1,
    mainPlannerRoleId: lead.id,
    fallbackPlannerRoleIds: [],
    classifierConfig: {
      sources: [exec, lead].map((a) => ({ roleId: a.id, adapterId: a.adapterId, model: a.model })),
    },
    rules: [
      { id: 'team_execute', enabled: true, targetRoleIds: [exec.id] },
      { id: 'team_review', enabled: true, targetRoleIds: [lead.id] },
    ],
  };
  const files = [{ path: 'main.ts', status: 'modified' as const, added: 2, removed: 1 }];
  writeFileSync(path.join(dir, 'main.ts'), 'v1');
  const digest = changeDigest(nodeLocalFs, dir, files);
  const receipt = TaskRoutingReceiptSchema.parse({
    taskMessageId: original.id,
    routingGroupId: group.id,
    routingRevision: group.revision,
    executionMode: 'direct_specialist',
    tier: 'L1',
    selectedRoleId: exec.id,
    selectedAdapterId: exec.adapterId,
    selectedRoleName: exec.displayName,
    selectedModel: exec.model,
    reviewState: 'pending',
    readOnly: false,
    changeDigest: digest,
  });
  const step: DelegationStep = {
    slot: 'channel:ch',
    attempt: 'a1',
    workspaceId: ws.id,
    channelId: ch.id,
    cwd: dir,
    revision: 1,
    phase: 'writing',
    driverRunId: 'run',
    processId: 'proc',
    receipt,
    files,
    digest,
  };
  const queue: DirectSpecialistTurnInput[] = [];
  const ledger = new SqliteDelegationLedger(store);
  const ctx = {
    store,
    ledger,
    now: () => new Date().toISOString(),
    isDisposed: () => false,
    isStoreOpen: () => store.isOpen,
    safePublish: () => {},
    localFs: nodeLocalFs,
    channelsRepo: store.repos.channels,
    messagesRepo: store.repos.messages,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    currentGroup: () => group,
    activeSubtasks: new Map(),
    processAlive: () => false,
    processRunsRepo: { findById: () => ({ pid: 37120 }) },
    driverRunService: { getActiveRunsForChannel: () => [] },
    getLastTurnChangedFiles: () => async () => files,
    enqueueDirectSpecialistTurn: (r: DirectSpecialistTurnInput) => queue.push(r),
    isPlannerCompatibleAdapter: () => true,
  } as unknown as DagOrchestratorContext;
  return { dir, store, dbPath, group, ctx, ch, receipt, step, files, ledger, queue, lead };
}

it('upgrades a real database, persists a pending lead and rejects stale writers after reopening', (t) => {
  const { ctx, store, dbPath, step, ledger, ch, lead } = fixture(t);
  const pendingLead = prepareLead(
    ctx,
    ch,
    { plannerAgentId: lead.id, defaultRoleId: lead.id },
    true,
  );
  assert.equal(pendingLead?.timing, 'after_step');
  store.repos.channels.update(ch.id, { pendingLead });
  assert.ok(ledger.start(step));
  assert.equal(ledger.start(step), false);
  const stale = { ...step };
  assert.ok(ledger.advance(step, { phase: 'interrupted' }));
  store.close();
  const reopened = new SqliteStore({ dbPath });
  try {
    const channel = reopened.repos.channels.findById(ch.id) as PlannerChannel;
    assert.deepEqual(channel.pendingLead, pendingLead);
    assert.ok(channel.recoveryHold);
    const next = new SqliteDelegationLedger(reopened);
    assert.equal(next.finish(stale), false);
    assert.equal(next.advance(stale, { phase: 'verified' }), false);
    assert.ok(next.finish(step));
    assert.equal(next.previous(ch.id, step.slot, step.attempt)?.phase, 'interrupted');
    assert.equal(
      (reopened.repos.channels.findById(ch.id) as PlannerChannel).recoveryHold,
      undefined,
    );
  } finally {
    reopened.close();
  }
});
it('finds an original task beyond 500 unrelated messages and reports a missing image explicitly', (t) => {
  const { store, ctx, ch, receipt } = fixture(t);
  store.withTransaction(() => {
    for (let i = 0; i < 510; i++)
      store.repos.messages.create({
        channelId: ch.id,
        content: '无关',
        senderType: 'user',
        senderAgentId: null,
        metadata: {},
      });
  });
  const task = taskMessagesFor(ctx.messagesRepo, ch.id, receipt.taskMessageId!);
  assert.deepEqual(
    task.map((m) => m.content),
    ['保留原来的参数'],
  );
  assert.match(
    materials([{ metadata: { attachments: [{ id: 'i', name: '设计.png' }] } } as Message], []),
    /附件缺失.*设计.png/,
  );
});
it('retains files on consecutive restarts and resumes exactly one pending check without another writer', async (t) => {
  const { ctx, ledger, step, queue, ch } = fixture(t);
  ledger.start(step);
  await recoverDelegations(ctx, new Set());
  await recoverDelegations(ctx, new Set());
  assert.equal(ledger.list().length, 0);
  const history = ctx.messagesRepo.listByChannel(ch.id);
  assert.equal(history.length, 2);
  assert.equal(pendingReview(history, ch.id)?.metadata.runId, 'run');
  assert.equal(queue.length, 0);
});
it('blocks a live process, a rebound role or a same-size edit without losing the task', async (t) => {
  for (const cause of ['pid', 'role', 'edit']) {
    const { ctx, ledger, step, ch, dir, group } = fixture(t);
    ledger.start(step);
    if (cause === 'pid') Object.assign(ctx, { processAlive: () => true });
    if (cause === 'role') group.revision++;
    if (cause === 'edit') writeFileSync(path.join(dir, 'main.ts'), 'v2');
    await recoverDelegations(ctx, new Set());
    await recoverDelegations(ctx, new Set());
    assert.equal(ledger.list()[0]?.phase, 'blocked');
    assert.equal(ctx.messagesRepo.listByChannel(ch.id).length, 2);
    if (cause === 'pid') assert.throws(() => acknowledgeRecovery(ctx, ch), /进程/);
    Object.assign(ctx, { processAlive: () => false });
    acknowledgeRecovery(ctx, ch);
    assert.deepEqual(ledger.list(), []);
  }
});
it('records a separate verification PID and aborts a command after losing the checkpoint', async (t) => {
  const { dir } = fixture(t);
  let pid = 0;
  const result = await defaultVerifyCommandRunner.runVerifyCommandProcess({
    command: 'node -e "setTimeout(()=>{},2000)"',
    cwd: dir,
    timeoutMs: 6000,
    onVerifySpawn: (id) => {
      pid = id;
      return false;
    },
  });
  assert.ok(pid > 0 && pid !== process.pid);
  assert.notEqual(result.exitCode, 0);
});
it('never replays an already launched check on a missing exit receipt', async (t) => {
  const { ctx, step, ledger } = fixture(t);
  ledger.start({ ...step, phase: 'verifying', verifyPid: 1224 });
  await recoverDelegations(ctx, new Set());
  assert.match(ledger.list()[0]?.reason ?? '', /缺少退出回执/);
});
it('cannot acknowledge a live verification subprocess after the writer has exited', (t) => {
  const { ctx, ledger, step, ch } = fixture(t);
  const check = { ...step, verifyPid: 34001, phase: 'interrupted' as const };
  ledger.start(check);
  Object.assign(ctx, { processAlive: (pid: number) => pid === check.verifyPid });
  assert.throws(() => acknowledgeRecovery(ctx, ch), /进程/);
  assert.equal(ledger.list().length, 1);
});
it('rejects self review and an approval without required test evidence', (t) => {
  const { ctx, store, ch, receipt, files, dir, lead } = fixture(t);
  const source = { ...receipt, requiresTests: true, verification: 'unknown' as const };
  const output = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: 'worker',
    content: '实现',
    metadata: { runId: 'run', changedFiles: files, routingReceipt: source },
  });
  const review = { ...source, reviewedRunId: 'run', isVerificationTurn: true, readOnly: true };
  assert.equal(assessReview(ctx, review, [output], 'REVIEW: APPROVED', dir).reviewState, 'pending');
  const independent = {
    ...review,
    selectedRoleId: lead.id,
    selectedAdapterId: lead.adapterId,
    selectedModel: lead.model,
  };
  assert.equal(
    assessReview(ctx, independent, [output], 'REVIEW: APPROVED', dir).reviewState,
    'pending',
  );
});
it('does not promote a known failed test or restart a review stopped by the user', (t) => {
  const { ctx, store, ch, receipt, files, dir, lead } = fixture(t);
  const output = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: 'worker',
    content: '实现',
    metadata: {
      runId: 'run',
      changedFiles: files,
      routingReceipt: { ...receipt, verification: 'failed' },
    },
  });
  const review = {
    ...receipt,
    reviewedRunId: 'run',
    isVerificationTurn: true,
    readOnly: true,
    selectedRoleId: lead.id,
    selectedAdapterId: lead.adapterId,
    selectedModel: lead.model,
  };
  assert.equal(assessReview(ctx, review, [output], 'REVIEW: APPROVED', dir).reviewState, 'pending');
  assert.equal(pendingReview([output], ch.id), output);
  stopPendingCheck(ctx, { channel: ch, agent: lead, routingReceipt: review });
  assert.equal(pendingReview(store.repos.messages.listByChannel(ch.id), ch.id), undefined);
});
function interruption(events: unknown[] = []) {
  return {
    runId: 'run',
    status: 'failed',
    failureReason: 'rate_limited',
    processRunId: 'proc',
    events,
  } as unknown as DriverRunCompletion;
}
function backupFixture(t: TestContext) {
  const env = fixture(t);
  const { store, group, step, lead } = env;
  const backup = store.repos.rosterAgents.create({
    id: 'backup',
    displayName: '开发备选',
    adapterId: 'opencode',
    model: 'test',
  });
  group.classifierConfig.sources.push({
    roleId: backup.id,
    adapterId: backup.adapterId,
    model: backup.model,
  });
  group.rules[0]!.targetRoleIds.push(backup.id);
  group.rules.push(
    { id: 'team_design', enabled: true, targetRoleIds: [lead.id] },
    { id: 'team_test', enabled: true, targetRoleIds: [backup.id] },
  );
  step.receipt.matchedRuleId = 'team_execute';
  return { ...env, backup };
}
it('continues a limited attempt using the same duty with a matching checkpoint only', async (t) => {
  for (const cause of ['early', 'late', 'cancel', 'live', 'changed', 'exhausted']) {
    const { ctx, step, ledger, dir, backup, ch, group } = backupFixture(t);
    if (cause === 'early') Object.assign(ctx, { getLastTurnChangedFiles: () => async () => [] });
    if (cause === 'live') Object.assign(ctx, { processAlive: () => true });
    if (cause === 'exhausted') group.rules[0]!.targetRoleIds.pop();
    ledger.start(step);
    const next = await preserveFailure(ctx, step, interruption(), () => cause === 'cancel');
    if (['cancel', 'live', 'exhausted'].includes(cause)) {
      assert.equal(next, undefined);
      assert.equal(ledger.list().length, 1);
      continue;
    }
    assert.ok(next);
    if (cause === 'changed') writeFileSync(path.join(dir, 'main.ts'), 'v2');
    const req = handoffRequest(ctx, { channel: ch, agent: backup }, [], step, next);
    if (cause === 'changed') {
      assert.equal(req, undefined);
      continue;
    }
    assert.equal(req?.agent.id, backup.id);
    assert.equal(req?.handoffFiles?.length, cause === 'early' ? 0 : 1);
    assert.equal(req?.routingReceipt?.handoffRunId, 'run');
    assert.equal(ledger.list()[0]?.attempt, step.attempt);
    Object.assign(ctx, { idGenerator: () => 'a2' });
    const replacement = claimDirectStep(ctx, req!, dir, req?.routingReceipt);
    assert.equal(ledger.list()[0]?.attempt, replacement?.attempt);
    assert.throws(() => claimDirectStep(ctx, req!, dir, req?.routingReceipt), /接手/);
    assert.equal(ledger.previous(ch.id, step.slot, step.attempt)?.phase, 'interrupted');
  }
});
it('isolates uncertain remote effects, dispatches only a read-only diagnosis and never replays', async (t) => {
  const { ctx, step, ledger, queue, lead } = backupFixture(t);
  ledger.start(step);
  const event = {
    type: 'tool_call_started',
    category: 'bash',
    toolCallId: 'request-7',
    toolName: 'shell',
    input: { command: 'gh pr create --body private' },
  };
  const nominal = { ...interruption([event]), status: 'completed' as const };
  assert.equal(checkedCompletion(step, nominal).status, 'failed');
  const receipt = {
    type: 'tool_call_finished',
    category: 'bash',
    toolCallId: event.toolCallId,
    output: { success: true, receiptId: 'ok' },
    isError: false,
  };
  assert.equal(
    checkedCompletion(step, { ...interruption([event, receipt]), status: 'completed' }).status,
    'completed',
  );
  assert.equal(
    await preserveFailure(ctx, step, checkedCompletion(step, nominal), () => false),
    undefined,
  );
  await recoverDelegations(ctx, new Set());
  assert.equal(queue.length, 1);
  assert.equal(queue[0]?.readOnlyOverride, true);
  assert.equal(queue[0]?.agent.id, lead.id);
  assert.equal(queue[0]?.routingReceipt?.diagnosisOf, 'run');
  assert.match(queue[0]?.overridePrompt ?? '', /request-7/);
  assert.doesNotMatch(queue[0]?.overridePrompt ?? '', /private/);
  assert.equal(ledger.list()[0]?.phase, 'blocked');
});
it('only accepts a successful tool receipt from the same run and native session after diagnosis', async (t) => {
  for (const condition of ['wrong-session', 'wrong-channel', 'unproven', 'proven']) {
    const { ctx, step, ledger, store, ch, queue } = backupFixture(t);
    ledger.start({ ...step, phase: 'blocked', awaitingReceipt: true, unresolvedCalls: ['call'] });
    for (const started of [true, false]) {
      const type = started ? 'tool_call_started' : 'tool_call_finished';
      store.repos.eventsLog.append({
        event_type: 'agent.' + type,
        channel_id: !started && condition === 'wrong-channel' ? 'other' : ch.id,
        workspace_id: step.workspaceId,
        run_id: step.driverRunId,
        payload: {
          type,
          runId: step.driverRunId,
          toolCallId: 'call',
          category: 'mcp',
          toolName: 'publish',
          sessionId: !started && condition === 'wrong-session' ? 'elsewhere' : 'one',
          timestamp: ctx.now(),
          rawPointer: { filePath: 'log', byteOffset: 0, byteLength: 1 },
          isError: false,
          output:
            condition === 'unproven' ? 'probably fine' : { success: true, receiptId: 'receipt-7' },
        },
      });
    }
    await recoverAfterDiagnosis(ctx, ch, 'run');
    await recoverAfterDiagnosis(ctx, ch, 'run');
    assert.equal(queue.length, condition === 'proven' ? 1 : 0);
    if (condition === 'proven') assert.equal(queue[0]?.routingReceipt?.reviewedRunId, 'run');
    await recoverDelegations(ctx, new Set());
    assert.equal(ledger.list().length, condition === 'proven' ? 0 : 1);
    assert.equal(ctx.messagesRepo.listByChannel(ch.id).length, condition === 'proven' ? 2 : 1);
    if (condition === 'proven')
      assert.deepEqual(ledger.previous(ch.id, step.slot, step.attempt)?.confirmedCalls, ['call']);
  }
});
it('routes required tests before review, excludes all writers and retries only another authorized reviewer', async (t) => {
  const { ctx, ch, lead, group, backup, store, receipt, files } = backupFixture(t);
  const output = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: 'worker',
    metadata: {
      routingReceipt: { ...receipt, requiresTests: true },
      runId: 'run',
      changedFiles: files,
    },
    content: '实现',
  });
  const state = { pendingDirectTurns: [] } as unknown as WakeupChannelState;
  const testRun = testRequest(ctx, ch, output, []);
  assert.equal(testRun?.agent.id, backup.id);
  assert.equal(testRun?.routingReceipt.testOf, 'run');
  const tested = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: backup.id,
    metadata: {
      routingReceipt: { ...testRun!.routingReceipt, verification: 'passed' },
      runId: 'tests',
      changedFiles: files,
    },
    content: '已测试',
  });
  group.rules[1]!.targetRoleIds.unshift('worker', backup.id);
  scheduleChecks(ctx, testRun!, state, ch, tested, [output], true);
  const review = state.pendingDirectTurns.shift()!;
  assert.equal(review.agent.id, lead.id);
  const second = store.repos.rosterAgents.create({
    id: 'checker',
    displayName: '复核备选',
    adapterId: 'codex',
    model: 'large-2',
  });
  group.classifierConfig.sources.push({
    roleId: second.id,
    adapterId: second.adapterId,
    model: second.model,
  });
  group.rules[1]!.targetRoleIds.push(second.id);
  await specialistFailure(
    ctx,
    review,
    state,
    undefined,
    interruption(),
    [output, tested],
    () => false,
  );
  assert.equal(state.pendingDirectTurns[0]?.agent.id, second.id);
  assert.equal(state.pendingDirectTurns[0]?.readOnlyOverride, true);
});
it('does not replay verified work and only starts an unlaunched check for an automatically paused plan', async (t) => {
  for (const verified of [true, false]) {
    const { ctx, step, ledger } = fixture(t);
    const plan = {
      id: 'p',
      workspaceId: 'ws',
      plannerChannelId: 'ch',
      status: 'paused',
      summary: 'multi',
    };
    const task = {
      id: 'st',
      planId: 'p',
      status: 'paused',
      assigneeRosterId: 'worker',
      verifyCommand: 'pnpm test',
      allowPaths: ['main.ts'],
    };
    const run = { id: 'a1', status: 'aborted' };
    let checks = 0,
      wakes = 0;
    Object.assign(ctx, {
      executionPlansRepo: {
        findById: () => plan,
        update: (_: string, p: object) => Object.assign(plan, p),
      },
      subtasksRepo: {
        findById: () => task,
        update: (_: string, p: object) => Object.assign(task, p),
      },
      subtaskRunsRepo: {
        listBySubtask: () => [run],
        update: (_: string, p: object) => Object.assign(run, p),
      },
      runVerifyCommand: async (cmd: string) => {
        assert.equal(cmd, task.verifyCommand);
        checks++;
        return { exitCode: 0 };
      },
      enqueueWakeup: () => wakes++,
    });
    ledger.start({
      ...step,
      phase: verified ? 'verified' : 'verify_ready',
      exitCode: verified ? 0 : null,
      planId: 'p',
      subtaskId: 'st',
      verifyCommand: task.verifyCommand,
    });
    await recoverDelegations(ctx, new Set(['p']));
    await recoverDelegations(ctx, new Set());
    assert.equal(checks, verified ? 0 : 1);
    assert.equal(wakes, 1);
    assert.equal(task.status, 'awaiting_review');
    assert.equal(plan.status, 'running');
    assert.equal(run.status, 'completed');
  }
});
it('handles worker boundaries, refuses an obsolete lead and retains pending notes', (t) => {
  const { ctx, ch, group, lead, store } = fixture(t);
  const request = { plannerAgentId: lead.id, defaultRoleId: lead.id, handoff: 'now' as const };
  const pendingLead = prepareLead(ctx, ch, request, true);
  assert.equal(pendingLead?.timing, 'now');
  Object.assign(ctx, { executionPlansRepo: { findById: () => ({ plannerChannelId: 'ch' }) } });
  assert.equal(hasWorkers(ctx, new Map([['x', { planId: 'p' }]]) as never, ch.id), true);
  const state = {
    pendingNotes: ['边界'],
    pendingTriggers: new Set(),
  } as unknown as WakeupChannelState;
  const channel = { ...ch, pendingLead };
  group.revision++;
  assert.equal(settleLead(ctx, channel, state), false);
  group.revision--;
  assert.equal(settleLead(ctx, channel, state), true);
  assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).defaultRoleId, lead.id);
  assert.equal(state.pendingNotes[0], '边界');
  assert.equal(state.orchestratorReadOnly, true);
  assert.equal(state.pendingTriggers.size, 1);
});
it('recovers a persisted rejection, limits repair to the original files and stops on repeated evidence', async (t) => {
  const { ctx, store, ch, receipt, lead, files, dir, queue } = fixture(t);
  const output = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: 'worker',
    content: '实现',
    metadata: { runId: 'run', routingReceipt: receipt, changedFiles: files },
  });
  const review = {
    ...receipt,
    selectedRoleId: lead.id,
    selectedAdapterId: lead.adapterId,
    selectedModel: lead.model,
    isVerificationTurn: true,
    readOnly: true,
    reviewedRunId: 'run',
  };
  const history = ctx.messagesRepo.listByChannel(ch.id);
  const feedback = '缺少空值分支\nREVIEW: CHANGES_REQUESTED';
  const verdict = assessReview(ctx, review, history, feedback, dir);
  assert.equal(assessReview(ctx, review, history, '超时', dir).reviewState, 'pending');
  assert.ok(assessReview(ctx, review, history, 'REVIEW: CHANGES_REQUESTED', dir).waitingReason);
  const rejection = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: lead.id,
    content: feedback,
    metadata: { routingReceipt: verdict },
  });
  await recoverDelegations(ctx, new Set());
  assert.equal(queue.length, 1);
  assert.equal(queue[0]?.routingReceipt?.repairAttempt, 1);
  assert.deepEqual(repairScope(ctx, queue[0]!, history, dir), ['main.ts']);
  assert.ok(assessReview(ctx, review, [...history, rejection], feedback, dir).waitingReason);
  const done = {
    ...output,
    id: rejection.id + 1,
    metadata: { routingReceipt: queue[0]!.routingReceipt },
  };
  assert.equal(repairReview(ctx, ch, [...history, rejection, done], rejection, dir), false);
  assert.throws(() => repairScope(ctx, queue[0]!, [...history, done], dir), /已处理/);
  writeFileSync(path.join(dir, 'main.ts'), 'v2');
  assert.equal(assessReview(ctx, review, history, 'REVIEW: APPROVED', dir).reviewState, 'pending');
  assert.equal(repairReview(ctx, ch, history, rejection, dir), false);
});

it('attaches only current, scoped review evidence and redacts test records', async (t) => {
  const { ctx, ch, receipt, files, store, dir } = fixture(t);
  const item = {
    kind: 'tool_call' as const,
    toolCallId: 'a',
    toolName: 'shell',
    category: 'bash' as const,
    summary: 'tests',
    command: 'node --test lookup.test.mjs',
    outputPreview: '6 passed token=hidden',
    isError: false,
  };
  const output = store.repos.messages.create({
    channelId: ch.id,
    senderType: 'agent',
    senderAgentId: 'worker',
    content: '实现',
    metadata: {
      runId: 'run',
      routingReceipt: receipt,
      changedFiles: files,
      timeline: [
        item,
        { ...item, command: 'node --test && cat .env', outputPreview: 'unrelated log' },
      ],
    },
  });
  const file = (filePath: string, content: string) => ({
    filePath,
    hunks: [{ header: '@@', lines: [{ kind: 'add', content }] }],
  });
  Object.assign(ctx, {
    reviewDiff: async () => ({
      workspaceId: 'ws',
      files: [file('main.ts', 'safe api_key=private'), file('misc.ts', 'unrelated')],
    }),
  });
  const evidence = (channelId = ch.id) =>
    reviewEvidence(
      ctx,
      'ws',
      channelId,
      dir,
      { ...receipt, reviewedRunId: 'run', isVerificationTurn: true },
      [output],
    );
  const text = await evidence();
  assert.match(text, /\+safe api_key=\[REDACTED\]/);
  assert.match(text, /6 passed/);
  const handoff = await reviewEvidence(
    ctx,
    'ws',
    ch.id,
    dir,
    { ...receipt, reviewedRunId: 'run' },
    [output],
    'handoff',
  );
  assert.match(handoff, /只读交接/);
  assert.match(handoff, /6 passed/);
  assert.doesNotMatch(handoff, /REVIEW: PENDING/);
  assert.doesNotMatch(text, /private|hidden|unrelated/);
  assert.equal(await evidence('other'), '');
  writeFileSync(path.join(dir, 'main.ts'), 'v2');
  assert.equal(await evidence(), '');
  const next = { ...receipt, repairOf: 'run', changeDigest: changeDigest(ctx.localFs, dir, files) };
  const repair = {
    ...output,
    id: output.id + 1,
    metadata: {
      ...output.metadata,
      routingReceipt: next,
      runId: 'repair',
      timeline: [
        {
          ...item,
          command: 'node --test && git status --short',
          outputPreview: '7 passed\nℹ duration_ms 72.5\n?? unrelated.txt',
        },
      ],
    },
  };
  const report = await reviewEvidence(ctx, 'ws', ch.id, dir, { ...next, reviewedRunId: 'repair' }, [
    output,
    repair,
  ]);
  assert.match(report, /返修前快照/);
  assert.match(report, /7 passed/);
  assert.match(report, /6 passed/);
  assert.doesNotMatch(report, /unrelated/);
});

it('blocks dependent writes until a visible design is available for the same task', (t) => {
  const { receipt, store, ch } = fixture(t);
  const route = { ...receipt, matchedRuleId: 'team_design', readOnly: true };
  const request = store.repos.messages.listByChannel(ch.id)[0]!;
  const user = { ...request, metadata: { routingReceipt: route } };
  const empty = {
    ...user,
    id: user.id + 1,
    senderType: 'agent' as const,
    metadata: { routingReceipt: route, toolOnlyTurn: true },
    content: '已完成 1 项工具操作。',
  };
  const answer = { ...empty, metadata: user.metadata, content: '方案 Cedar42' };
  assert.equal(missingDesign([user], ch.id, request.id), true);
  assert.equal(missingDesign([user, empty], ch.id, request.id), true);
  assert.equal(missingDesign([user, { ...empty, senderType: 'system' }], ch.id, request.id), true);
  assert.equal(
    missingDesign([user, empty, { ...answer, channelId: 'other' }], ch.id, request.id),
    true,
  );
  assert.equal(missingDesign([user, answer], ch.id, request.id), false);
});

it('checks the delivered design in a clean review without unrelated messages or internal notes', (t) => {
  const { store, ch, receipt, lead } = fixture(t);
  const request = store.repos.messages.listByChannel(ch.id)[0]!;
  const design = {
    ...request,
    id: request.id + 1,
    senderType: 'agent' as const,
    content: 'Fern73 isIntPercent(value) token=hidden',
    metadata: {
      thinking: 'private notes',
      routingReceipt: { ...receipt, matchedRuleId: 'team_design', readOnly: true },
    },
  };
  const unrelated = { ...design, id: design.id + 1, content: 'unrelated' };
  const output = {
    ...design,
    id: design.id + 10,
    metadata: { runId: 'implemented', routingReceipt: receipt },
    content: '实现完成',
  };
  const prompt = independentReview(
    ch,
    lead,
    output,
    request,
    [
      request,
      design,
      { ...unrelated, channelId: 'other' },
      { ...unrelated, metadata: { ...design.metadata, toolOnlyTurn: true } },
      {
        ...unrelated,
        metadata: {
          ...design.metadata,
          routingReceipt: { ...design.metadata.routingReceipt, taskMessageId: 700 },
        },
      },
      { ...unrelated, id: output.id + 1 },
      output,
    ],
    true,
  ).overridePrompt;
  assert.match(prompt, /Fern73 isIntPercent/);
  assert.doesNotMatch(prompt, /unrelated|hidden|private notes/);
});
