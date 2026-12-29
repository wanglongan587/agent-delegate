import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApprovePlanResponseSchema,
  CancelPlanResponseSchema,
  ChannelResponseSchema,
  CreatePlanPrResponseSchema,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
  type ExecutionPlan,
  ListPlansResponseSchema,
  MergePlanResponseSchema,
  PlanDetailResponseSchema,
  PlanDiffResponseSchema,
  PlanStateMutationResponseSchema,
  PostChannelMessageResponseSchema,
  RosterAgentResponseSchema,
  SubtaskLogsResponseSchema,
  SubtaskMutationResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import type { PrCommandInvocation } from '../../ports/worktree.js';
import { createM5PlanRoutes, type M5PlanRouteDeps } from './index.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  preparePlanMergeGateHttp,
  rawM3HttpRequest,
} from '@agent-delegate/test-kit';

interface ApiErrorBody {
  code: string;
  message: string;
  error: string;
  details?: unknown;
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function seedPlanWt(wtDir: string, repoDir: string, planId: string, file: string) {
  fs.writeFileSync(path.join(wtDir, file), `export const x = '${planId}';\n`, 'utf8');
  gitSync(wtDir, ['add', '-A']);
  gitSync(wtDir, ['-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-m', planId]);
  gitSync(repoDir, [
    'update-ref',
    `refs/delegate/plans/${planId}/integration`,
    gitSync(wtDir, ['rev-parse', 'HEAD']).trim(),
  ]);
}

describe(
  'W2-M5 Plan REST Routes, m5-serve-config Composition, /mcp & Git Worktrees E2E',
  { timeout: 180_000 },
  () => {
    it('enforces auth (401/403), zero cold-boot events, and 400 VALIDATION_ERROR on invalid inputs', async () => {
      const iso = makeIsolatedEnv('ad-m5plan-auth-');
      let bundle: M5RuntimeBundle | undefined;
      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: iso.env,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });
      try {
        assert.equal(typeof createM5PlanRoutes, 'function');
        const _typeCheck: (deps: M5PlanRouteDeps) => unknown = createM5PlanRoutes;
        assert.ok(_typeCheck);
        assert.ok(bundle !== undefined);
        await bundle.presets.whenIdle();
        assert.equal((await listEvents(handle)).length, 0, 'Boot must produce 0 events_log rows');

        const endpoints = [
          ['GET', '/api/workspaces/ws_1/plans'],
          ['GET', '/api/plans/plan_1'],
          ['POST', '/api/plans/plan_1/approve'],
          ['POST', '/api/plans/plan_1/pause'],
          ['POST', '/api/plans/plan_1/resume'],
          ['POST', '/api/plans/plan_1/cancel'],
          ['GET', '/api/plans/plan_1/diff'],
          ['POST', '/api/plans/plan_1/merge'],
          ['POST', '/api/plans/plan_1/create-pr'],
          ['POST', '/api/subtasks/st_1/pause'],
          ['POST', '/api/subtasks/st_1/continue'],
          ['POST', '/api/subtasks/st_1/reassign'],
          ['GET', '/api/subtasks/st_1/diff'],
          ['GET', '/api/subtasks/st_1/logs'],
        ] as const;

        for (const [method, p] of endpoints) {
          const res = await rawM3HttpRequest(handle, { method, path: p });
          assert.equal(res.status, 401, `${method} ${p} must require daemon bearer auth`);
        }

        const badHost = await rawM3HttpRequest(handle, {
          method: 'GET',
          path: '/api/plans/plan_1',
          headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
        });
        assert.equal(badHost.status, 403);

        const badOrigin = await rawM3HttpRequest(handle, {
          method: 'GET',
          path: '/api/workspaces/ws_1/plans',
          headers: {
            Authorization: `Bearer ${handle.daemonToken}`,
            Origin: 'https://evil.example.com',
          },
        });
        assert.equal(badOrigin.status, 403);

        // Schema validation returns 400 VALIDATION_ERROR
        const badQuery = await m3Api<ApiErrorBody>(
          handle,
          'GET',
          '/api/workspaces/ws_1/plans?status=not_a_status',
        );
        assert.equal(badQuery.status, 400);
        assert.equal(badQuery.body.code, 'VALIDATION_ERROR');

        const badApproveBody = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          '/api/plans/plan_1/approve',
          {
            baselineMode: 'invalid_mode',
          },
        );
        assert.equal(badApproveBody.status, 400);
        assert.equal(badApproveBody.body.code, 'VALIDATION_ERROR');

        const badLogsQuery = await m3Api<ApiErrorBody>(
          handle,
          'GET',
          '/api/subtasks/st_1/logs?tailLines=0',
        );
        assert.equal(badLogsQuery.status, 400);
        assert.equal(badLogsQuery.body.code, 'VALIDATION_ERROR');

        const badReassign = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          '/api/subtasks/st_1/reassign',
          {},
        );
        assert.equal(badReassign.status, 400);
        assert.equal(badReassign.body.code, 'VALIDATION_ERROR');

        // Non-existent IDs return 404
        const notFoundPlan = await m3Api<ApiErrorBody>(handle, 'GET', '/api/plans/plan_missing');
        assert.equal(notFoundPlan.status, 404);
        assert.equal(notFoundPlan.body.code, 'PLAN_NOT_FOUND');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('runs full planner channel -> propose_plan -> dirty 409/dirty_snapshot -> DAG execution -> review -> submit_final_delivery -> diff/logs -> merge + GC + WS events', async () => {
      const iso = makeIsolatedEnv('ad-m5plan-e2e-');
      const scenarioFile = path.join(iso.tmp, 'planner-e2e-scenario.json');
      const e2eEnv: NodeJS.ProcessEnv = {
        ...iso.env,
        FAKE_CLI_SCENARIO_FILE: scenarioFile,
      };
      const prInvocations: PrCommandInvocation[] = [];
      let bundle: M5RuntimeBundle | undefined;

      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: e2eEnv,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: e2eEnv,
            userHomeDir: iso.home,
            wakeupDebounceMs: 25,
            prCommandRunner: async (inv) => {
              prInvocations.push(inv);
              if (inv.command === 'gh') {
                return { exitCode: 0, stdout: 'https://github.com/org/repo/pull/99\n', stderr: '' };
              }
              return { exitCode: 0, stdout: 'pushed\n', stderr: '' };
            },
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle !== undefined);
        await bundle.presets.whenIdle();

        let stopWs!: () => void;
        const wsStopped = new Promise<void>((r) => {
          stopWs = r;
        });
        const framesPromise = collectWsFrames(
          handle.address.baseUrl,
          handle.daemonToken,
          wsStopped,
        );

        const repoDir = createTempGitRepo(iso.tmp, 'e2e-repo', 'main');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const root = 1;\n', 'utf8');
        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'add src']);
        // Introduce uncommitted dirty file in main repo
        fs.writeFileSync(path.join(repoDir, 'dirty-note.txt'), 'uncommitted draft\n', 'utf8');

        const wsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'M5 E2E WS',
          repoPath: repoDir,
        });
        assert.equal(wsRes.status, 201);
        const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;

        const agPlannerRes = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
          id: 'ag_planner',
          displayName: 'Planner Codex',
          adapterId: 'codex',
        });
        assert.equal(agPlannerRes.status, 201);
        const agPlanner = RosterAgentResponseSchema.parse(agPlannerRes.body).agent;

        const agExecRes = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
          displayName: 'Executor OpenCode',
          adapterId: 'opencode',
        });
        assert.equal(agExecRes.status, 201);
        const agExec = RosterAgentResponseSchema.parse(agExecRes.body).agent;

        fs.writeFileSync(
          scenarioFile,
          JSON.stringify({
            codex: {
              scenario: 'planner-mcp',
              proposePlan: {
                title: 'Feature Plan',
                summary: 'Implement feature via DAG',
                subtasks: [
                  {
                    id: 'st_feat',
                    title: 'Implement feature.ts',
                    prompt: '[scenario:worktree-edit] [edit:src/feature.ts] Create feature module',
                    assigneeRosterId: agExec.id,
                    allowPaths: ['src/feature.ts'],
                    verifyCommand: 'node -e "process.exit(0)"',
                  },
                ],
              },
            },
            opencode: {
              scenario: 'worktree-edit',
            },
          }),
          'utf8',
        );

        const chRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Feature Planner',
          plannerAgentId: agPlanner.id,
        });
        assert.equal(chRes.status, 201);
        const plannerCh = ChannelResponseSchema.parse(chRes.body).channel;

        // PATCH /api/channels/:id must reject group-only fields on planner channel with 400
        const patchPlannerErr = await m3Api<ApiErrorBody>(
          handle,
          'PATCH',
          `/api/channels/${plannerCh.id}`,
          {
            defaultResponderMode: 'auto',
          },
        );
        assert.equal(patchPlannerErr.status, 400);
        assert.equal(patchPlannerErr.body.code, 'INVALID_CHANNEL_TYPE');

        // 1. User posts message to planner channel -> triggers Planner wakeup -> propose_plan
        const postRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${plannerCh.id}/messages`,
          {
            content: 'Build src/feature.ts',
          },
        );
        assert.equal(postRes.status, 201);
        const postBody = PostChannelMessageResponseSchema.parse(postRes.body);
        assert.equal(postBody.triggeredTurnLoop, true);

        let proposedPlan: ExecutionPlan | undefined;
        await waitUntil(async () => {
          const res = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/plans`);
          const list = ListPlansResponseSchema.parse(res.body).plans;
          if (list.length === 1 && list[0]!.status === 'awaiting_approval') {
            proposedPlan = list[0];
            return true;
          }
          return false;
        });
        assert.ok(proposedPlan !== undefined);

        // 2. Approve without baselineMode on dirty repo -> 409 DIRTY_WORKING_TREE
        const dirtyErr = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/approve`,
          {},
        );
        assert.equal(dirtyErr.status, 409);
        assert.equal(dirtyErr.body.code, 'DIRTY_WORKING_TREE');
        const dirtyDetails = dirtyErr.body.details as { changedFiles?: string[] } | undefined;
        assert.ok(Array.isArray(dirtyDetails?.changedFiles));
        assert.ok(dirtyDetails.changedFiles.includes('dirty-note.txt'));

        // 3. Approve with dirty_snapshot -> main repo stays untouched while integration worktree starts
        const approveRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/approve`,
          { baselineMode: 'dirty_snapshot' },
        );
        assert.equal(approveRes.status, 200);
        const approved = ApprovePlanResponseSchema.parse(approveRes.body);
        assert.equal(approved.plan.status, 'running');
        assert.equal(approved.plan.baselineMode, 'dirty_snapshot');
        assert.ok(approved.plan.dirtySnapshotCommit !== null);
        assert.match(gitSync(repoDir, ['status', '--porcelain']), /\?\? dirty-note\.txt/);

        // 4. Wait for DAG execution -> review -> submit_final_delivery -> ready_to_merge
        await waitUntil(async () => {
          const res = await m3Api<unknown>(handle, 'GET', `/api/plans/${proposedPlan!.id}`);
          const detail = PlanDetailResponseSchema.parse(res.body);
          return detail.plan.status === 'ready_to_merge';
        }, 25_000);

        const detailRes = await m3Api<unknown>(handle, 'GET', `/api/plans/${proposedPlan.id}`);
        assert.equal(detailRes.status, 200);
        const detail = PlanDetailResponseSchema.parse(detailRes.body);
        assert.equal(detail.plan.status, 'ready_to_merge');
        assert.equal(detail.subtasks.length, 1);
        assert.equal(detail.subtasks[0]!.status, 'merged');
        assert.equal(detail.runs.length, 1);
        assert.equal(detail.runs[0]!.verifyExitCode, 0);

        // 5. Inspect plan diff, subtask diff, subtask logs, and create-pr
        const planDiffRes = await m3Api<unknown>(
          handle,
          'GET',
          `/api/plans/${proposedPlan.id}/diff`,
        );
        assert.equal(planDiffRes.status, 200);
        const planDiff = PlanDiffResponseSchema.parse(planDiffRes.body);
        assert.ok(planDiff.files.some((f) => f.path === 'src/feature.ts'));

        const stDiffRes = await m3Api<unknown>(handle, 'GET', '/api/subtasks/st_feat/diff');
        assert.equal(stDiffRes.status, 200);
        const stDiff = PlanDiffResponseSchema.parse(stDiffRes.body);
        assert.equal(stDiff.subtaskId, 'st_feat');

        const stLogsRes = await m3Api<unknown>(
          handle,
          'GET',
          '/api/subtasks/st_feat/logs?tailLines=50',
        );
        assert.equal(stLogsRes.status, 200);
        const stLogs = SubtaskLogsResponseSchema.parse(stLogsRes.body);
        assert.equal(stLogs.subtaskId, 'st_feat');
        assert.ok(stLogs.entries.length > 0);

        const gate1 = await preparePlanMergeGateHttp(handle, proposedPlan.id, ws.id);
        const prRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/create-pr`,
          {
            title: 'Feature PR',
            draft: true,
            ...gate1,
          },
        );
        assert.equal(prRes.status, 200);
        const prBody = CreatePlanPrResponseSchema.parse(prRes.body);
        assert.equal(prBody.prNumber, 99);
        assert.ok(prInvocations.some((i) => i.command === 'gh'));

        // 6. Clean dirty-note.txt before merging integration back into main
        fs.unlinkSync(path.join(repoDir, 'dirty-note.txt'));
        const mergeRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/merge`,
          {
            strategy: 'merge_commit',
            cleanupWorktrees: true,
            ...gate1,
          },
        );
        assert.equal(mergeRes.status, 200);
        const merged = MergePlanResponseSchema.parse(mergeRes.body);
        assert.equal(merged.plan.status, 'merged');
        assert.ok(merged.cleanedWorktreePaths.length >= 1);
        assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature.ts')), true);
        assert.equal(fs.existsSync(approved.integrationWorktree.worktreePath), false);

        stopWs();
        const wsFrames = await framesPromise;
        const wsTypes = new Set(wsFrames.map((f: EventEnvelope) => f.event_type));
        for (const expected of [
          'plan.created',
          'plan.planner_wakeup',
          'worktree.integration_created',
          'plan.status_changed',
          'worktree.subtask_created',
          'subtask.status_changed',
          'subtask_run.started',
          'subtask_run.finished',
          'subtask.review_recorded',
          'worktree.cleaned',
          'plan.pr_created',
          'plan.merged',
        ]) {
          assert.ok(
            wsTypes.has(expected),
            `WS must deliver ${expected}; got ${[...wsTypes].join(', ')}`,
          );
        }
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('supports steering routes (pause/resume/cancel, subtask pause/continue/reassign), rate_limited preservation, allow_paths guard, RequirementCard handoff, and non-planner /mcp -32601', async () => {
      const iso = makeIsolatedEnv('ad-m5plan-steer-');
      let bundle: M5RuntimeBundle | undefined;
      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: iso.env,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: iso.env,
            userHomeDir: iso.home,
            wakeupDebounceMs: 25,
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle !== undefined);
        await bundle.presets.whenIdle();

        const repoDir = createTempGitRepo(iso.tmp, 'steer-repo', 'main');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const v = 0;\n', 'utf8');
        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'add app']);

        const ws = WorkspaceResponseSchema.parse(
          (await m3Api(handle, 'POST', '/api/workspaces', { name: 'Steer WS', repoPath: repoDir }))
            .body,
        ).workspace;
        const agPlanner = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_steer_pln',
              displayName: 'Planner',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;
        const agExec = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_steer_exec',
              displayName: 'Exec',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;
        const agBackup = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_steer_bak',
              displayName: 'Backup Exec',
              adapterId: 'opencode',
            })
          ).body,
        ).agent;

        const plannerCh = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title: '# Steer Planner',
              plannerAgentId: agPlanner.id,
            })
          ).body,
        ).channel;
        ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'group',
              title: '# Design Room',
              members: [{ rosterAgentId: agExec.id }],
            })
          ).body,
        );

        // 1. Test rate_limited preservation + subtask continue + pause/resume/reassign + cancel
        const planRate = handle.store.repos.executionPlans.create({
          id: 'plan_steer_1',
          workspaceId: ws.id,
          plannerChannelId: plannerCh.id,
          plannerAgentId: agPlanner.id,
          title: 'Steering & Rate Limit Plan',
          summary: 'Verify steering + rate_limited preservation',
          status: 'awaiting_approval',
        });
        handle.store.repos.channels.update(plannerCh.id, { activePlanId: planRate.id });
        handle.store.repos.subtasks.create({
          id: 'st_rate',
          planId: planRate.id,
          title: 'Rate limited subtask',
          prompt: '[scenario:rate-limit] Hit rate limit',
          assigneeRosterId: agExec.id,
          allowPaths: ['src/app.ts'],
        });
        handle.store.repos.subtasks.create({
          id: 'st_hang',
          planId: planRate.id,
          title: 'Hanging subtask',
          prompt: '[scenario:hang] Wait for pause/cancel',
          assigneeRosterId: agExec.id,
          allowPaths: ['src/app.ts'],
        });

        const approveRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${planRate.id}/approve`,
          {},
        );
        assert.equal(approveRes.status, 200);

        await waitUntil(async () => {
          const d = PlanDetailResponseSchema.parse(
            (await m3Api(handle, 'GET', `/api/plans/${planRate.id}`)).body,
          );
          const r = d.subtasks.find((s) => s.id === 'st_rate');
          const h = d.subtasks.find((s) => s.id === 'st_hang');
          return r?.status === 'rate_limited' && h?.status === 'running';
        });

        const beforeContinue = PlanDetailResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/plans/${planRate.id}`)).body,
        );
        const rateSubtask = beforeContinue.subtasks.find((s) => s.id === 'st_rate')!;
        assert.ok(rateSubtask.subtaskWorktreePath !== null);
        assert.equal(fs.existsSync(rateSubtask.subtaskWorktreePath), true);
        assert.ok(rateSubtask.cliSessionId !== null);

        // Pause & resume st_hang
        const pauseStRes = await m3Api<unknown>(handle, 'POST', '/api/subtasks/st_hang/pause', {
          reason: 'User pause',
        });
        assert.equal(pauseStRes.status, 200);
        assert.equal(SubtaskMutationResponseSchema.parse(pauseStRes.body).subtask.status, 'paused');

        // Pause & resume plan
        const pausePlanRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${planRate.id}/pause`,
          {
            reason: 'Hold',
          },
        );
        assert.equal(pausePlanRes.status, 200);
        assert.equal(
          PlanStateMutationResponseSchema.parse(pausePlanRes.body).plan.status,
          'paused',
        );

        const resumePlanRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${planRate.id}/resume`,
          {},
        );
        assert.equal(resumePlanRes.status, 200);
        assert.equal(
          PlanStateMutationResponseSchema.parse(resumePlanRes.body).plan.status,
          'running',
        );

        // Continue rate_limited subtask with new prompt (reuses same worktree!)
        const contRes = await m3Api<unknown>(handle, 'POST', '/api/subtasks/st_rate/continue', {
          prompt: '[scenario:worktree-edit] [edit:src/app.ts] Complete edit after rate limit',
        });
        assert.equal(contRes.status, 200);
        SubtaskMutationResponseSchema.parse(contRes.body);

        await waitUntil(async () => {
          const d = PlanDetailResponseSchema.parse(
            (await m3Api(handle, 'GET', `/api/plans/${planRate.id}`)).body,
          );
          return d.subtasks.find((s) => s.id === 'st_rate')?.status === 'awaiting_review';
        });

        // Reassign st_hang to backup agent and then cancel plan
        await m3Api(handle, 'POST', '/api/subtasks/st_hang/pause', {});
        const reassignRes = await m3Api<unknown>(handle, 'POST', '/api/subtasks/st_hang/reassign', {
          assigneeRosterId: agBackup.id,
          prompt: '[scenario:hang] Backup waits',
          keepChanges: false,
        });
        assert.equal(reassignRes.status, 200);
        assert.equal(
          SubtaskMutationResponseSchema.parse(reassignRes.body).subtask.assigneeRosterId,
          agBackup.id,
        );

        const cancelRes = await m3Api<unknown>(handle, 'POST', `/api/plans/${planRate.id}/cancel`, {
          reason: 'Abort test plan',
          cleanupWorktrees: true,
        });
        assert.equal(cancelRes.status, 200);
        const cancelled = CancelPlanResponseSchema.parse(cancelRes.body);
        assert.equal(cancelled.plan.status, 'cancelled');
        assert.ok(cancelled.cleanedWorktreePaths.length >= 1);

        // 2. Test allow-paths-violation guard on subtask execution + RequirementCard handoff startPlannerTurn
        const planViolation = handle.store.repos.executionPlans.create({
          id: 'plan_viol_1',
          workspaceId: ws.id,
          plannerChannelId: plannerCh.id,
          plannerAgentId: agPlanner.id,
          title: 'Violation Guard Plan',
          summary: 'Test allow_paths violation',
          status: 'awaiting_approval',
        });
        handle.store.repos.channels.update(plannerCh.id, { activePlanId: planViolation.id });
        handle.store.repos.subtasks.create({
          id: 'st_viol',
          planId: planViolation.id,
          title: 'Out of scope subtask',
          prompt: '[scenario:allow-paths-violation] Write outside allowPaths',
          assigneeRosterId: agExec.id,
          allowPaths: ['src/app.ts'],
        });
        await m3Api(handle, 'POST', `/api/plans/${planViolation.id}/approve`, {});
        await waitUntil(async () => {
          const d = PlanDetailResponseSchema.parse(
            (await m3Api(handle, 'GET', `/api/plans/${planViolation.id}`)).body,
          );
          return d.subtasks[0]?.status === 'failed';
        });
        const violDetail = PlanDetailResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/plans/${planViolation.id}`)).body,
        );
        assert.ok(violDetail.runs[0]!.outOfScopePaths.length > 0);
        await m3Api(handle, 'POST', `/api/plans/${planViolation.id}/cancel`, {});

        // 3. Test create-pr error mapping when remote missing (400 PR_CREATION_FAILED)
        const wtErr = await bundle!.worktreeManager.createIntegrationWorktree({
          planId: 'plan_pr_err',
          repoPath: repoDir,
        });
        seedPlanWt(wtErr.integrationWorktreePath, repoDir, 'plan_pr_err', 'err-pr.ts');
        const planPrErr = handle.store.repos.executionPlans.create({
          id: 'plan_pr_err',
          workspaceId: ws.id,
          plannerChannelId: plannerCh.id,
          plannerAgentId: agPlanner.id,
          title: 'PR Error Plan',
          summary: 'No origin remote',
          status: 'ready_to_merge',
          targetBranch: 'main',
          baseRef: wtErr.baseCommit,
          baselineMode: 'clean_head',
          integrationBranch: wtErr.integrationBranch,
          integrationWorktreePath: wtErr.integrationWorktreePath,
        });
        const gateErr = await preparePlanMergeGateHttp(handle, planPrErr.id, ws.id);
        const prErrRes = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/plans/${planPrErr.id}/create-pr`,
          gateErr,
        );
        assert.equal(prErrRes.status, 400);
        assert.equal(prErrRes.body.code, 'PR_CREATION_FAILED');

        // 5. Test non-planner /mcp -32601 enforcement
        const execRunRes = await m3Api<{ runId: string; sessionId: string }>(
          handle,
          'POST',
          '/api/driver-runs',
          { adapterId: 'claude-code', prompt: '[scenario:hang] hold session' },
        );
        assert.equal(execRunRes.status, 202);
        const cfgPath = path.join(
          handle.paths.sessionsDir,
          execRunRes.body.sessionId,
          'mcp-config.json',
        );
        await waitUntil(() => fs.existsSync(cfgPath));
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
          mcpServers: Record<string, { headers: Record<string, string> }>;
        };
        const execToken = (
          cfg.mcpServers['agent-delegate']?.headers['Authorization'] ?? ''
        ).replace(/^Bearer /, '');
        const rpcBlocked = await rawM3HttpRequest(handle, {
          method: 'POST',
          path: '/mcp',
          headers: {
            Authorization: `Bearer ${execToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: { name: 'propose_plan', arguments: {} },
          }),
        });
        assert.equal(rpcBlocked.status, 200);
        const rpcBody = JSON.parse(rpcBlocked.text) as { error?: { code: number } };
        assert.equal(rpcBody.error?.code, -32601);
        await m3Api(handle, 'POST', `/api/driver-runs/${execRunRes.body.runId}/abort`, {});
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('claude-code Planner + claude-code Executor: disposeSubtaskSession during review_subtask does not SIGTERM live Planner, cwd stays repoPath, and Planner DriverRun completes cleanly', async () => {
      const iso = makeIsolatedEnv('ad-m5plan-cc-');
      const scenarioFile = path.join(iso.tmp, 'claude-planner-scenario.json');
      const e2eEnv: NodeJS.ProcessEnv = {
        ...iso.env,
        FAKE_CLI_SCENARIO_FILE: scenarioFile,
      };
      let bundle: M5RuntimeBundle | undefined;

      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: e2eEnv,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: e2eEnv,
            userHomeDir: iso.home,
            wakeupDebounceMs: 25,
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle !== undefined);
        await bundle.presets.whenIdle();

        const repoDir = createTempGitRepo(iso.tmp, 'cc-repo', 'main');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const base = 1;\n', 'utf8');
        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'add src']);

        const ws = WorkspaceResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/workspaces', {
              name: 'CC Planner WS',
              repoPath: repoDir,
            })
          ).body,
        ).workspace;

        const agPlanner = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_cc_planner',
              displayName: 'Planner Claude',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;

        const agExec = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_cc_exec',
              displayName: 'Executor Claude',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;

        fs.writeFileSync(
          scenarioFile,
          JSON.stringify({
            'claude-code': {
              scenario: 'planner-mcp',
              proposePlan: {
                title: 'Claude Planner + Executor Plan',
                summary:
                  'Verify claude-code planner survives disposeSubtaskSession & merge into integration worktree',
                subtasks: [
                  {
                    id: 'st_cc_feat',
                    title: 'Implement claude_feature.ts',
                    prompt:
                      '[scenario:worktree-edit] [edit:src/claude_feature.ts] Create feature module',
                    assigneeRosterId: agExec.id,
                    allowPaths: ['src/claude_feature.ts'],
                    verifyCommand: 'node -e "process.exit(0)"',
                  },
                ],
              },
            },
          }),
          'utf8',
        );

        const plannerCh = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title: '# Claude Planner',
              plannerAgentId: agPlanner.id,
            })
          ).body,
        ).channel;

        // 1. User message triggers Planner turn 1 -> propose_plan
        const postRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${plannerCh.id}/messages`,
          {
            content: 'Build src/claude_feature.ts',
          },
        );
        assert.equal(postRes.status, 201);

        let proposedPlan: ExecutionPlan | undefined;
        await waitUntil(async () => {
          const res = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/plans`);
          const list = ListPlansResponseSchema.parse(res.body).plans;
          if (list.length === 1 && list[0]!.status === 'awaiting_approval') {
            proposedPlan = list[0];
            return true;
          }
          return false;
        });
        assert.ok(proposedPlan !== undefined);

        // 2. Approve -> subtask runs -> Planner wakeup -> review_subtask('accept_and_merge') -> submit_final_delivery
        const approveRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/approve`,
          {},
        );
        assert.equal(approveRes.status, 200);

        await waitUntil(async () => {
          const res = await m3Api<unknown>(handle, 'GET', `/api/plans/${proposedPlan!.id}`);
          const detail = PlanDetailResponseSchema.parse(res.body);
          return detail.plan.status === 'ready_to_merge';
        }, 25_000);

        // Wait for the live Planner wakeup turn to finish completely (post-turn verifyAllowPaths + room session update)
        await bundle.orchestrator.whenIdle();

        const detail = PlanDetailResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/plans/${proposedPlan.id}`)).body,
        );
        assert.equal(detail.plan.status, 'ready_to_merge');
        assert.equal(detail.subtasks.length, 1);
        assert.equal(detail.subtasks[0]!.status, 'merged');
        assert.ok(detail.plan.integrationWorktreePath !== null);
        assert.equal(
          fs.existsSync(path.join(detail.plan.integrationWorktreePath, 'src', 'claude_feature.ts')),
          true,
          'integration worktree must receive the merged subtask file',
        );

        // 3. Assert EVERY Planner DriverRun finished 'completed' cleanly (no SIGTERM, no allow_paths_violation)
        const events = await listEvents(handle);
        const plannerRunIds = new Set<string>();
        for (const ev of events) {
          if (ev.channel_id !== plannerCh.id || !ev.event_type.startsWith('run.')) {
            continue;
          }
          const payload = ev.payload as { runId?: unknown; sessionId?: unknown };
          if (
            typeof payload.sessionId === 'string' &&
            payload.sessionId.startsWith('pln_') &&
            typeof payload.runId === 'string'
          ) {
            plannerRunIds.add(payload.runId);
          }
        }
        assert.ok(
          plannerRunIds.size >= 2,
          `Expected >= 2 Planner runs (propose + review/delivery), got ${plannerRunIds.size}`,
        );

        const expectedRepoCwd = fs.realpathSync(repoDir);
        const plannerNativeSessionIds = new Set<string>();
        for (const runId of plannerRunIds) {
          const runRes = await m3Api<unknown>(handle, 'GET', `/api/driver-runs/${runId}`);
          assert.equal(runRes.status, 200);
          const runDetail = DriverRunDetailResponseSchema.parse(runRes.body);
          assert.equal(
            runDetail.status,
            'completed',
            `Planner run ${runId} must complete cleanly; got status=${runDetail.status} error=${String(runDetail.error)}`,
          );
          assert.equal(runDetail.error, null);
          assert.ok(runDetail.nativeSessionId !== null && runDetail.nativeSessionId.length > 0);
          plannerNativeSessionIds.add(runDetail.nativeSessionId);

          assert.ok(runDetail.logPath !== null && fs.existsSync(runDetail.logPath));
          const initLine = fs
            .readFileSync(runDetail.logPath, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as { type?: string; subtype?: string; cwd?: string })
            .find((obj) => obj.type === 'system' && obj.subtype === 'init');
          assert.ok(
            initLine !== undefined && typeof initLine.cwd === 'string',
            'fake-claude must record init cwd',
          );
          assert.equal(
            fs.realpathSync(initLine.cwd),
            expectedRepoCwd,
            `Planner run ${runId} cwd must stay workspace repoPath across all turns`,
          );
        }
        assert.equal(
          plannerNativeSessionIds.size,
          1,
          'Planner turns must resume the same nativeSessionId across propose_plan and post-approve wakeups',
        );

        // 4. Final merge into main repo succeeds
        const gateClaude = await preparePlanMergeGateHttp(handle, proposedPlan.id, ws.id);
        const mergeRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${proposedPlan.id}/merge`,
          {
            strategy: 'merge_commit',
            cleanupWorktrees: true,
            ...gateClaude,
          },
        );
        assert.equal(mergeRes.status, 200);
        assert.equal(fs.existsSync(path.join(repoDir, 'src', 'claude_feature.ts')), true);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('AUD-P1-05, AUD-P1-16 (Planner) & AUD-P2-02: Planner /skill single-turn mount/unmount, create-pr cleanupWorktrees 409 WORKTREE_CLEANED, and DELETE /api/workspaces/:id guard + worktree cleanup', async () => {
      const iso = makeIsolatedEnv('ad-m5plan-m2-');
      let bundle: M5RuntimeBundle | undefined;
      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: iso.env,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: iso.env,
            userHomeDir: iso.home,
            wakeupDebounceMs: 25,
            prCommandRunner: async (inv) => {
              if (inv.command === 'gh') {
                return {
                  exitCode: 0,
                  stdout: 'https://github.com/org/repo/pull/101\n',
                  stderr: '',
                };
              }
              return { exitCode: 0, stdout: '', stderr: '' };
            },
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle !== undefined);
        await bundle.presets.waitForStartup(5000);
        await bundle.presets.whenIdle();

        const repoDir = createTempGitRepo(iso.tmp, 'm2-route-repo', 'main');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');
        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'add app']);

        const ws = WorkspaceResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/workspaces', {
              name: 'M2 Plan WS',
              repoPath: repoDir,
            })
          ).body,
        ).workspace;
        const agPlanner = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              id: 'ag_m2_pln',
              displayName: 'Planner M2',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;
        const skillName = 'planner-tdd';
        const skillDir = path.join(handle.paths.skillsDir, skillName);
        fs.mkdirSync(skillDir, { recursive: true });
        const skillMd = path.join(skillDir, 'SKILL.md');
        fs.writeFileSync(skillMd, '# Planner TDD Skill\n', 'utf8');
        const skillTdd = handle.store.repos.skillsIndex.create({
          id: 'sk_pln_tdd',
          name: skillName,
          skillMdPath: skillMd,
          source: 'builtin',
        });

        const plannerCh = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title: '# M2 Planner',
              plannerAgentId: agPlanner.id,
            })
          ).body,
        ).channel;

        // 1. Planner channel /planner-tdd message mounts skill on Turn 1, then unmounts on Turn 2 without /planner-tdd
        const msg1Res = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${plannerCh.id}/messages`,
          {
            content: `Plan this carefully using /${skillName}`,
          },
        );
        assert.equal(msg1Res.status, 201);
        assert.deepEqual((msg1Res.body as { mentionedSkillIds?: string[] }).mentionedSkillIds, [
          skillTdd.id,
        ]);

        await waitUntil(async () => {
          const evs = await listEvents(handle);
          return evs.some((e) => e.channel_id === plannerCh.id && e.event_type === 'run.completed');
        });
        await bundle.orchestrator.whenIdle();

        const plannerSandbox = path.join(
          handle.paths.sessionsDir,
          `pln_${plannerCh.id}_${agPlanner.id}`,
        );
        assert.equal(fs.existsSync(path.join(plannerSandbox, 'skills', skillName)), true);

        const msg2Res = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${plannerCh.id}/messages`,
          {
            content: 'Follow up without skill token',
          },
        );
        assert.equal(msg2Res.status, 201);
        await waitUntil(async () => {
          const evs = await listEvents(handle);
          return (
            evs.filter((e) => e.channel_id === plannerCh.id && e.event_type === 'run.completed')
              .length >= 2
          );
        });
        await bundle.orchestrator.whenIdle();
        assert.equal(fs.existsSync(path.join(plannerSandbox, 'skills', skillName)), false);

        // 2. AUD-P2-02: create-pr with cleanupWorktrees: true clears integration fields -> 409 WORKTREE_CLEANED
        const wt = await bundle.worktreeManager.createIntegrationWorktree({
          planId: 'plan_m2_pr',
          repoPath: repoDir,
        });
        seedPlanWt(wt.integrationWorktreePath, repoDir, 'plan_m2_pr', 'pr-m2.ts');
        const planPr = handle.store.repos.executionPlans.create({
          id: 'plan_m2_pr',
          workspaceId: ws.id,
          plannerChannelId: plannerCh.id,
          plannerAgentId: agPlanner.id,
          title: 'Cleanup PR Plan',
          summary: 'Verify cleanupWorktrees clears integration refs',
          status: 'ready_to_merge',
          targetBranch: 'main',
          baseRef: wt.baseCommit,
          baselineMode: 'clean_head',
          integrationBranch: wt.integrationBranch,
          integrationWorktreePath: wt.integrationWorktreePath,
        });

        const gatePr = await preparePlanMergeGateHttp(handle, planPr.id, ws.id);
        const prRes = await m3Api<unknown>(handle, 'POST', `/api/plans/${planPr.id}/create-pr`, {
          cleanupWorktrees: true,
          ...gatePr,
        });
        assert.equal(prRes.status, 200);
        const prParsed = CreatePlanPrResponseSchema.parse(prRes.body);
        assert.equal(prParsed.plan.integrationWorktreePath, null);
        assert.equal(prParsed.plan.integrationBranch, null);
        assert.equal(fs.existsSync(wt.integrationWorktreePath), false);

        const diffCleaned = await m3Api<ApiErrorBody>(
          handle,
          'GET',
          `/api/plans/${planPr.id}/diff`,
        );
        assert.equal(diffCleaned.status, 409);
        assert.equal(diffCleaned.body.code, 'WORKTREE_CLEANED');

        const mergeCleaned = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/plans/${planPr.id}/merge`,
          {},
        );
        assert.equal(mergeCleaned.status, 409);
        assert.equal(mergeCleaned.body.code, 'WORKTREE_CLEANED');

        const prCleaned = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/plans/${planPr.id}/create-pr`,
          {},
        );
        assert.equal(prCleaned.status, 409);
        assert.equal(prCleaned.body.code, 'WORKTREE_CLEANED');

        // 3. AUD-P1-05: DELETE /api/workspaces/:id returns 409 WORKSPACE_IN_USE while ready_to_merge plan exists,
        // then cleans leftover worktrees/branches once cancelled.
        const delBlocked = await m3Api<ApiErrorBody>(handle, 'DELETE', `/api/workspaces/${ws.id}`);
        assert.equal(delBlocked.status, 409);
        assert.equal(delBlocked.body.code, 'WORKSPACE_IN_USE');

        const wt2 = await bundle.worktreeManager.createIntegrationWorktree({
          planId: 'plan_m2_ws_del',
          repoPath: repoDir,
        });
        handle.store.repos.executionPlans.create({
          id: 'plan_m2_ws_del',
          workspaceId: ws.id,
          plannerChannelId: plannerCh.id,
          plannerAgentId: agPlanner.id,
          title: 'Leftover Plan',
          summary: 'Failed with leftover worktree',
          status: 'failed',
          targetBranch: 'main',
          baseRef: wt2.baseCommit,
          baselineMode: 'clean_head',
          integrationBranch: wt2.integrationBranch,
          integrationWorktreePath: wt2.integrationWorktreePath,
        });
        await m3Api(handle, 'POST', `/api/plans/${planPr.id}/cancel`, { cleanupWorktrees: false });

        const delOk = await m3Api<unknown>(handle, 'DELETE', `/api/workspaces/${ws.id}`);
        assert.equal(delOk.status, 200);
        assert.equal(fs.existsSync(wt2.integrationWorktreePath), false);
        assert.equal(gitSync(repoDir, ['branch', '--list', '*plan_m2_ws_del*']).trim(), '');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });
  },
);
