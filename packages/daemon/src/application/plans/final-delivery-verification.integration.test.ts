import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, createTempGitRepo, makeTempDir } from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import {
  initializeStateRoot,
  resolveCharacterizationDir,
  resolveHoldoutSuitesDir,
} from '../../config/index.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { awaitAndVerifyTurnResult } from '../runs/run-turn-executor.js';
import type { RunRecord } from '../runs/run-types.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { resolveUpstreamReadonlyPaths } from './subtask-readonly-paths.js';

const tempRoots: string[] = [];
const git = (cwd: string, args: readonly string[]) =>
  execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8' }).trim();

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('readonlyPaths lock + Red Check + Holdout + Characterization integration', () => {
  it('enforces readonlyPaths across allowWholeWorkspace:true, worktree verify, acceptAndMerge, and run-turn-executor even with allowPathsVerified:true', async () => {
    const root = fs.realpathSync.native(makeTempDir('ro-lock-'));
    tempRoots.push(root);
    const repoPath = createTempGitRepo(root, 'repo');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    fs.writeFileSync(path.join(repoPath, 'locked.test.mjs'), 'export const t = 1;\n');
    fs.writeFileSync(path.join(repoPath, 'app.mjs'), 'export const a = 1;\n');
    git(repoPath, ['add', '.']);
    git(repoPath, ['commit', '-m', 'seed']);

    const overlay = new SessionOverlay({ statePaths: paths });
    const baseline = await overlay.captureWorkspaceBaseline(repoPath);
    fs.writeFileSync(path.join(repoPath, 'locked.test.mjs'), 'export const t = 999;\n');

    const vRes = await overlay.verifyAllowPaths(repoPath, baseline, [], {
      allowWholeWorkspace: true,
      readonlyPaths: ['locked.test.mjs'],
    });
    assert.equal(vRes.ok, false);
    assert.deepEqual(vRes.outOfScopePaths, ['locked.test.mjs']);
    assert.equal(vRes.violations[0]?.reason, 'readonly_path_locked');

    // run-turn-executor must still enforce readonlyPaths when result.allowPathsVerified === true
    let finalizedStatus = '';
    let policyFailureKind: string | null = null;
    const record = {
      status: 'running',
      nativeSessionId: null,
      processRunId: null,
      logPath: null,
      stderrPath: null,
      executionMode: null,
      executionDiagnostic: null,
      policyFailureKind: null,
      timedOut: false,
      abortRequested: false,
      permissionDenied: false,
      writableTurnContext: null,
      beforeWritableTurnCompleted: false,
      releaseSessionGate: () => {},
    } as unknown as RunRecord;
    await awaitAndVerifyTurnResult({
      record,
      handle: {
        runId: 'run_t1',
        sessionId: 'sess_t1',
        adapterId: 'claude-code',
        events: (async function* () {})(),
        result: Promise.resolve({
          runId: 'run_t1',
          sessionId: 'sess_t1',
          adapterId: 'claude-code',
          status: 'completed',
          text: 'done',
          nativeSessionId: null,
          processRunId: null,
          logPath: null,
          stderrPath: null,
          durationMs: 10,
          exitCode: 0,
          allowPathsVerified: true,
          verifiedChangedPaths: ['locked.test.mjs'],
        }),
        abort: async () => {},
      },
      baselineRef: { current: baseline },
      effectiveCwd: repoPath,
      req: { prompt: 'x', allowPaths: [] },
      eventsDrained: Promise.resolve(),
      allowWholeWorkspace: true,
      readonlyPaths: ['locked.test.mjs'],
      skipNestedGitScan: true,
      mounter: overlay,
      onAfterWritableTurn: undefined,
      finalizeWithCleanup: async (r, st) => {
        finalizedStatus = st;
        policyFailureKind = r.policyFailureKind;
      },
    });
    assert.equal(finalizedStatus, 'failed');
    assert.equal(policyFailureKind, 'allow_paths_violation');

    // Upstream derivation + worktree acceptAndMergeSubtask lock
    git(repoPath, ['checkout', '--', 'locked.test.mjs']);
    const wm = new WorktreeManager({ statePaths: paths });
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_ro', name: 'RO', repoPath });
      const ch = store.repos.channels.create({
        id: 'ch_ro',
        workspaceId: ws.id,
        type: 'planner',
        title: '#RO',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_ro',
        displayName: 'Dev',
        adapterId: 'claude-code',
      });
      const wt = await wm.createIntegrationWorktree({
        planId: 'plan_ro',
        repoPath,
        targetBranch: 'main',
      });
      const plan = store.repos.executionPlans.create({
        id: 'plan_ro',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'RO Plan',
        summary: 'RO',
        status: 'running',
        ...wt,
        baseRef: wt.baseCommit,
      });
      const st1 = store.repos.subtasks.create({
        id: 'st_1',
        planId: plan.id,
        title: 'Write test',
        prompt: 'test',
        assigneeRosterId: ag.id,
        allowPaths: ['locked.test.mjs'],
        status: 'merged',
      });
      const st2 = store.repos.subtasks.create({
        id: 'st_2',
        planId: plan.id,
        title: 'Implement',
        prompt: 'impl',
        dependsOn: [st1.id],
        assigneeRosterId: ag.id,
        allowPaths: [],
        status: 'ready',
      });
      const roPaths = await resolveUpstreamReadonlyPaths({
        plan,
        subtask: st2,
        subtasksRepo: store.repos.subtasks,
        worktreeManager: wm,
        repoPath,
      });
      assert.deepEqual(roPaths, ['locked.test.mjs']);

      const swt = await wm.createSubtaskWorktree({
        planId: plan.id,
        subtaskId: st2.id,
        repoPath,
        integrationWorktreePath: wt.integrationWorktreePath,
        integrationBranch: wt.integrationBranch,
      });
      fs.writeFileSync(path.join(swt.subtaskWorktreePath, 'locked.test.mjs'), 'tamper\n');
      const mergeRes = await wm.acceptAndMergeSubtask({
        planId: plan.id,
        subtaskId: st2.id,
        repoPath,
        integrationWorktreePath: wt.integrationWorktreePath,
        integrationBranch: wt.integrationBranch,
        subtaskWorktreePath: swt.subtaskWorktreePath,
        subtaskBranch: swt.subtaskBranch,
        baseCommit: swt.baseCommit,
        allowPaths: [],
        readonlyPaths: roPaths,
      });
      assert.equal(mergeRes.outcome, 'allow_paths_violation');
      if (mergeRes.outcome === 'allow_paths_violation') {
        assert.deepEqual(mergeRes.outOfScopePaths, ['locked.test.mjs']);
      }
    } finally {
      store.close();
    }
  });

  it('blocks final delivery on Red Check / Holdout / Characterization failures and persists verification_notes on pass', async () => {
    const root = fs.realpathSync.native(makeTempDir('fd-ver-'));
    tempRoots.push(root);
    const repoPath = createTempGitRepo(root, 'repo');
    const { paths, daemonToken } = initializeStateRoot(path.join(root, 'state'));
    fs.writeFileSync(path.join(repoPath, 'math.mjs'), 'export const dbl = (n) => n;\n');
    git(repoPath, ['add', 'math.mjs']);
    git(repoPath, ['commit', '-m', 'base']);

    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const wm = new WorktreeManager({ statePaths: paths });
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
      driverRunService: {} as never,
      mounter: { disposeOverlay: async () => {} } as never,
      worktreeManager: wm,
      statePaths: paths,
    });

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_v', name: 'V', repoPath });
      const ch = store.repos.channels.create({
        id: 'ch_v',
        workspaceId: ws.id,
        type: 'planner',
        title: '#V',
      });
      const pln = store.repos.rosterAgents.create({
        id: 'ag_v',
        displayName: 'Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const wt = await wm.createIntegrationWorktree({
        planId: 'plan_v',
        repoPath,
        targetBranch: 'main',
      });
      fs.writeFileSync(
        path.join(wt.integrationWorktreePath, 'math.mjs'),
        'export const dbl = (n) => n * 2;\n',
      );
      fs.writeFileSync(
        path.join(wt.integrationWorktreePath, 'math.test.mjs'),
        "import assert from 'node:assert/strict';\nimport { dbl } from './math.mjs';\nassert.equal(dbl(4), 8);\n",
      );
      git(wt.integrationWorktreePath, ['add', '.']);
      git(wt.integrationWorktreePath, ['commit', '-m', 'fix dbl']);

      const plan = store.repos.executionPlans.create({
        id: 'plan_v',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: pln.id,
        title: 'Fix dbl regression',
        summary: 'Bugfix',
        status: 'running',
        ...wt,
        baseRef: wt.baseCommit,
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });
      store.repos.subtasks.create({
        id: 'st_v',
        planId: plan.id,
        title: 'Fix',
        prompt: 'Fix',
        assigneeRosterId: pln.id,
        verifyCommand: 'node math.test.mjs',
        status: 'merged',
      });
      store.repos.subtaskRuns.create({
        id: 'sr_v',
        subtaskId: 'st_v',
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: 0,
      });

      const handlers = createPlannerMcpToolHandlers({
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
        worktreeManager: wm,
        integrationVerifyGate: wm,
        orchestrator,
      });
      const session: ActiveMcpSessionPort = {
        sessionId: 'sess_v',
        runId: 'run_v',
        adapterId: 'claude-code',
        token: 'tok_v',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: pln.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };

      const holdoutDir = resolveHoldoutSuitesDir(paths, ws.id);
      fs.mkdirSync(holdoutDir, { recursive: true });
      fs.writeFileSync(path.join(holdoutDir, 'run.mjs'), 'process.exit(1);\n');
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'N' }, session),
        /Holdout suite/,
      );

      fs.writeFileSync(path.join(holdoutDir, 'run.mjs'), 'process.exit(0);\n');
      const charDir = resolveCharacterizationDir(paths, ws.id);
      fs.mkdirSync(charDir, { recursive: true });
      fs.writeFileSync(
        path.join(charDir, 'snapshots.json'),
        JSON.stringify([
          {
            id: 'dbl_check',
            kind: 'json',
            command:
              'node -e "import(\'./math.mjs\').then(m=>console.log(JSON.stringify({v:m.dbl(3)})))"',
            body: { v: 99 },
          },
        ]),
      );
      await assert.rejects(
        () => handlers.submitFinalDelivery({ summary: 'S', verificationNotes: 'N' }, session),
        /Characterization/,
      );

      fs.writeFileSync(
        path.join(charDir, 'snapshots.json'),
        JSON.stringify([
          {
            id: 'dbl_check',
            kind: 'json',
            command:
              'node -e "import(\'./math.mjs\').then(m=>console.log(JSON.stringify({v:m.dbl(3)})))"',
            body: { v: 6 },
          },
        ]),
      );
      const out = await handlers.submitFinalDelivery(
        { summary: 'S', verificationNotes: 'N' },
        session,
      );
      assert.equal(out.status, 'ready_to_merge');
      const saved = store.repos.executionPlans.findById(plan.id)!;
      assert.match(saved.verificationNotes ?? '', /\[verification_evidence\]/);
      assert.match(saved.verificationNotes ?? '', /"status":"passed"/);
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });
});
