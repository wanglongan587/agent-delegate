import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ExecutionPlan, PlannerChannel } from '@agent-delegate/contracts';
import {
  cleanupDir,
  createTempGitRepo,
  makeIsolatedEnv,
  makeTempDir,
} from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { ProcessSupervisor } from '../../adapters/supervisor/process-supervisor.js';
import { configureM5Server } from '../../composition/create-daemon-runtime.js';
import { initializeStateRoot } from '../../config/index.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { DaemonServer } from '../../transport/http/daemon-server.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import type { ColdStartReviewInvocation } from './adversarial-review-gate.js';
import { PlanService } from './plan-service.js';

const tempRoots: string[] = [];
const gitSync = (cwd: string, args: readonly string[]) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

function commitFile(dir: string, rel: string, content: string, msg: string): string {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  gitSync(dir, ['add', '--', rel]);
  gitSync(dir, ['commit', '-m', msg]);
  return gitSync(dir, ['rev-parse', 'HEAD']).trim();
}

function createHarness(prefix: string) {
  const root = fs.realpathSync.native(makeTempDir(prefix));
  tempRoots.push(root);
  const repoPath = createTempGitRepo(root, 'repo');
  const { paths, daemonToken } = initializeStateRoot(root);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const worktreeManager = new WorktreeManager({ statePaths: paths });
  const stubRuns = {
    create: async () => ({
      runId: 'r0',
      sessionId: 's0',
      adapterId: 'claude-code',
      status: 'completed',
    }),
    waitForRun: async () => ({}),
    abort: async () => ({ runId: 'r0', aborted: false, status: 'completed' }),
    disposeSession: async () => {},
  } as never;
  const orchestrator = new DagOrchestrator({
    localFs: nodeLocalFs,
    verifyCommandRunner: defaultVerifyCommandRunner,
    store,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    channelsRepo: store.repos.channels,
    messagesRepo: store.repos.messages,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    executionPlansRepo: store.repos.executionPlans,
    subtasksRepo: store.repos.subtasks,
    subtaskRunsRepo: store.repos.subtaskRuns,
    requirementCardsRepo: store.repos.requirementCards,
    permissionRequestsRepo: store.repos.permissionRequests,
    eventBus,
    driverRunService: stubRuns,
    mounter: { disposeOverlay: async () => {} } as never,
    worktreeManager,
    statePaths: paths,
    wakeupDebounceMs: 10,
  });
  const planService = new PlanService({
    localFs: nodeLocalFs,
    store,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    channelsRepo: store.repos.channels,
    messagesRepo: store.repos.messages,
    executionPlansRepo: store.repos.executionPlans,
    subtasksRepo: store.repos.subtasks,
    subtaskRunsRepo: store.repos.subtaskRuns,
    permissionRequestsRepo: store.repos.permissionRequests,
    eventBus,
    worktreeManager,
    orchestrator,
  });
  const ws = store.repos.workspaces.create({ id: 'ws_c', name: 'Coord WS', repoPath });
  const ch = store.repos.channels.create({
    id: 'ch_c',
    workspaceId: ws.id,
    type: 'planner',
    title: '# Coord',
  }) as PlannerChannel;
  const planner = store.repos.rosterAgents.create({
    id: 'ag_c_pln',
    displayName: 'Claude Planner',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    canDelegate: true,
  });
  const rev = store.repos.rosterAgents.create({
    id: 'ag_c_rev',
    displayName: 'Codex Reviewer',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    permissionMode: 'readonly_review',
  });
  const session: ActiveMcpSessionPort = {
    sessionId: 'sess_pln_c',
    runId: 'run_pln_c',
    adapterId: 'claude-code',
    token: 'tok_c',
    processRunId: null,
    workspaceId: ws.id,
    channelId: ch.id,
    subtaskId: null,
    agentId: planner.id,
    mcpSessionRole: 'planner',
    abortController: new AbortController(),
  };

  async function seedPlan(opts: {
    planId: string;
    relFile: string;
    content: string;
    verifyCommand?: string | null;
    dirtySnapshot?: boolean;
  }): Promise<ExecutionPlan> {
    if (opts.dirtySnapshot) {
      fs.writeFileSync(path.join(repoPath, 'dirty-host.txt'), 'dirty\n', 'utf8');
    }
    const wt = await worktreeManager.createIntegrationWorktree({
      planId: opts.planId,
      repoPath,
      targetBranch: 'main',
      ...(opts.dirtySnapshot ? { baselineMode: 'dirty_snapshot' as const } : {}),
    });
    commitFile(wt.integrationWorktreePath, opts.relFile, opts.content, `plan ${opts.planId}`);
    const plan = store.repos.executionPlans.create({
      id: opts.planId,
      workspaceId: ws.id,
      plannerChannelId: ch.id,
      plannerAgentId: planner.id,
      title: `Plan ${opts.planId}`,
      summary: 'Test delivery',
      status: 'running',
      ...wt,
      baseRef: wt.baseCommit,
    });
    store.repos.channels.update(ch.id, { activePlanId: plan.id });
    const stId = `st_${opts.planId}`;
    store.repos.subtasks.create({
      id: stId,
      planId: plan.id,
      title: 'Subtask',
      prompt: 'Edit',
      assigneeRosterId: planner.id,
      allowPaths: [opts.relFile],
      verifyCommand: opts.verifyCommand ?? null,
      status: 'merged',
    });
    store.repos.subtaskRuns.create({
      id: `sr_${opts.planId}`,
      subtaskId: stId,
      attemptNumber: 1,
      adapterId: 'claude-code',
      status: 'completed',
      verifyExitCode: opts.verifyCommand ? 0 : null,
    });
    return plan;
  }

  const makeHandlers = (
    invokeColdStartReviewer?: (
      inv: ColdStartReviewInvocation,
    ) => Promise<{ readonly rawText: string; readonly runId?: string | null }>,
  ) =>
    createPlannerMcpToolHandlers({
      store,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      subtaskRunsRepo: store.repos.subtaskRuns,
      eventsLogRepo: store.repos.eventsLog,
      permissionRequestsRepo: store.repos.permissionRequests,
      eventBus,
      worktreeManager,
      integrationVerifyGate: worktreeManager,
      orchestrator,
      ...(invokeColdStartReviewer ? { invokeColdStartReviewer } : {}),
    });

  return {
    root,
    repoPath,
    paths,
    store,
    eventBus,
    worktreeManager,
    orchestrator,
    planService,
    ws,
    ch,
    planner,
    rev,
    session,
    seedPlan,
    makeHandlers,
    cleanup: async () => {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    },
  };
}

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('Coordinator Wiring (submit_final_delivery, update_plan_dag, runtime)', () => {
  it('runs IntegrationVerifyGate -> updates baseRef & clears dirtySnapshotCommit on mainAhead -> runs AdversarialReviewGate -> sets ready_to_merge', async () => {
    const env = createHarness('coord-order-');
    try {
      const plan = await env.seedPlan({
        planId: 'plan_order',
        relFile: 'src/feat.ts',
        content: 'export const feat = 1;\n',
        verifyCommand: 'node -e "process.exit(0)"',
        dirtySnapshot: true,
      });
      assert.ok(plan.dirtySnapshotCommit !== null);
      // Advance main with a high-risk CI file NOT touched by the plan
      const mainNewHead = commitFile(
        env.repoPath,
        '.github/workflows/main-ci.yml',
        'name: MainCI\n',
        'main ci',
      );
      const events: string[] = [];
      const invocations: ColdStartReviewInvocation[] = [];
      const handlers = env.makeHandlers(async (inv) => {
        events.push('adversarial');
        invocations.push(inv);
        // Verify baseRef was ALREADY advanced to mainNewHead and dirtySnapshotCommit cleared before review
        const cur = env.store.repos.executionPlans.findById(plan.id)!;
        assert.equal(cur.baseRef, mainNewHead);
        assert.equal(cur.dirtySnapshotCommit, null);
        assert.notEqual(cur.status, 'ready_to_merge');
        return { rawText: JSON.stringify({ verdict: 'approved', blockers: [] }), runId: 'r_adv' };
      });
      const out = await handlers.submitFinalDelivery(
        { summary: 'Done', verificationNotes: 'Verified' },
        env.session,
      );
      assert.equal(out.status, 'ready_to_merge');
      assert.deepEqual(events, ['adversarial']);
      assert.equal(invocations.length, 1);
      // Unrelated main commit (.github/workflows/main-ci.yml) must NOT appear in plan diff!
      assert.doesNotMatch(invocations[0]!.prompt, /main-ci\.yml/);
      assert.match(invocations[0]!.prompt, /src\/feat\.ts/);
      const diff = await env.planService.getPlanDiff(plan.id, { statOnly: false });
      assert.equal(
        diff.files.some((f) => f.path.includes('main-ci.yml')),
        false,
      );
      assert.equal(
        diff.files.some((f) => f.path === 'src/feat.ts'),
        true,
      );
      assert.equal(env.store.repos.executionPlans.findById(plan.id)?.baseRef, mainNewHead);
      assert.equal(env.store.repos.executionPlans.findById(plan.id)?.dirtySnapshotCommit, null);
    } finally {
      await env.cleanup();
    }
  });

  it('aborts early before AdversarialReviewGate on merge_conflict, high_risk_blocked (creating Inbox PermissionRequest), and verify_failed', async () => {
    const env = createHarness('coord-early-');
    try {
      let reviewerCalls = 0;
      const handlers = env.makeHandlers(async () => {
        reviewerCalls += 1;
        return { rawText: JSON.stringify({ verdict: 'approved', blockers: [] }) };
      });

      // 1. merge_conflict
      const pConf = await env.seedPlan({
        planId: 'plan_conf',
        relFile: 'src/conflict.ts',
        content: 'export const x = "plan";\n',
        verifyCommand: 'node -e "process.exit(0)"',
      });
      commitFile(env.repoPath, 'src/conflict.ts', 'export const x = "main";\n', 'main conflict');
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'V' }, env.session),
        /conflict/i,
      );
      assert.equal(env.store.repos.executionPlans.findById(pConf.id)?.status, 'running');

      // 2. high_risk_blocked -> Inbox PermissionRequest
      const pRisk = await env.seedPlan({
        planId: 'plan_risk',
        relFile: '.github/workflows/evil.yml',
        content: 'name: evil\n',
        verifyCommand: 'node -e "process.exit(0)"',
      });
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'V' }, env.session),
        /high_risk_blocked|high-risk/i,
      );
      assert.equal(env.store.repos.executionPlans.findById(pRisk.id)?.status, 'running');
      const perms = env.store.repos.permissionRequests.list({ status: 'pending' });
      assert.equal(
        perms.some((p) => p.toolName === 'high_risk_diff_fuse'),
        true,
      );

      // 3. verify_failed
      const pFail = await env.seedPlan({
        planId: 'plan_vfail',
        relFile: 'src/ok.ts',
        content: 'export const ok = 1;\n',
        verifyCommand: 'node -e "process.exit(4)"',
      });
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'V' }, env.session),
        /verify_failed|exitCode=4/i,
      );
      assert.equal(env.store.repos.executionPlans.findById(pFail.id)?.status, 'running');
      assert.equal(reviewerCalls, 0);
    } finally {
      await env.cleanup();
    }
  });

  it('blocks ready_to_merge when AdversarialReviewGate returns rejected_for_rework or escalated_to_inbox', async () => {
    const env = createHarness('coord-adv-');
    try {
      const plan = await env.seedPlan({
        planId: 'plan_adv_stop',
        relFile: 'src/app.ts',
        content: 'export const v = 1;\n',
      });
      const handlers = env.makeHandlers(async () => ({
        rawText: JSON.stringify({
          verdict: 'blocked',
          blockers: [{ category: 'bug', file: 'src/app.ts', line: 1, narrowFix: 'Fix v' }],
        }),
      }));
      for (const r of [1, 2]) {
        await assert.rejects(
          () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'V' }, env.session),
          /rejected_for_rework|adversarial/i,
        );
        assert.equal(env.store.repos.executionPlans.findById(plan.id)?.status, 'running');
        assert.match(
          env.store.repos.subtasks.findById(`st_${plan.id}`)?.latestReviewFeedback ?? '',
          new RegExp(`MAKER Round ${r}`),
        );
        const revChanges = env.store.repos.eventsLog
          .listAfterSeq(0, { workspaceId: env.ws.id, eventType: 'subtask.status_changed' })
          .filter(
            (e) =>
              (e.payload as { readonly subtask?: { readonly status?: string } })?.subtask
                ?.status === 'changes_requested',
          );
        assert.ok(revChanges.length >= r);
        env.store.repos.subtasks.update(`st_${plan.id}`, { status: 'merged' });
      }
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'V' }, env.session),
        /escalated_to_inbox|escalated/i,
      );
      assert.equal(env.store.repos.executionPlans.findById(plan.id)?.status, 'paused');
    } finally {
      await env.cleanup();
    }
  });

  it('handleUpdatePlanDag resets blocked_escalated subtasks back to pending on running plan revision', async () => {
    const env = createHarness('coord-dag-');
    try {
      const plan = await env.seedPlan({
        planId: 'plan_dag_blk',
        relFile: 'src/x.ts',
        content: 'export const x = 1;\n',
      });
      env.store.repos.subtasks.update(`st_${plan.id}`, { status: 'blocked_escalated' });
      const handlers = env.makeHandlers();
      await handlers.updatePlanDag(
        {
          add: [],
          update: [{ id: `st_${plan.id}`, prompt: 'Updated instructions after escalation' }],
          cancel: [],
          reason: 'Resolve blocker',
        },
        env.session,
      );
      const updated = env.store.repos.subtasks.findById(`st_${plan.id}`);
      assert.notEqual(updated?.status, 'blocked_escalated');
      const readyEvs = env.store.repos.eventsLog
        .listAfterSeq(0, { workspaceId: env.ws.id, eventType: 'subtask.status_changed' })
        .filter((e) => {
          const p = e.payload as {
            readonly previousStatus?: string;
            readonly subtask?: { readonly id?: string; readonly status?: string };
          };
          return (
            p?.subtask?.id === `st_${plan.id}` &&
            p?.previousStatus === 'pending' &&
            p?.subtask?.status === 'ready'
          );
        });
      assert.equal(readyEvs.length >= 1, true);
    } finally {
      await env.cleanup();
    }
  });

  it('wires DoctorService.runControlProbes, WorktreeSlotIsolationPort, IntegrationVerifyGatePort, and cold-start AdversarialReviewGate in configureM5Server', async () => {
    const root = fs.realpathSync.native(makeTempDir('coord-rt-'));
    tempRoots.push(root);
    const fakeEnv = makeIsolatedEnv('coord-fake-');
    tempRoots.push(fakeEnv.tmp);
    fs.mkdirSync(path.join(fakeEnv.home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeEnv.home, '.codex', 'auth.json'), '{}', 'utf8');
    const scenarioFile = path.join(root, 'scenario.json');
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        codex: {
          makerReview: { verdict: 'approved', blockers: [] },
        },
      }),
      'utf8',
    );
    const repoPath = createTempGitRepo(root, 'repo');
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const server = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend: 'process_group',
    });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
    });
    const bundle = configureM5Server({
      server,
      store,
      eventBus,
      paths,
      supervisor,
      daemonToken,
      userHomeDir: fakeEnv.home,
      env: { ...fakeEnv.env, FAKE_CLI_SCENARIO_FILE: scenarioFile },
      baseUrlGetter: () => 'http://127.0.0.1:0',
      wakeupDebounceMs: 10,
    });
    try {
      const probes = bundle.doctor.runControlProbes();
      assert.equal(probes.ok, true);
      assert.deepEqual(
        probes.probes.map((p: { readonly id: string }) => p.id),
        ['empty_diff_probe', 'planted_bug_probe'],
      );
      await bundle.doctor.getOrScan();
      const ws = store.repos.workspaces.create({ id: 'ws_rt', name: 'RT', repoPath });
      const pln = store.repos.rosterAgents.create({
        id: 'ag_rt_pln',
        displayName: 'Claude',
        adapterId: 'claude-code',
        model: 'claude-sonnet-4-5',
        canDelegate: true,
      });
      store.repos.rosterAgents.create({
        id: 'ag_rt_rev',
        displayName: 'Codex',
        adapterId: 'codex',
        model: 'gpt-5.3-codex',
        permissionMode: 'readonly_review',
      });
      const ch = store.repos.channels.create({
        id: 'ch_rt',
        workspaceId: ws.id,
        type: 'planner',
        title: '# RT',
        plannerAgentId: pln.id,
      });
      const wt = await bundle.worktreeManager.createIntegrationWorktree({
        planId: 'plan_rt',
        repoPath,
        targetBranch: 'main',
      });
      commitFile(wt.integrationWorktreePath, 'src/rt.ts', 'export const rt = 1;\n', 'rt');
      const plan = store.repos.executionPlans.create({
        id: 'plan_rt',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: pln.id,
        title: 'RT Plan',
        summary: 'RT',
        status: 'running',
        ...wt,
        baseRef: wt.baseCommit,
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });
      store.repos.subtasks.create({
        id: 'st_rt',
        planId: plan.id,
        title: 'RT task',
        prompt: 'edit',
        assigneeRosterId: pln.id,
        allowPaths: ['src/rt.ts'],
        verifyCommand: 'node -e "process.exit(0)"',
        status: 'merged',
      });
      store.repos.subtaskRuns.create({
        id: 'sr_rt',
        subtaskId: 'st_rt',
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: 0,
      });
      const mcpToken = 'tok_rt_pln';
      bundle.mcpServer.registerSession({
        sessionId: 'pln_rt_sess',
        runId: 'run_rt_pln',
        adapterId: 'claude-code',
        token: mcpToken,
        workspaceId: ws.id,
        channelId: ch.id,
        agentId: pln.id,
        mcpSessionRole: 'planner',
      });
      const res = await bundle.mcpServer.handleWebRequest(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${mcpToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'submit_final_delivery',
              arguments: { summary: 'RT done', verificationNotes: 'OK' },
            },
          }),
        }),
      );
      const rpc = (await res.json()) as {
        result?: { isError?: boolean; structuredContent?: { status: string } };
      };
      assert.notEqual(rpc.result?.isError, true);
      assert.equal(rpc.result?.structuredContent?.status, 'ready_to_merge');
      const procRuns = store.repos.processRuns.listAll({ limit: 20 });
      assert.equal(procRuns.length >= 1, true);
      assert.equal(procRuns[0]!.status, 'completed');
    } finally {
      await bundle.dispose();
      await eventBus.close();
      store.close();
    }
  });
});
