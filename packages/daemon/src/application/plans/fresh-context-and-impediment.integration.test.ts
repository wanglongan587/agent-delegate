import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  InspectSubtaskOutputSchema as InspOut,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { createTempGitRepo, waitForCondition } from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { initializeStateRoot } from '../../config/index.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import type { DriverRunCompletion as Done, DriverRunService } from '../runs/index.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { buildSubtaskSessionId } from './dag-orchestrator-types.js';
import { PlanService } from './plan-service.js';

type Req = {
  runId: string;
  sessionId: string;
  prompt: string;
  cwd?: string;
  resumeNativeSessionId?: string;
};

describe('PR-1B Fresh-Context, Pause-Timeout, Impediment, Stale-Recovery & Logs', () => {
  it('verifies fresh-context, log pagination, pause-timeout, impediment & stale recovery', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-pr1b-'));
    const repoPath = createTempGitRepo(tmp, 'r');
    const { paths } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const r = store.repos;
    const eventBus = new EventBus({ eventsLog: r.eventsLog, isStoreOpen: () => store.isOpen });
    const wm = new WorktreeManager({ statePaths: paths });
    const started: Req[] = [];
    const disposed: string[] = [];
    const waiters = new Map<string, (c: Done) => void>();
    let seq = 0;
    let stFAttempt = 0;
    const ts = '2026-01-01T00:00:00Z';
    const settle = (req: Req, res: Partial<Done> = {}) => {
      const w = waiters.get(req.runId);
      waiters.delete(req.runId);
      w?.({
        adapterId: 'claude-code',
        processRunId: null,
        logPath: null,
        stderrPath: null,
        startedAt: ts,
        finishedAt: ts,
        failureReason: null,
        error: null,
        policyFailureKind: null,
        events: [],
        text: '',
        nativeSessionId: `n_${req.runId}`,
        status: 'completed',
        ...res,
        runId: req.runId,
        sessionId: req.sessionId,
      });
    };
    const driverRunService = {
      create: async (raw: Req) => {
        const req = { ...raw, runId: `r_${++seq}` };
        started.push(req);
        setTimeout(() => {
          if (req.sessionId.startsWith('pln_')) {
            const p: Partial<Done> =
              req.resumeNativeSessionId === 'stale'
                ? { status: 'failed', failureReason: 'error', error: 'stale' }
                : { text: `p_${req.runId}`, nativeSessionId: `np_${req.runId}` };
            return settle(req, p);
          }
          if (req.prompt.includes('TSub')) return;
          if (req.prompt.includes('ISub')) {
            const s = sess('executor', {
              sessionId: req.sessionId,
              runId: req.runId,
              subtaskId: 'si',
            });
            const imp = {
              kind: 'missing_requirement' as const,
              reason: 'Need',
              blockedPaths: ['a.ts'],
              needsHumanDecision: true,
            };
            void handlers.reportSubtaskImpediment!(imp, s).then(() => settle(req, { text: 'ok' }));
            return;
          }
          if (++stFAttempt === 1) fs.writeFileSync(path.join(req.cwd!, 'README.md'), '# U\n');
          settle(req, { text: `a_${stFAttempt}`, nativeSessionId: `n_${stFAttempt}` });
        }, 5);
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          status: 'running',
        };
      },
      waitForRun: (id: string) => new Promise<Done>((res) => waiters.set(id, res)),
      abort: async (id: string) => {
        const req = started.find((x) => x.runId === id);
        if (req) settle(req, { status: 'aborted', failureReason: 'aborted', error: 'aborted' });
      },
      disposeSession: async (id: string) => {
        disposed.push(id);
      },
    } as unknown as DriverRunService;
    const deps = {
      store,
      localFs: nodeLocalFs,
      workspacesRepo: r.workspaces,
      rosterAgentsRepo: r.rosterAgents,
      skillsIndexRepo: r.skillsIndex,
      channelsRepo: r.channels,
      messagesRepo: r.messages,
      roomAgentSessionsRepo: r.roomAgentSessions,
      executionPlansRepo: r.executionPlans,
      subtasksRepo: r.subtasks,
      subtaskRunsRepo: r.subtaskRuns,
      processRunsRepo: r.processRuns,
      permissionRequestsRepo: r.permissionRequests,
      eventBus,
      driverRunService,
      mounter: { captureWorkspaceBaseline: () => Promise.reject(new Error('boom')) } as never,
      worktreeManager: wm,
      verifyCommandRunner: defaultVerifyCommandRunner,
      statePaths: paths,
      wakeupDebounceMs: 10,
      runTimeoutMs: 120,
    };
    const orchestrator = new DagOrchestrator(deps);
    const handlers = createPlannerMcpToolHandlers({ ...deps, orchestrator });
    const adapterId = 'claude-code' as const;
    const workspaceId = r.workspaces.create({ id: 'w', name: 'R', kind: 'git', repoPath }).id;
    const agentId = r.rosterAgents.create({
      id: 'a',
      displayName: 'P',
      adapterId,
      canDelegate: true,
    }).id;
    const ch = r.channels.create({
      id: 'c',
      workspaceId,
      type: 'planner',
      title: 'P',
      plannerAgentId: agentId,
    }) as PlannerChannel;
    const sess = (
      role: 'planner' | 'executor',
      ex: Partial<ActiveMcpSessionPort> = {},
    ): ActiveMcpSessionPort => ({
      sessionId: `${role}_s`,
      runId: 'r_1',
      adapterId,
      token: 't',
      processRunId: null,
      workspaceId,
      channelId: role === 'planner' ? ch.id : null,
      subtaskId: null,
      agentId,
      mcpSessionRole: role,
      abortController: new AbortController(),
      ...ex,
    });
    const until = (fn: () => boolean) => waitForCondition(fn, 15_000);
    const statCalls: boolean[] = [];
    const origDiff = wm.getSubtaskDiff.bind(wm);
    wm.getSubtaskDiff = async (i) => (statCalls.push(Boolean(i.statOnly)), origDiff(i));
    try {
      const pid = r.executionPlans.create({
        id: 'p',
        workspaceId,
        plannerChannelId: ch.id,
        plannerAgentId: agentId,
        title: 'P',
        summary: 'P',
        status: 'awaiting_approval',
      }).id;
      r.channels.update(ch.id, { activePlanId: pid });
      const sub = (id: string, prompt: string, vCmd?: string, st: 'pending' | 'ready' = 'ready') =>
        r.subtasks.create({
          id,
          planId: pid,
          title: id,
          prompt,
          assigneeRosterId: agentId,
          allowPaths: ['README.md'],
          status: st,
          ...(vCmd ? { verifyCommand: vCmd } : {}),
        });
      const vjs =
        "process.stdout.write('out-1\\n');process.stderr.write('sig-fail\\n');process.exit(2)";
      const stF = sub('sf', 'Update README.md', `node -e "${vjs}"`, 'pending');
      await new PlanService({ ...deps, orchestrator }).approvePlan(pid);
      await until(() => r.subtasks.findById(stF.id)?.status === 'awaiting_review');
      const pln = sess('planner');
      const inspQ = { subtaskId: stF.id, includeDiff: false, logTailLines: 1, logOffsetLines: 0 };
      const insp = InspOut.parse(await handlers.inspectSubtask(inspQ, pln));
      assert.ok(insp.logPath && fs.existsSync(insp.logPath));
      assert.ok(insp.logTotalLines === 2 && insp.logHasMore);
      assert.deepEqual(insp.logTail, ['out-1']);
      const rev = {
        subtaskId: stF.id,
        verdict: 'request_changes' as const,
        feedback: 'Address sig-fail',
      };
      await handlers.reviewSubtask(rev, pln);
      await until(
        () => stFAttempt === 2 && r.subtasks.findById(stF.id)?.status === 'awaiting_review',
      );
      assert.ok(disposed.includes(buildSubtaskSessionId(stF)) && statCalls.includes(true));
      const req2 = started.filter((x) => !x.sessionId.startsWith('pln_'))[1]!;
      assert.equal(req2.resumeNativeSessionId, undefined);
      assert.match(
        req2.prompt,
        /Current Diff Stat[\s\S]*README\.md[\s\S]*Failure Signature[\s\S]*sig-fail[\s\S]*Address sig-fail/,
      );
      // awaiting_review 可能仍有 subtask_finished 唤醒在排队或执行，先等它写回会话。
      await until(() => !orchestrator.isChannelBusy(ch.id));
      const msg = r.messages.create({ channelId: ch.id, senderType: 'user', content: 'Hi' });
      r.roomAgentSessions.upsert({
        channelId: ch.id,
        rosterAgentId: agentId,
        cliSessionId: 'stale',
        lastSeenMsgId: msg.id,
      });
      const offsets: number[] = [];
      const origList = r.messages.listAfterId.bind(r.messages);
      r.messages.listAfterId = (cid, afterId, lim, o) => (
        offsets.push(afterId),
        origList(cid, afterId, lim, o)
      );
      const beforeWakeup = started.length;
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        planId: pid,
        trigger: 'user_message',
        note: 'n2',
        immediate: true,
      });
      await until(() => !orchestrator.isChannelBusy(ch.id));
      const attempts = started.slice(beforeWakeup).filter((x) => x.sessionId.startsWith('pln_'));
      assert.deepEqual(
        attempts.map((x) => x.resumeNativeSessionId),
        ['stale', undefined],
      );
      assert.ok(offsets.length > 0 && offsets.every((offset) => offset >= msg.id));
      assert.match(attempts[1]!.prompt, /Compact Plan State Snapshot/);
      sub('st', 'TSub');
      await orchestrator.scheduleReadySubtasks(pid);
      await until(() => started.some((x) => x.prompt.includes('TSub')));
      const runId = started.find((x) => x.prompt.includes('TSub'))!.runId;
      const pub = (t: 'run.awaiting_permission' | 'run.running') =>
        eventBus.publish({
          event_type: t,
          workspace_id: workspaceId,
          channel_id: ch.id,
          run_id: runId,
          payload: { runId },
        });
      pub('run.awaiting_permission');
      await new Promise((res) => setTimeout(res, 180));
      assert.equal(r.subtasks.findById('st')?.status, 'running');
      pub('run.running');
      await until(() => r.subtasks.findById('st')?.status === 'failed');
      assert.equal(r.subtaskRuns.listBySubtask('st')[0]?.status, 'timed_out');
      sub('si', 'ISub');
      await orchestrator.scheduleReadySubtasks(pid);
      await until(() => r.subtasks.findById('si')?.status === 'blocked_escalated');
      assert.equal(r.subtaskRuns.listBySubtask('si')[0]?.status, 'aborted');
      assert.equal(r.permissionRequests.list({ status: 'pending', subtaskId: 'si' }).length, 1);
      r.executionPlans.update(pid, { integrationWorktreePath: null });
      sub('sb', 'L');
      r.subtasks.update('sb', { cliSessionId: 'stale_c', latestReviewFeedback: 'fix' });
      const baseR0 = { id: 'sbr0', subtaskId: 'sb', attemptNumber: 1, adapterId };
      r.subtaskRuns.create({ ...baseR0, status: 'completed', startedAt: ts, finishedAt: ts });
      await orchestrator.scheduleReadySubtasks(pid);
      await until(() => r.subtasks.findById('sb')?.status === 'failed');
      assert.equal(r.subtasks.findById('sb')?.cliSessionId, null);
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
