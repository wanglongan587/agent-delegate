// M5 ③ 契约测试（红→绿）：被拒 hunk **仍留在工作树**，重跑验证结果不变（07 §5.4）。
// 07 §5.4 原文：「合入前：按 hunk 接受/拒绝 → 部分合入；被拒绝的 hunk 仍留在工作树
// （不丢弃，重跑验证结果不变，下一轮可再处理）」。
// M1 已实现「不丢弃」；本文件补上「**重跑验证结果不变**」这条验证：
//   - 拒绝 hunk 前后，用**同一个 daemon 验证执行器**（DagOrchestrator.runVerifyCommand）
//     在集成工作树里跑**同一条 verifyCommand**，退出码与输出尾完全一致；
//   - 合入（跳过被拒 hunk）之后，保留的集成工作树仍含被拒内容，重跑仍然一致；
//   - main 上确实没有被拒 hunk（跳过语义 ≠ 丢弃语义的反面：只从交付里跳过）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApprovePlanResponseSchema,
  ChannelResponseSchema,
  type ExecutionPlan,
  ListPlansResponseSchema,
  MergePlanResponseSchema,
  PlanDetailResponseSchema,
  PlanDiffResponseSchema,
  PlanReviewStateResponseSchema,
  RosterAgentResponseSchema,
  WorkspaceResponseSchema,
  encodeHunkId,
  parsePlanDiffToScopedDiff,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { cleanupDir, createTempGitRepo, m3Api, makeIsolatedEnv } from '@agent-delegate/test-kit';

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Condition not met in time');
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

// 验证命令**依赖被拒 hunk 的内容**：被拒 hunk 若从工作树消失，重跑必然失败。
const VERIFY_REQUIRES_REJECTED_HUNK =
  "node -e \"const fs=require('fs');const t=fs.readFileSync('src/a.ts','utf8');process.stdout.write('markers='+(t.includes('hunk-one')?1:0)+(t.includes('hunk-two')?1:0));process.exit(t.includes('hunk-one')&&t.includes('hunk-two')?0:1)\"";

describe('M5 ③ 被拒 hunk 仍在工作树、重跑验证结果不变（07 §5.4）', { timeout: 240_000 }, () => {
  it('拒绝前后与合入后重跑同一条验证命令，退出码与输出完全一致；被拒内容始终留在集成工作树', async () => {
    const iso = makeIsolatedEnv('ad-m5-rerun-');
    const scenarioFile = path.join(iso.tmp, 'm5-rerun-scenario.json');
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

      const repoDir = createTempGitRepo(iso.tmp, 'm5-rerun-repo', 'main');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), A_LINES.join('\n'), 'utf8');
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'seed a.ts']);

      const ws = WorkspaceResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
            name: 'M5 WS',
            repoPath: repoDir,
          })
        ).body,
      ).workspace;
      const planner = RosterAgentResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
            id: 'ag_planner',
            displayName: 'Planner',
            adapterId: 'codex',
          })
        ).body,
      ).agent;
      const executor = RosterAgentResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', '/api/roster-agents', {
            displayName: 'Executor',
            adapterId: 'opencode',
          })
        ).body,
      ).agent;

      fs.writeFileSync(
        scenarioFile,
        JSON.stringify({
          codex: {
            scenario: 'planner-mcp',
            proposePlan: {
              title: '两处改动',
              summary: 'a.ts 两个 hunk',
              subtasks: [
                {
                  id: 'st_a',
                  title: '改 a.ts',
                  prompt: `[scenario:worktree-edit] [edit:src/a.ts] [content:${A_EDITED_LINES.join('\n')}] 改 a`,
                  assigneeRosterId: executor.id,
                  allowPaths: ['src/a.ts'],
                  verifyCommand: VERIFY_REQUIRES_REJECTED_HUNK,
                },
              ],
            },
          },
          opencode: { scenario: 'worktree-edit' },
        }),
        'utf8',
      );

      const ch = ChannelResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '两处改动',
            plannerAgentId: planner.id,
          })
        ).body,
      ).channel;
      await m3Api<unknown>(handle, 'POST', `/api/channels/${ch.id}/messages`, {
        content: '出一份执行计划',
      });

      let plan: ExecutionPlan | undefined;
      await waitUntil(async () => {
        const list = ListPlansResponseSchema.parse(
          (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${ws.id}/plans`)).body,
        ).plans;
        plan = list.find((p) => p.plannerChannelId === ch.id && p.status === 'awaiting_approval');
        return plan !== undefined;
      });
      const approved = ApprovePlanResponseSchema.parse(
        (await m3Api<unknown>(handle, 'POST', `/api/plans/${plan!.id}/approve`, {})).body,
      );
      const integrationPath = approved.integrationWorktree.worktreePath;
      await waitUntil(async () => {
        const detail = PlanDetailResponseSchema.parse(
          (await m3Api<unknown>(handle, 'GET', `/api/plans/${plan!.id}`)).body,
        );
        return detail.plan.status === 'ready_to_merge';
      });

      // 交付时的真实验证结果（子任务完成时在子任务工作树跑的同一条命令）。
      const detail = PlanDetailResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${plan!.id}`)).body,
      );
      const latestRun = detail.runs[detail.runs.length - 1];
      assert.equal(latestRun?.verifyExitCode, 0, '交付时验证必须通过（被拒 hunk 当时还在）');

      // ① 拒绝前：同一执行器在集成工作树重跑。
      const before = await bundle.orchestrator.runVerifyCommand(
        VERIFY_REQUIRES_REJECTED_HUNK,
        integrationPath,
      );
      assert.equal(before.exitCode, 0, `拒绝前重跑应通过：${before.outputTail}`);
      assert.match(before.outputTail, /markers=11/);

      // 拒绝第二个 hunk（真实写回）。
      const diff = PlanDiffResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${plan!.id}/diff`)).body,
      );
      const scoped = parsePlanDiffToScopedDiff(ws.id, 'git', 'all_plan', diff);
      const fileA = scoped.files.find((f) => f.filePath === 'src/a.ts');
      assert.ok(fileA && fileA.hunks.length === 2, 'a.ts 必须恰好两个 hunk');
      const [hunk0, hunk1] = fileA.hunks;
      await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${plan!.id}/hunks/${encodeHunkId(hunk0!.hunkKey)}/decision`,
        {
          decision: 'accepted',
        },
      );
      const rejectRes = await m3Api<unknown>(
        handle,
        'POST',
        `/api/plans/${plan!.id}/hunks/${encodeHunkId(hunk1!.hunkKey)}/decision`,
        { decision: 'rejected' },
      );
      assert.equal(rejectRes.status, 200);

      // ② 拒绝后：被拒内容仍在工作树，重跑结果与拒绝前**完全一致**。
      const worktreeAfterReject = fs.readFileSync(
        path.join(integrationPath, 'src', 'a.ts'),
        'utf8',
      );
      assert.ok(worktreeAfterReject.includes('hunk-two'), '被拒 hunk 必须仍留在集成工作树');
      const after = await bundle.orchestrator.runVerifyCommand(
        VERIFY_REQUIRES_REJECTED_HUNK,
        integrationPath,
      );
      assert.deepEqual(
        { exitCode: after.exitCode, outputTail: after.outputTail },
        { exitCode: before.exitCode, outputTail: before.outputTail },
        '拒绝 hunk 不得改变重跑验证的结果',
      );

      // ③ 合入（跳过被拒 hunk）：main 没有被拒 hunk，但工作树保留且仍可重跑。
      const revRerun = PlanReviewStateResponseSchema.parse(
        (await m3Api<unknown>(handle, 'GET', `/api/plans/${plan!.id}/review`)).body,
      );
      const merged = MergePlanResponseSchema.parse(
        (
          await m3Api<unknown>(handle, 'POST', `/api/plans/${plan!.id}/merge`, {
            strategy: 'merge_commit',
            cleanupWorktrees: true,
            expectedIntegrationHeadSha: revRerun.mergeReadiness!.integrationHeadSha,
            expectedTargetHeadSha: revRerun.mergeReadiness!.targetHeadSha,
          })
        ).body,
      );
      assert.equal(merged.skippedHunkCount, 1);
      assert.ok(merged.retainedIntegrationWorktreePath !== null);
      const mainA = fs.readFileSync(path.join(repoDir, 'src', 'a.ts'), 'utf8');
      assert.ok(
        mainA.includes('hunk-one') && !mainA.includes('hunk-two'),
        'main 只应含被接受的 hunk',
      );

      const afterMerge = await bundle.orchestrator.runVerifyCommand(
        VERIFY_REQUIRES_REJECTED_HUNK,
        integrationPath,
      );
      assert.deepEqual(
        { exitCode: afterMerge.exitCode, outputTail: afterMerge.outputTail },
        { exitCode: before.exitCode, outputTail: before.outputTail },
        '合入后保留的工作树仍应给出同一验证结果（下一轮可再处理）',
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
