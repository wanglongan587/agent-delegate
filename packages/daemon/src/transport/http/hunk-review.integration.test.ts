// M1 验收台 daemon 契约测试（07-FINAL-DESIGN §7：hunk 决定 / 合入语义 / 冲突前置检测）。
// 先写契约测试（红），再实现。覆盖：
//  - POST /api/plans/:id/hunks/:hunkId/decision（accept/reject/clear、404 未知键、409 非待验收态）
//  - GET /api/plans/:id/review（decisions + mergeReadiness：mainAhead / conflictFiles）
//  - mergePlan 按被拒 hunk 跳过：main 只含接受部分；被拒 hunk 仍留集成工作树；工作树保留
//  - 失配决定 409 HUNK_DECISION_ORPHANED；不支持的 strategy 409 HUNK_SKIP_UNSUPPORTED
//  - 无决定时合入行为零回归（工作树照常回收，skippedHunkCount=0）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApprovePlanResponseSchema,
  CancelPlanResponseSchema,
  ChannelResponseSchema,
  type ExecutionPlan,
  ListPlansResponseSchema,
  MergePlanResponseSchema,
  PlanDetailResponseSchema,
  PlanDiffResponseSchema,
  PlanReviewStateResponseSchema,
  PostChannelMessageResponseSchema,
  RosterAgentResponseSchema,
  SetHunkDecisionResponseSchema,
  WorkspaceResponseSchema,
  parsePlanDiffToScopedDiff,
  encodeHunkId,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import {
  cleanupDir,
  createTempGitRepo,
  m3Api,
  makeIsolatedEnv,
  preparePlanMergeGateHttp,
} from '@agent-delegate/test-kit';

interface ApiErrorBody {
  code: string;
  message: string;
  error: string;
  details?: unknown;
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 60));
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

const A_LINES = Array.from({ length: 40 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
const A_EDITED_LINES = [...A_LINES];
A_EDITED_LINES[1] = 'export const line2 = 2; // hunk-one';
A_EDITED_LINES[29] = 'export const line30 = 30; // hunk-two';

describe('M1 hunk review contract (07 §7)', { timeout: 240_000 }, () => {
  it('hunk decisions write back, merge skips rejected hunks and retains them in the integration worktree; readiness detects conflicts; orphan/unsupported fail honestly', async () => {
    const iso = makeIsolatedEnv('ad-m1-hunk-');
    const scenarioFile = path.join(iso.tmp, 'm1-scenario.json');
    const env: NodeJS.ProcessEnv = { ...iso.env, FAKE_CLI_SCENARIO_FILE: scenarioFile };
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({ env, userHomeDir: iso.home, wakeupDebounceMs: 25 })(
          ctx,
        );
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.whenIdle();

      const repoDir = createTempGitRepo(iso.tmp, 'm1-repo', 'main');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), A_LINES.join('\n'), 'utf8');
      fs.writeFileSync(path.join(repoDir, 'src', 'b.ts'), 'export const b = 1;', 'utf8');
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'seed a.ts and b.ts']);

      const wsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
        name: 'M1 WS',
        repoPath: repoDir,
      });
      const ws = WorkspaceResponseSchema.parse(wsRes.body).workspace;
      const plannerRes = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
        id: 'ag_planner',
        displayName: 'Planner',
        adapterId: 'codex',
      });
      const planner = RosterAgentResponseSchema.parse(plannerRes.body).agent;
      const execRes = await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
        displayName: 'Executor',
        adapterId: 'opencode',
      });
      const executor = RosterAgentResponseSchema.parse(execRes.body).agent;

      const writeScenario = (plan: unknown): void => {
        fs.writeFileSync(
          scenarioFile,
          JSON.stringify({
            codex: { scenario: 'planner-mcp', proposePlan: plan },
            opencode: { scenario: 'worktree-edit' },
          }),
          'utf8',
        );
      };

      const proposeAndApprove = async (
        title: string,
        subtasks: unknown[],
      ): Promise<{ plan: ExecutionPlan; integrationPath: string; channelId: string }> => {
        writeScenario({ title, summary: title, subtasks });
        const chRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title,
          plannerAgentId: planner.id,
        });
        const ch = ChannelResponseSchema.parse(chRes.body).channel;
        const postRes = await m3Api<unknown>(handle, 'POST', `/api/channels/${ch.id}/messages`, {
          content: '出一份执行计划',
        });
        assert.equal(PostChannelMessageResponseSchema.parse(postRes.body).triggeredTurnLoop, true);
        let plan: ExecutionPlan | undefined;
        await waitUntil(async () => {
          const list = ListPlansResponseSchema.parse(
            (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/plans`)).body,
          ).plans;
          plan = list.find((p) => p.plannerChannelId === ch.id && p.status === 'awaiting_approval');
          return plan !== undefined;
        });
        const approveRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/plans/${plan!.id}/approve`,
          {},
        );
        assert.equal(approveRes.status, 200);
        const approved = ApprovePlanResponseSchema.parse(approveRes.body);
        await waitUntil(async () => {
          const detail = PlanDetailResponseSchema.parse(
            (await m3Api<unknown>(handle, 'GET', `/api/plans/${plan!.id}`)).body,
          );
          return detail.plan.status === 'ready_to_merge';
        });
        return {
          plan: plan!,
          integrationPath: approved.integrationWorktree.worktreePath,
          channelId: ch.id,
        };
      };

      // ── 计划 1：a.ts 两个 hunk ─────────────────────────────────────────────
      const p1 = await proposeAndApprove('归一化重构', [
        {
          id: 'st_a',
          title: '改 a.ts',
          prompt: `[scenario:worktree-edit] [edit:src/a.ts] [content:${A_EDITED_LINES.join('\n')}] 改 a`,
          assigneeRosterId: executor.id,
          allowPaths: ['src/a.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ]);

      const diff1 = PlanDiffResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p1.plan.id}/diff`)).body,
      );
      const scoped1 = parsePlanDiffToScopedDiff(ws.id, 'git', 'all_plan', diff1);
      const fileA = scoped1.files.find((f) => f.filePath === 'src/a.ts');
      assert.ok(fileA && fileA.hunks.length === 2, 'a.ts must have exactly 2 hunks');
      const [hunk0, hunk1] = fileA.hunks;

      // GET review：初始无决定，readiness 干净
      const review0 = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p1.plan.id}/review`)).body,
      );
      assert.equal(review0.decisions.length, 0);
      assert.ok(review0.mergeReadiness !== null);
      assert.equal(review0.mergeReadiness.mainAhead, 0);
      assert.deepEqual(review0.mergeReadiness.conflictFiles, []);
      assert.equal(review0.mergeReadiness.conflictCheckSupported, true);

      // 非待验收态写决定 → 409（用计划 2 批准前验证；这里先验证未知键 404）
      const badKey = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId('legacy-src/nope.ts-0')}/decision`,
        { decision: 'accepted' },
      );
      assert.equal(badKey.status, 404);
      assert.equal(badKey.body.code, 'HUNK_NOT_FOUND');

      // 接受 hunk0、拒绝 hunk1（真实写回）
      const dec0 = await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk0!.hunkKey)}/decision`,
        { decision: 'accepted' },
      );
      assert.equal(dec0.status, 200);
      const dec0Body = SetHunkDecisionResponseSchema.parse(dec0.body);
      assert.equal(dec0Body.decision, 'accepted');
      assert.equal(dec0Body.decisions.length, 1);
      const dec1 = await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk1!.hunkKey)}/decision`,
        { decision: 'rejected' },
      );
      assert.equal(SetHunkDecisionResponseSchema.parse(dec1.body).decision, 'rejected');

      // clear 决定 → 回到未看（再拒绝回来，验证 null 语义）
      const decClear = await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk1!.hunkKey)}/decision`,
        { decision: null },
      );
      assert.equal(SetHunkDecisionResponseSchema.parse(decClear.body).decision, null);
      assert.equal(SetHunkDecisionResponseSchema.parse(decClear.body).decisions.length, 1); // 只剩 hunk0
      await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk1!.hunkKey)}/decision`,
        { decision: 'rejected' },
      );

      // BUG-09: 非法 :hunkId（非 base64url 字符或解码含控制字符）必须返回 400 VALIDATION_ERROR
      for (const badHunkId of ['legacy-.env.qa-0', 'invalid!!!hunk', 'A']) {
        const badRes = await m3Api<ApiErrorBody>(
          handle,
          'POST',
          `/api/plans/${p1.plan.id}/hunks/${encodeURIComponent(badHunkId)}/decision`,
          { decision: 'accepted' },
        );
        assert.equal(badRes.status, 400, `expected 400 for bad hunkId ${badHunkId}`);
        assert.equal(badRes.body.code, 'VALIDATION_ERROR');
      }

      // P2-1：批量接受标记服务端持久化（viaBulk），/review 返回 bulkAccepted，刷新/重进不丢失。
      await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk0!.hunkKey)}/decision`,
        { decision: 'accepted', viaBulk: true },
      );
      const reviewBulk = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p1.plan.id}/review`)).body,
      );
      assert.equal(reviewBulk.bulkAccepted, true, 'bulkAccepted must persist server-side');
      // 撤销批量标记（个别重新接受）→ bulkAccepted 回落
      await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk0!.hunkKey)}/decision`,
        { decision: 'accepted', viaBulk: false },
      );
      const reviewNoBulk = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p1.plan.id}/review`)).body,
      );
      assert.equal(
        reviewNoBulk.bulkAccepted,
        false,
        'bulkAccepted clears when no via-bulk accepted hunk remains',
      );

      // 合入：跳过被拒 hunk1
      const rev1 = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p1.plan.id}/review`)).body,
      );
      const mergeRes = await m3Api<unknown>(handle, 'POST', `/api/plans/${p1.plan.id}/merge`, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
        expectedIntegrationHeadSha: rev1.mergeReadiness!.integrationHeadSha,
        expectedTargetHeadSha: rev1.mergeReadiness!.targetHeadSha,
      });
      assert.equal(mergeRes.status, 200);
      const merged = MergePlanResponseSchema.parse(mergeRes.body);
      assert.equal(merged.plan.status, 'merged');
      assert.equal(merged.skippedHunkCount, 1);
      assert.ok(merged.retainedIntegrationWorktreePath !== null);
      const mainA = fs.readFileSync(path.join(repoDir, 'src', 'a.ts'), 'utf8');
      assert.ok(mainA.includes('hunk-one'), 'accepted hunk must land on main');
      assert.ok(!mainA.includes('hunk-two'), 'rejected hunk must be skipped on main');
      // 被拒 hunk 仍留在集成工作树（不丢弃）
      assert.ok(
        fs.existsSync(p1.integrationPath),
        'integration worktree must be retained when hunks were rejected',
      );
      const wtA = fs.readFileSync(path.join(p1.integrationPath, 'src', 'a.ts'), 'utf8');
      assert.ok(
        wtA.includes('hunk-one') && wtA.includes('hunk-two'),
        'rejected hunk stays in the worktree',
      );

      // 合入后写决定 → 409
      const afterMerge = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/plans/${p1.plan.id}/hunks/${encodeHunkId(hunk0!.hunkKey)}/decision`,
        { decision: 'rejected' },
      );
      assert.equal(afterMerge.status, 409);
      assert.equal(afterMerge.body.code, 'INVALID_PLAN_STATUS');

      // ── 计划 2：冲突前置检测 + 不支持策略 + 失配决定 ───────────────────────
      const p2 = await proposeAndApprove('冲突演练', [
        {
          id: 'st_b',
          title: '改 b.ts',
          prompt:
            '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 2; // plan] 改 b',
          assigneeRosterId: executor.id,
          allowPaths: ['src/b.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ]);

      // main 前进并制造冲突
      fs.writeFileSync(
        path.join(repoDir, 'src', 'b.ts'),
        'export const b = 999; // main ahead',
        'utf8',
      );
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'main ahead on b.ts']);

      const review2 = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p2.plan.id}/review`)).body,
      );
      assert.ok(review2.mergeReadiness !== null);
      assert.ok(review2.mergeReadiness.mainAhead >= 1, 'mainAhead must reflect main progress');
      assert.ok(
        review2.mergeReadiness.conflictFiles.includes('src/b.ts'),
        `conflictFiles must include src/b.ts; got ${JSON.stringify(review2.mergeReadiness.conflictFiles)}`,
      );

      // 有冲突时合入 → 409 MERGE_CONFLICT（既有行为不变）
      const conflictMerge = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/plans/${p2.plan.id}/merge`,
        {},
      );
      assert.equal(conflictMerge.status, 409);
      assert.equal(conflictMerge.body.code, 'MERGE_CONFLICT');

      // 设被拒决定后：squash 不支持 hunk 跳过 → 409 HUNK_SKIP_UNSUPPORTED
      const diff2 = PlanDiffResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${p2.plan.id}/diff`)).body,
      );
      const scoped2 = parsePlanDiffToScopedDiff(ws.id, 'git', 'all_plan', diff2);
      const bHunk = scoped2.files.find((f) => f.filePath === 'src/b.ts')?.hunks[0];
      assert.ok(bHunk);
      await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${p2.plan.id}/hunks/${encodeHunkId(bHunk.hunkKey)}/decision`,
        { decision: 'rejected' },
      );
      const unsupported = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/plans/${p2.plan.id}/merge`,
        { strategy: 'squash' },
      );
      assert.equal(unsupported.status, 409);
      assert.equal(unsupported.body.code, 'HUNK_SKIP_UNSUPPORTED');

      // 失配：把集成工作树里的 b.ts 还原为基线并提交 → diff 变空 → 被拒键失配
      fs.writeFileSync(path.join(p2.integrationPath, 'src', 'b.ts'), 'export const b = 1;', 'utf8');
      gitSync(p2.integrationPath, ['add', '-A']);
      gitSync(p2.integrationPath, [
        '-c',
        'user.name=M1',
        '-c',
        'user.email=m1@test.local',
        'commit',
        '-m',
        'revert b.ts to base',
      ]);
      const orphan = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/plans/${p2.plan.id}/merge`,
        {},
      );
      assert.equal(orphan.status, 409);
      assert.equal(orphan.body.code, 'HUNK_DECISION_ORPHANED');

      // 取消计划 2（放弃交付契约：cleanupWorktrees 回收）
      const cancelRes = await m3Api<unknown>(handle, 'POST', `/api/plans/${p2.plan.id}/cancel`, {
        cleanupWorktrees: true,
      });
      assert.equal(cancelRes.status, 200);
      const cancelled = CancelPlanResponseSchema.parse(cancelRes.body);
      assert.equal(cancelled.plan.status, 'cancelled');
      assert.ok(
        !fs.existsSync(p2.integrationPath),
        'integration worktree must be cleaned on cancel',
      );

      // ── 计划 3：无决定合入零回归（工作树照常回收） ─────────────────────────
      const p3 = await proposeAndApprove('零回归', [
        {
          id: 'st_c',
          title: '改 c.ts',
          prompt:
            '[scenario:worktree-edit] [edit:src/c.ts] [content:export const c = 3; // clean] 改 c',
          assigneeRosterId: executor.id,
          allowPaths: ['src/c.ts'],
          verifyCommand: 'node -e "process.exit(0)"',
        },
      ]);
      const { expectedIntegrationHeadSha, expectedTargetHeadSha } = await preparePlanMergeGateHttp(
        handle,
        p3.plan.id,
        ws.id,
      );
      const merge3 = MergePlanResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', `/api/plans/${p3.plan.id}/merge`, {
            expectedIntegrationHeadSha,
            expectedTargetHeadSha,
          })
        ).body,
      );
      assert.equal(merge3.skippedHunkCount, 0);
      assert.equal(merge3.retainedIntegrationWorktreePath, null);
      assert.ok(
        !fs.existsSync(p3.integrationPath),
        'no-decision merge must clean worktrees as before',
      );
      assert.ok(fs.readFileSync(path.join(repoDir, 'src', 'c.ts'), 'utf8').includes('clean'));
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
