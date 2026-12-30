import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type AdapterId,
  DEFAULT_DRIVER_CAPABILITIES,
  type ExecutionPlan,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { cleanupDir, createTempGitRepo, makeTempDir } from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type { AgentDriver, DriverTurnRequest } from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { initializeStateRoot } from '../../config/index.js';
import { DriverRunService } from '../runs/index.js';
import {
  type ColdStartReviewInvocation,
  runAdversarialReviewGate,
} from './adversarial-review-gate.js';

const tempRoots: string[] = [];
const gitSync = (cwd: string, args: readonly string[]) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

function makeFakeDriver(
  adapterId: AdapterId,
  text: string,
): { driver: AgentDriver; requests: DriverTurnRequest[] } {
  const requests: DriverTurnRequest[] = [];
  const capabilities = DEFAULT_DRIVER_CAPABILITIES[adapterId];
  return {
    requests,
    driver: {
      adapterId,
      capabilities,
      probe: async () => ({
        adapterId,
        installed: true,
        executablePath: `/bin/${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities,
      }),
      startTurn(req) {
        requests.push(req);
        const b = {
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
        };
        const evs = [
          createCanonicalEvent({ ...b, type: 'turn_started', adapterId }),
          createCanonicalEvent({ ...b, type: 'text_delta', delta: text }),
          createCanonicalEvent({
            ...b,
            type: 'turn_completed',
            nativeSessionId: `nat_${adapterId}`,
          }),
        ];
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId,
          events: (async function* () {
            for (const e of evs) yield e;
          })(),
          result: Promise.resolve({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            status: 'completed',
            nativeSessionId: `nat_${adapterId}`,
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text,
            durationMs: 1,
            exitCode: 0,
          }),
          async abort() {},
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    },
  };
}

async function withEnv(prefix: string, fn: (env: ReturnType<typeof createEnv>) => Promise<void>) {
  const env = createEnv(prefix);
  try {
    await fn(env);
  } finally {
    await env.eventBus.close();
    env.store.close();
  }
}

function createEnv(prefix: string) {
  const root = fs.realpathSync.native(makeTempDir(prefix));
  tempRoots.push(root);
  const repoPath = createTempGitRepo(root, 'repo');
  const { paths, daemonToken } = initializeStateRoot(root);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const worktreeManager = new WorktreeManager({ statePaths: paths });
  const ws = store.repos.workspaces.create({ id: 'ws_adv', name: 'Adv WS', repoPath });
  const grp = store.repos.channels.create({
    id: 'ch_grp',
    workspaceId: ws.id,
    type: 'group',
    title: '# Group',
  });
  const plnCh = store.repos.channels.create({
    id: 'ch_pln',
    workspaceId: ws.id,
    type: 'planner',
    title: '# Planner',
  }) as PlannerChannel;
  const planner = store.repos.rosterAgents.create({
    id: 'ag_pln',
    displayName: 'Claude',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    canDelegate: true,
  });
  for (const [id, displayName, adapterId, model] of [
    ['ag_rev_1', 'Codex', 'codex', 'gpt-5.3-codex'],
    ['ag_rev_2', 'Gemini', 'opencode', 'magpie/antigravity/gemini-2.5-pro'],
    ['ag_rev_3', 'DeepSeek', 'pi', 'magpie/blue/volcengine/deepseek-v4.1-flash'],
  ] as const) {
    store.repos.rosterAgents.create({
      id,
      displayName,
      adapterId,
      model,
      permissionMode: 'readonly_review',
    });
  }
  const card = store.repos.requirementCards.create({
    id: 'rc_1',
    workspaceId: ws.id,
    sourceGroupRoomId: grp.id,
    sourceMessageIds: [1],
    title: 'Safe increment',
    backgroundGoal: 'Update src/app.ts',
    agreedDecisions: ['Keep export name value'],
    excludedScope: ['Do not touch package.json'],
    unresolved: [],
    relatedCodePaths: ['src/app.ts'],
    createdAt: '2026-12-29T00:00:00.000Z',
  });

  async function createPlan(
    planId: string,
    relFile: string,
    content: string,
    subtaskId?: string,
  ): Promise<ExecutionPlan> {
    const wt = await worktreeManager.createIntegrationWorktree({
      planId,
      repoPath,
      targetBranch: 'main',
    });
    const abs = path.join(wt.integrationWorktreePath, relFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    gitSync(wt.integrationWorktreePath, ['add', '-A']);
    gitSync(wt.integrationWorktreePath, ['commit', '-m', `update ${relFile}`]);
    const plan = store.repos.executionPlans.create({
      id: planId,
      workspaceId: ws.id,
      plannerChannelId: plnCh.id,
      requirementCardId: card.id,
      plannerAgentId: planner.id,
      title: `Plan ${planId}`,
      summary: 'Update',
      status: 'running',
      ...wt,
      baseRef: wt.baseCommit,
    });
    if (subtaskId) {
      store.repos.subtasks.create({
        id: subtaskId,
        planId: plan.id,
        title: 'Edit',
        prompt: 'Update',
        assigneeRosterId: planner.id,
        allowPaths: [relFile],
        verifyCommand: 'echo ok',
        status: 'merged',
      });
      store.repos.subtaskRuns.create({
        id: `sr_${subtaskId}`,
        subtaskId,
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: 0,
      });
    }
    return plan;
  }

  const runGate = (
    plan: ExecutionPlan,
    invokeColdStartReviewer: (
      inv: ColdStartReviewInvocation,
    ) => Promise<{ rawText: string; runId?: string | null }>,
    wakeups: unknown[] = [],
    extra: Partial<Parameters<typeof runAdversarialReviewGate>[0]> = {},
  ) =>
    runAdversarialReviewGate(
      {
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        subtaskRunsRepo: store.repos.subtaskRuns,
        requirementCardsRepo: store.repos.requirementCards,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventsLogRepo: store.repos.eventsLog,
        permissionRequestsRepo: store.repos.permissionRequests,
        worktreeManager,
        eventBus,
        enqueueWakeup: (w) => wakeups.push(w),
        invokeColdStartReviewer,
        ...extra,
      },
      { plan, repoPath, deliverySummary: 'Done' },
    );

  return { repoPath, paths, daemonToken, store, eventBus, ws, createPlan, runGate };
}

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('AdversarialReviewGate (MAKER cross-family cold-start)', () => {
  it('discards stale approvals and rejects stale rework without changing the task', () =>
    withEnv('adv-stale-', async (env) => {
      const plan = await env.createPlan(
        'plan_stale',
        'src/app.ts',
        'export const value = 2;\n',
        'st_1',
      );
      const initial = env.store.repos.subtasks.findById('st_1');
      for (const verdict of ['approved', 'blocked']) {
        const result = await env.runGate(
          plan,
          async () => ({
            rawText: JSON.stringify({
              verdict,
              blockers:
                verdict === 'approved'
                  ? []
                  : [{ category: 'data', file: 'src/app.ts', line: 1, narrowFix: 'check value' }],
            }),
          }),
          [],
          { isReviewCurrent: async () => false },
        );
        assert.equal(result.outcome, 'waiting_for_review');
        assert.deepEqual(env.store.repos.subtasks.findById('st_1'), initial);
      }
    }));

  it('early stops on first cross-family green for low-risk small diffs and injects RequirementCard + verifyExitCode + diff', () =>
    withEnv('adv-early-', async (env) => {
      const plan = await env.createPlan(
        'plan_early',
        'src/app.ts',
        'export const value = 2;\n',
        'st_1',
      );
      const invocations: ColdStartReviewInvocation[] = [];
      const res = await env.runGate(plan, async (inv) => {
        invocations.push(inv);
        return { rawText: JSON.stringify({ verdict: 'approved', blockers: [] }), runId: 'run_1' };
      });
      assert.equal(res.outcome, 'approved');
      assert.equal(res.earlyStopped, true);
      assert.equal(res.lowRiskSmallDiff, true);
      assert.equal(invocations.length, 1);
      assert.notEqual(invocations[0]!.reviewerFamily, 'anthropic');
      assert.equal(invocations[0]!.readOnly, true);
      assert.match(invocations[0]!.prompt, /Keep export name value/);
      assert.match(invocations[0]!.prompt, /verifyExitCode=0/);
      assert.match(invocations[0]!.prompt, /\+export const value = 2;/);
    }));

  it('cross-verifies suspected blockers across heterogeneous families, triggers max 2 auto-rejects, and escalates round 3 to Inbox', () =>
    withEnv('adv-esc-', async (env) => {
      const plan = await env.createPlan(
        'plan_esc',
        'src/app.ts',
        'export const value = 999;\n',
        'st_esc',
      );
      const wakeups: unknown[] = [];
      const seenPerRound: string[][] = [];
      const runRound = () => {
        const families: string[] = [];
        seenPerRound.push(families);
        return env.runGate(
          env.store.repos.executionPlans.findById(plan.id)!,
          async (inv) => {
            families.push(inv.reviewerFamily);
            return {
              rawText: JSON.stringify({
                verdict: 'blocked',
                blockers: [
                  { category: 'correctness', file: 'src/app.ts', line: 1, narrowFix: 'Reject 999' },
                ],
              }),
            };
          },
          wakeups,
        );
      };
      const r1 = await runRound();
      assert.equal(r1.outcome, 'rejected_for_rework');
      assert.equal(r1.round, 1);
      assert.equal(env.store.repos.subtasks.findById('st_esc')?.status, 'changes_requested');
      assert.equal(new Set(seenPerRound[0]).size, 2);
      assert.equal(wakeups.length, 1);
      env.store.repos.subtasks.update('st_esc', { status: 'merged' });
      const r2 = await runRound();
      assert.equal(r2.outcome, 'rejected_for_rework');
      assert.equal(r2.round, 2);
      assert.equal(wakeups.length, 2);
      env.store.repos.subtasks.update('st_esc', { status: 'merged' });
      const r3 = await runRound();
      assert.equal(r3.outcome, 'escalated_to_inbox');
      assert.equal(r3.round, 3);
      assert.equal(wakeups.length, 2);
      const pending = env.store.repos.permissionRequests.list({ status: 'pending' });
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.id, r3.permissionRequestId);
      assert.equal(
        env.store.repos.eventsLog
          .listAfterSeq(0, { workspaceId: env.ws.id })
          .some((e) => e.event_type === 'agent.permission_requested'),
        true,
      );
      assert.equal(env.store.repos.executionPlans.findById(plan.id)?.status, 'paused');
    }));

  it('uses 3rd heterogeneous family tie-breaker on core paths when 1st and 2nd reviewers disagree', () =>
    withEnv('adv-tie-', async (env) => {
      const plan = await env.createPlan(
        'plan_tie',
        'src/security/auth.ts',
        'export const ok = true;\n',
      );
      const seenFamilies: string[] = [];
      const res = await env.runGate(plan, async (inv) => {
        seenFamilies.push(inv.reviewerFamily);
        return inv.stepIndex === 1
          ? {
              rawText:
                '```json\n{"verdict":"blocked","blockers":[{"category":"security","file":"src/security/auth.ts","line":1,"narrowFix":"Check sig"}]}\n```',
            }
          : { rawText: JSON.stringify({ verdict: 'approved', blockers: [] }) };
      });
      assert.equal(res.outcome, 'approved');
      assert.equal(res.lowRiskSmallDiff, false);
      assert.equal(seenFamilies.length, 3);
      assert.equal(new Set(seenFamilies).size, 3);
    }));

  it('cold-start DriverRunService integration enforces readOnly:true, fresh ephemeral sessionId, and no resumeNativeSessionId', () =>
    withEnv('adv-driver-', async (env) => {
      const broker = new PermissionBroker({ repository: env.store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({
        permissionBroker: broker,
        daemonToken: env.daemonToken,
      });
      const mounter = new SessionOverlay({
        statePaths: env.paths,
        daemonToken: env.daemonToken,
        userHomeDir: env.repoPath,
      });
      const drivers = (['codex', 'opencode', 'pi'] as const).map((id) =>
        makeFakeDriver(id, JSON.stringify({ verdict: 'approved', blockers: [] })),
      );
      const registry = new DriverRegistry();
      for (const d of drivers) registry.register(d.driver);
      const runs = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus: env.eventBus,
        getBaseUrl: () => 'http://127.0.0.1:0',
        daemonToken: env.daemonToken,
        workspacesRepo: env.store.repos.workspaces,
        rosterAgentsRepo: env.store.repos.rosterAgents,
        skillsIndexRepo: env.store.repos.skillsIndex,
        statePaths: env.paths,
      });
      try {
        const plan = await env.createPlan('plan_cold', 'src/app.ts', 'export const value = 7;\n');
        const res = await env.runGate(plan, async (inv) => {
          const created = await runs.create(
            {
              workspaceId: plan.workspaceId,
              channelId: plan.plannerChannelId,
              rosterAgentId: inv.reviewer.id,
              adapterId: inv.reviewer.adapterId,
              sessionId: inv.sessionId,
              prompt: inv.prompt,
              ...(inv.reviewer.model ? { model: inv.reviewer.model } : {}),
              cwd: inv.cwd,
              readOnly: true,
              workspaceBound: true,
            },
            { mcpSessionRole: 'executor', allowWholeWorkspace: false, isolationMode: 'worktree' },
          );
          const completion = await runs.waitForRun(created.runId);
          return { rawText: completion.text, runId: completion.runId };
        });
        assert.equal(res.outcome, 'approved');
        const reqs = drivers.flatMap((d) => d.requests);
        assert.equal(reqs.length, 1);
        assert.equal(reqs[0]!.readOnly, true);
        assert.equal(reqs[0]!.resumeNativeSessionId, undefined);
        assert.match(reqs[0]!.sessionId, /^adv_/);
      } finally {
        await runs.disposeAll();
        mcpServer.close();
        broker.disposeAll();
      }
    }));

  it('honors Eco QuotaGovernorDecision by suppressing multi-vote on core paths and offloading to headroom engine', () =>
    withEnv('adv-eco-', async (env) => {
      const plan = await env.createPlan(
        'plan_eco',
        'src/security/auth.ts',
        'export const safe = true;\n',
        'st_eco',
      );
      const selected: AdapterId[] = [];
      const gov = {
        mode: 'eco' as const,
        maxParallel: 2,
        allowMultiVoteReview: false,
        offloadReadOnlyReviewTo: 'pi' as const,
        triggeredByAdapters: ['claude-code' as const],
        reason: 'eco',
        evaluatedAt: '2026-12-30T00:00:00.000Z',
      };
      const inv = async (i: ColdStartReviewInvocation) => (
        selected.push(i.reviewer.adapterId),
        { rawText: '{"verdict":"approved","blockers":[]}' }
      );
      const res = await env.runGate(plan, inv, [], { getQuotaGovernorDecision: () => gov });
      assert.deepEqual([res.outcome, res.earlyStopped, selected], ['approved', true, ['pi']]);
      selected.length = 0;
      const managed = await env.runGate(plan, inv, [], {
        getQuotaGovernorDecision: () => gov,
        eligibleReviewers: [env.store.repos.rosterAgents.findById('ag_rev_1')!],
      });
      assert.equal(managed.outcome, 'approved');
      assert.deepEqual(selected, ['codex']);
      const waiting = await env.runGate(plan, inv, [], {
        getQuotaGovernorDecision: () => gov,
        eligibleReviewers: [],
      });
      assert.equal(waiting.outcome, 'waiting_for_review');
      assert.deepEqual(selected, ['codex']);
    }));
});
