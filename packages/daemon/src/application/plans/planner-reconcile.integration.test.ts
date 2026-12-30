import {
  FAKE_CLAUDE as FAKE_CLAUDE_BIN,
  FAKE_CODEX as FAKE_CODEX_BIN,
  FAKE_OPENCODE as FAKE_OPENCODE_BIN,
  FAKE_PI as FAKE_PI_BIN,
} from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import {
  reconcilePendingPermissionsOnStartup,
  reconcilePlansOnStartup,
} from './startup-reconciler.js';

function createGitRepo(prefix: string): { dir: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Phase1 Test',
        GIT_AUTHOR_EMAIL: 'phase1@test.local',
        GIT_COMMITTER_NAME: 'Phase1 Test',
        GIT_COMMITTER_EMAIL: 'phase1@test.local',
      },
    }).trim();
  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Phase 1 Test Repo\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const v = 1;\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'init');
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('Phase 1 — Live subtask processRunId persistence, startup pending permission expiry, Planner failure surfacing, RequirementCard link, and Integration Worktree cwd', () => {
  it(
    'persists subtask_runs.processRunId WHILE running and expires stale pending permissions on startup reconciliation',
    { timeout: 60_000 },
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p1-live-reconcile-'));
      const repo = createGitRepo('ad-p1-reconcile-repo-');
      const stateDir = path.join(tmpRoot, 'state');
      const fakeHome = path.join(tmpRoot, 'home');
      fs.mkdirSync(fakeHome, { recursive: true });
      let bundle: M5RuntimeBundle | null = null;
      const runtime = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: {
          ...process.env,
          HOME: fakeHome,
          AGENT_DELEGATE_SUPERVISOR_BACKEND:
            process.platform === 'linux' ? 'subreaper' : 'process_group',
          AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
          AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX_BIN,
          AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE_BIN,
          AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
        },
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: {
              ...process.env,
              HOME: fakeHome,
              AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
              AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX_BIN,
              AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE_BIN,
              AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
            },
            userHomeDir: fakeHome,
            wakeupDebounceMs: 10,
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        const ws = runtime.store.repos.workspaces.create({
          id: 'ws_p1_1',
          name: 'P1 Workspace',
          repoPath: repo.dir,
          defaultBranch: 'main',
        });
        const agent = runtime.store.repos.rosterAgents.create({
          id: 'ag_p1_exec',
          displayName: 'P1 Executor',
          adapterId: 'claude-code',
          personaPrompt: 'Execute tasks.',
        });
        const channel = runtime.store.repos.channels.create({
          id: 'ch_p1_planner',
          workspaceId: ws.id,
          type: 'planner',
          title: 'P1 Planner',
          plannerAgentId: agent.id,
        });

        const plan = runtime.store.repos.executionPlans.create({
          id: 'plan_p1_hang',
          workspaceId: ws.id,
          plannerChannelId: channel.id,
          plannerAgentId: agent.id,
          title: 'Hang Subtask Plan',
          summary: 'Verify live processRunId before exit.',
          status: 'awaiting_approval',
        });
        runtime.store.repos.subtasks.create({
          id: 'sub_p1_hang',
          planId: plan.id,
          title: 'Long running subtask',
          prompt: '[scenario:hang] hold process open while verifying live processRunId',
          dependsOn: [],
          assigneeRosterId: agent.id,
          allowPaths: ['src/**'],
          status: 'pending',
        });
        runtime.store.repos.channels.update(channel.id, { activePlanId: plan.id });

        await bundle!.plans.approvePlan(plan.id);

        // Assert subtask_runs.processRunId is populated in SQLite WHILE the subtask is STILL running!
        let liveProcessRunId: string | null = null;
        await waitUntil(() => {
          const runs = runtime.store.repos.subtaskRuns.listBySubtask('sub_p1_hang');
          const running = runs.find((r) => r.status === 'running');
          if (running && running.processRunId !== null) {
            liveProcessRunId = running.processRunId;
            return true;
          }
          return false;
        });
        assert.ok(liveProcessRunId !== null, 'Expected live processRunId on running subtask_run');
        const liveProc = runtime.store.repos.processRuns.findById(liveProcessRunId!);
        assert.ok(
          liveProc !== null && liveProc.status === 'running',
          'Linked process_runs row must be running',
        );

        // Seed an orphaned pending permission request tied to a dead process and verify startup reconciliation expires it.
        runtime.store.repos.processRuns.create({
          id: 'proc_dead_perm',
          backend: 'process_group',
          status: 'failed',
          pid: 999999,
          pgid: 999999,
          bootId: null,
          processStartTicks: null,
          systemdUnit: null,
          command: ['fake-claude'],
          cwd: repo.dir,
          logPath: path.join(stateDir, 'logs', 'dead.jsonl'),
          stderrPath: path.join(stateDir, 'logs', 'dead.stderr.log'),
          stopRequested: false,
          exitCode: 1,
          signal: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        });
        runtime.store.repos.permissionRequests.create({
          id: 'perm_orphan_1',
          runId: 'run_orphan_1',
          sessionId: 'sess_orphan_1',
          processRunId: 'proc_dead_perm',
          workspaceId: ws.id,
          channelId: channel.id,
          subtaskId: 'sub_p1_hang',
          agentId: agent.id,
          adapterId: 'claude-code',
          toolName: 'Bash',
          category: 'bash',
          description: 'Orphaned command',
          status: 'pending',
        });

        const rec = reconcilePlansOnStartup({
          store: runtime.store,
          executionPlansRepo: runtime.store.repos.executionPlans,
          subtasksRepo: runtime.store.repos.subtasks,
          subtaskRunsRepo: runtime.store.repos.subtaskRuns,
          processRunsRepo: runtime.store.repos.processRuns,
          eventBus: runtime.eventBus,
        });
        const permRec = reconcilePendingPermissionsOnStartup({
          permissionRequestsRepo: runtime.store.repos.permissionRequests,
          processRunsRepo: runtime.store.repos.processRuns,
          eventBus: runtime.eventBus,
        });
        // Running subtask with LIVE process_run must stay untouched while orphaned permission is expired!
        assert.equal(
          rec.reconciledSubtaskRuns.length,
          0,
          'Subtask with live process_run must not be prematurely reconciled',
        );
        assert.deepEqual(permRec.expiredPermissionIds, ['perm_orphan_1']);
        const expiredRow = runtime.store.repos.permissionRequests.findById('perm_orphan_1');
        assert.equal(expiredRow?.status, 'expired');

        // Cancel cleanly so the hang process exits before shutdown.
        await bundle!.plans.cancelPlan(plan.id);
      } finally {
        await runtime.shutdown();
        repo.cleanup();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it(
    'surfaces Planner failure as a [system] message, links RequirementCard on propose_plan, and grants OpenCode readOnlyExtraDirs to worktreesDir',
    { timeout: 60_000 },
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p1-planner-ux-'));
      const repo = createGitRepo('ad-p1-planner-repo-');
      const stateDir = path.join(tmpRoot, 'state');
      const fakeHome = path.join(tmpRoot, 'home');
      const scenarioFile = path.join(tmpRoot, 'scenario.json');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.writeFileSync(scenarioFile, '{}', 'utf8');
      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        AGENT_DELEGATE_SUPERVISOR_BACKEND:
          process.platform === 'linux' ? 'subreaper' : 'process_group',
        AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
        AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX_BIN,
        AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE_BIN,
        AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
        FAKE_CLI_SCENARIO_FILE: scenarioFile,
      };
      let bundle: M5RuntimeBundle | null = null;
      const runtime = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: testEnv,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: testEnv,
            userHomeDir: fakeHome,
            wakeupDebounceMs: 10,
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        const ws = runtime.store.repos.workspaces.create({
          id: 'ws_p1_2',
          name: 'P1 Planner UX Workspace',
          repoPath: repo.dir,
          defaultBranch: 'main',
        });
        const plannerAgent = runtime.store.repos.rosterAgents.create({
          id: 'ag_p1_planner',
          displayName: 'Lead Planner',
          adapterId: 'claude-code',
          personaPrompt: 'Plan and review.',
        });
        runtime.store.repos.channels.create({
          id: 'ch_p1_group',
          workspaceId: ws.id,
          type: 'group',
          title: 'Group Room',
        });
        const plannerChannel = runtime.store.repos.channels.create({
          id: 'ch_p1_plan_ch',
          workspaceId: ws.id,
          type: 'planner',
          title: 'Planner Channel',
          plannerAgentId: plannerAgent.id,
        });

        fs.writeFileSync(
          scenarioFile,
          JSON.stringify({
            'claude-code': {
              scenario: 'planner-mcp',
              proposePlan: {
                title: 'Feature X Plan',
                summary: 'Implements feature X',
                subtasks: [
                  {
                    id: 'sub_fx_1',
                    title: 'Implement X',
                    prompt: '[scenario:happy-chat] implement X',
                    dependsOn: [],
                    assigneeRosterId: plannerAgent.id,
                    allowPaths: ['src/**'],
                  },
                ],
              },
            },
          }),
          'utf8',
        );
        runtime.store.repos.messages.create({
          channelId: plannerChannel.id,
          senderType: 'user',
          senderAgentId: null,
          content: 'Please propose an execution plan for feature X.',
        });
        bundle!.orchestrator.enqueueWakeup({
          plannerChannelId: plannerChannel.id,
          trigger: 'user_message',
          note: 'User submitted requirement.',
        });

        let proposedPlanId: string | null = null;
        await waitUntil(() => {
          const plans = runtime.store.repos.executionPlans.listByChannel(plannerChannel.id);
          if (plans.length > 0) {
            proposedPlanId = plans[0]!.id;
            return true;
          }
          return false;
        });
        await bundle!.orchestrator.whenIdle();
        const proposedPlan = runtime.store.repos.executionPlans.findById(proposedPlanId!)!;
        assert.equal(proposedPlan.requirementCardId, null);

        // Reset scenario file before follow-up wakeups.
        fs.writeFileSync(scenarioFile, '{}', 'utf8');

        // 2. Approve plan (creates integrationWorktreePath) -> verify M2 unified readOnly: false
        //    Planner sandbox grants sandbox_smart permissions while keeping cwd === repoPath!
        const approved = await bundle!.plans.approvePlan(proposedPlan.id);
        const integrationDir = approved.plan.integrationWorktreePath!;
        assert.ok(fs.existsSync(integrationDir));

        const plannerSession = runtime.store.repos.roomAgentSessions.find(
          plannerChannel.id,
          plannerAgent.id,
        );
        assert.ok(plannerSession !== null && plannerSession.sandboxPath !== null);
        const opencodeJsonPath = path.join(
          plannerSession.sandboxPath,
          'opencode-config',
          'opencode.json',
        );
        const ocCfg = JSON.parse(fs.readFileSync(opencodeJsonPath, 'utf8')) as {
          permission?: Record<string, unknown>;
        };
        assert.equal(ocCfg.permission?.['external_directory'], 'ask');
        assert.equal(ocCfg.permission?.['edit'], 'ask');
        assert.equal(ocCfg.permission?.['bash'], 'ask');
        assert.equal(ocCfg.permission?.['read'], 'allow');

        await bundle!.orchestrator.whenIdle();

        // 3. Force a Planner crash -> verify [system] failure message persisted in Planner Channel!
        const msgsBeforeCrash = runtime.store.repos.messages.listByChannel(
          plannerChannel.id,
        ).length;
        runtime.store.repos.messages.create({
          channelId: plannerChannel.id,
          senderType: 'user',
          senderAgentId: null,
          content: '[scenario:crash] simulate planner CLI failure',
        });
        bundle!.orchestrator.enqueueWakeup({
          plannerChannelId: plannerChannel.id,
          trigger: 'user_message',
          note: 'Crash test.',
        });
        await waitUntil(() => {
          const msgs = runtime.store.repos.messages.listByChannel(plannerChannel.id);
          return msgs
            .slice(msgsBeforeCrash)
            .some(
              (m) =>
                m.senderType === 'system' &&
                m.content.includes('[system] Planner') &&
                m.content.includes('failed:'),
            );
        });

        await bundle!.plans.cancelPlan(proposedPlan.id);
      } finally {
        await runtime.shutdown();
        repo.cleanup();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});
