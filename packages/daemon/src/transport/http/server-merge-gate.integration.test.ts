import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApprovePlanResponseSchema,
  ChannelResponseSchema,
  type EventEnvelope,
  type ExecutionPlan,
  ListPermissionsResponseSchema,
  ListPlansResponseSchema,
  MergePlanResponseSchema,
  PlanDetailResponseSchema,
  RosterAgentResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/contracts';
import type { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { reconcilePendingPermissionsOnStartup } from '../../application/plans/startup-reconciler.js';
import {
  cleanupDir,
  createTempGitRepo,
  m3Api,
  makeIsolatedEnv,
  preparePlanMergeGateHttp,
} from '@agent-delegate/test-kit';

interface ErrBody {
  code: string;
  message: string;
}
async function waitUntil(fn: () => Promise<boolean> | boolean, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timeout ${ms}ms`);
}

describe('Server Merge Gate & HighRiskDiffFuse REST contract', { timeout: 240_000 }, () => {
  it('enforces unreviewed hunks, forceMergeReason, dual Head SHA CAS, and HighRiskDiffFuse', async () => {
    const iso = makeIsolatedEnv('ad-srv-gate-');
    const scFile = path.join(iso.tmp, 'scenario.json');
    const env = { ...iso.env, FAKE_CLI_SCENARIO_FILE: scFile };
    let store: SqliteStore | undefined;
    let bundle: M5RuntimeBundle | undefined;
    const events: EventEnvelope[] = [];
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env,
      configureServer: (ctx) => {
        store = ctx.store;
        ctx.eventBus.addListener((ev) => events.push(ev));
        const cfg = m5ConfigureServer({ env, userHomeDir: iso.home, wakeupDebounceMs: 25 })(ctx);
        bundle = cfg.bundle;
        return cfg;
      },
    });
    try {
      await bundle!.presets.whenIdle();
      const repoDir = createTempGitRepo(iso.tmp, 'srv-gate-repo', 'main');
      execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir });
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'seed'], { cwd: repoDir });
      const ws = WorkspaceResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/workspaces', { name: 'G', repoPath: repoDir })).body,
      ).workspace;
      const planner = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'P',
            adapterId: 'codex',
          })
        ).body,
      ).agent;
      const exec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'E',
            adapterId: 'opencode',
          })
        ).body,
      ).agent;

      const runPlan = async (title: string, subtasks: unknown[]) => {
        const sc = {
          codex: { scenario: 'planner-mcp', proposePlan: { title, summary: title, subtasks } },
          opencode: { scenario: 'worktree-edit' },
        };
        fs.writeFileSync(scFile, JSON.stringify(sc), 'utf8');
        const ch = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title,
              plannerAgentId: planner.id,
            })
          ).body,
        ).channel;
        await m3Api(handle, 'POST', `/api/channels/${ch.id}/messages`, { content: '计划' });
        let plan: ExecutionPlan | undefined;
        await waitUntil(async () => {
          const all = ListPlansResponseSchema.parse(
            (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/plans`)).body,
          ).plans;
          return Boolean(
            (plan = all.find(
              (p) => p.plannerChannelId === ch.id && p.status === 'awaiting_approval',
            )),
          );
        });
        ApprovePlanResponseSchema.parse(
          (await m3Api(handle, 'POST', `/api/plans/${plan!.id}/approve`, {})).body,
        );
        await waitUntil(
          async () =>
            PlanDetailResponseSchema.parse(
              (await m3Api(handle, 'GET', `/api/plans/${plan!.id}`)).body,
            ).plan.status === 'ready_to_merge',
        );
        return plan!;
      };

      const p1 = await runPlan('Gate1', [
        {
          id: 'st_1',
          title: 'a',
          prompt: '[scenario:worktree-edit] [edit:src/a.ts] [content:export const a = 2;\n] a',
          assigneeRosterId: exec.id,
          allowPaths: ['src/a.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ]);
      const g1 = await preparePlanMergeGateHttp(handle, p1.id, ws.id);
      const badSha: { status: number; body: ErrBody } = await m3Api<ErrBody>(
        handle,
        'POST',
        `/api/plans/${p1.id}/merge`,
        {
          expectedIntegrationHeadSha: '0'.repeat(40),
          expectedTargetHeadSha: g1.expectedTargetHeadSha,
        },
      );
      assert.equal(badSha.status, 409);
      assert.equal(badSha.body.code, 'HEAD_SHA_MISMATCH');

      const sub1 = store!.repos.subtasks.listByPlan(p1.id)[0]!;
      store!.repos.subtaskRuns.update(store!.repos.subtaskRuns.listBySubtask(sub1.id)[0]!.id, {
        verifyExitCode: 2,
      });
      const shas1 = {
        expectedIntegrationHeadSha: g1.expectedIntegrationHeadSha,
        expectedTargetHeadSha: g1.expectedTargetHeadSha,
      };
      const vBlk: { status: number; body: ErrBody } = await m3Api<ErrBody>(
        handle,
        'POST',
        `/api/plans/${p1.id}/merge`,
        shas1,
      );
      assert.equal(vBlk.status, 409);
      assert.equal(vBlk.body.code, 'MERGE_GATE_BLOCKED');
      const ok1 = await m3Api(handle, 'POST', `/api/plans/${p1.id}/merge`, {
        ...shas1,
        forceMergeReason: 'Waived',
      });
      assert.equal(ok1.status, 200);
      assert.equal(MergePlanResponseSchema.parse(ok1.body).plan.status, 'merged');

      const p2 = await runPlan('Fuse2', [
        {
          id: 'st_2',
          title: 'ci',
          prompt:
            '[scenario:worktree-edit] [edit:.github/workflows/ci.yml] [content:name: CI\n] ci',
          assigneeRosterId: exec.id,
          allowPaths: ['.github/workflows/ci.yml'],
        },
      ]);
      for (const ep of ['merge', 'create-pr'] as const)
        assert.equal(
          (await m3Api<ErrBody>(handle, 'POST', `/api/plans/${p2.id}/${ep}`, shas1)).status,
          409,
        );
      const g2 = await preparePlanMergeGateHttp(handle, p2.id, ws.id);
      assert.equal(g2.highRiskFuse?.triggered, true);
      const shas2 = {
        expectedIntegrationHeadSha: g2.expectedIntegrationHeadSha,
        expectedTargetHeadSha: g2.expectedTargetHeadSha,
      };
      for (const ep of ['merge', 'create-pr'] as const) {
        const res: { status: number; body: ErrBody } = await m3Api<ErrBody>(
          handle,
          'POST',
          `/api/plans/${p2.id}/${ep}`,
          shas2,
        );
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'HIGH_RISK_DIFF_FUSE');
      }
      const pendingFuseList = ListPermissionsResponseSchema.parse(
        (await m3Api(handle, 'GET', '/api/permissions?status=pending')).body,
      ).requests;
      const fusePerm = pendingFuseList.find((r) => r.toolName === 'high_risk_diff_fuse');
      assert.ok(fusePerm !== undefined);
      assert.ok(
        events.some((e) => e.event_type === 'agent.permission_requested') &&
          events.some((e) => e.event_type === 'plan.high_risk_fuse_triggered'),
      );

      // BUG-02: high_risk_diff_fuse permission survives PermissionBroker.disposeAll & startup reconciliation
      // while plan is non-terminal, and rejects allow_session with 400 DECISION_NOT_ALLOWED.
      bundle!.permissionBroker.expireAllPending();
      const recCheck = reconcilePendingPermissionsOnStartup({
        permissionRequestsRepo: store!.repos.permissionRequests,
        processRunsRepo: store!.repos.processRuns,
        executionPlansRepo: store!.repos.executionPlans,
        eventBus: handle.eventBus,
        expireAll: true,
      });
      assert.equal(recCheck.expiredPermissionIds.includes(fusePerm.requestId), false);
      assert.equal(store!.repos.permissionRequests.findById(fusePerm.requestId)?.status, 'pending');
      const allowSessionRes = await m3Api<ErrBody>(
        handle,
        'POST',
        `/api/permissions/${fusePerm.requestId}/resolve`,
        { decision: 'allow_session' },
      );
      assert.equal(allowSessionRes.status, 400);
      assert.equal(allowSessionRes.body.code, 'DECISION_NOT_ALLOWED');
      assert.equal(store!.repos.permissionRequests.findById(fusePerm.requestId)?.status, 'pending');

      // BUG-01: post-merge worktree cleanup errors must NEVER cause 500 or Git/SQLite split-brain
      const origCleanup = bundle!.worktreeManager.cleanupPlanWorktrees.bind(
        bundle!.worktreeManager,
      );
      (
        bundle!.worktreeManager as { cleanupPlanWorktrees: typeof origCleanup }
      ).cleanupPlanWorktrees = async () => {
        throw new Error('EBUSY: simulated Windows directory lock after merge');
      };
      const mergedP2 = await m3Api(handle, 'POST', `/api/plans/${p2.id}/merge`, {
        ...shas2,
        highRiskFuseAck: true,
        highRiskFuseFingerprint: g2.highRiskFuse!.fingerprint,
      });
      (
        bundle!.worktreeManager as { cleanupPlanWorktrees: typeof origCleanup }
      ).cleanupPlanWorktrees = origCleanup;
      assert.equal(mergedP2.status, 200);
      const mergedP2Body = MergePlanResponseSchema.parse(mergedP2.body);
      assert.equal(mergedP2Body.plan.status, 'merged');
      assert.ok(mergedP2Body.plan.mergedAt !== null);
      assert.equal(
        store!.repos.permissionRequests.findById(fusePerm.requestId)?.status,
        'approved',
      );
      assert.equal(
        fs.existsSync(path.join(repoDir, '.github', 'workflows', 'ci.yml')),
        true,
        'merged commit must be present on target branch alongside SQLite status=merged',
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
