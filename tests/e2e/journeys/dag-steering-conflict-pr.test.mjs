import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/journey-client.mjs';

function gitInDir(cwd, args) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      GIT_AUTHOR_NAME: 'Wave2 E2E',
      GIT_AUTHOR_EMAIL: 'wave2-e2e@agent-delegate.local',
      GIT_COMMITTER_NAME: 'Wave2 E2E',
      GIT_COMMITTER_EMAIL: 'wave2-e2e@agent-delegate.local',
    },
  });
}

function gitCheckedInDir(cwd, args) {
  const res = gitInDir(cwd, args);
  assert.equal(
    res.status,
    0,
    `git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`,
  );
  return res.stdout;
}

describe('Wave 2 M5 Expansion: Mid-Flight update_plan_dag, User Steering, merge_conflict Resolution & Bare-Remote PR E2E', () => {
  it(
    '1. executes mid-flight update_plan_dag (add, update with ephemeralSpec toggle, cancel) on a running DAG',
    { timeout: 120_000 },
    async () => {
      const d = await startWave2Daemon({ label: 'm5-upd-dag', seedAuth: true });
      let wsCollector = null;

      try {
        wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
        const repo = d.createGitRepo({ label: 'm5-upd-dag-repo' });

        const ws = (
          await d.api('POST', '/api/workspaces', {
            name: 'M5 Update DAG Workspace',
            repoPath: repo.repoDir,
            defaultTrustMode: 'strict',
          })
        ).json.workspace;

        const agPlanner = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Planner Claude',
            adapterId: 'claude-code',
          })
        ).json.agent;
        const agCodex = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Worker Codex',
            adapterId: 'codex',
            defaultTrustMode: 'strict',
          })
        ).json.agent;
        const agPi = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Worker Pi',
            adapterId: 'pi',
            canDelegate: false,
          })
        ).json.agent;

        d.setScenario({
          'claude-code': {
            scenario: 'planner-mcp',
            proposePlan: {
              title: 'Mid-Flight DAG Mutation Plan',
              summary: 'Propose initial DAG then mutate mid-flight',
              subtasks: [
                {
                  id: 'st_done_first',
                  title: 'Initial fast edit',
                  prompt: '[scenario:worktree-edit] [edit:src/first.ts] Write first module',
                  assigneeRosterId: agCodex.id,
                  allowPaths: ['src/first.ts'],
                  verifyCommand: 'node -e "process.exit(0)"',
                },
                {
                  id: 'st_hold',
                  title: 'Guarded hold step',
                  prompt: '[scenario:permission-hang] Wait for approval before downstream',
                  assigneeRosterId: agCodex.id,
                  allowPaths: ['src/index.ts'],
                },
                {
                  id: 'st_to_update',
                  title: 'Original downstream edit',
                  prompt: '[scenario:worktree-edit] [edit:src/old.ts] Old path',
                  dependsOn: ['st_hold'],
                  assigneeRosterId: agCodex.id,
                  allowPaths: ['src/old.ts'],
                },
                {
                  id: 'st_to_cancel',
                  title: 'Cancelled downstream edit',
                  prompt: '[scenario:worktree-edit] [edit:src/drop.ts] Drop path',
                  dependsOn: ['st_hold'],
                  assigneeRosterId: agCodex.id,
                  allowPaths: ['src/drop.ts'],
                },
              ],
            },
          },
        });

        const plannerCh = (
          await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Update DAG Planner',
            plannerAgentId: agPlanner.id,
          })
        ).json.channel;

        const msgRes = await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
          content: 'Propose initial plan for mid-flight update_plan_dag',
        });
        assert.equal(msgRes.status, 201);

        const proposedPlan = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
            return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
          },
          { timeoutMs: 20_000, message: 'plan awaiting_approval' },
        );

        // Configure planner-mcp to execute update_plan_dag on its first running-plan wakeup
        d.setScenario({
          'claude-code': {
            scenario: 'planner-mcp',
            updatePlanDag: {
              add: [
                {
                  id: 'st_added',
                  title: 'Added mid-flight',
                  prompt: '[scenario:worktree-edit] [edit:src/added.ts] Added mid-flight',
                  dependsOn: ['st_hold'],
                  assigneeRosterId: agPi.id,
                  allowPaths: ['src/added.ts'],
                },
              ],
              update: [
                {
                  id: 'st_to_update',
                  title: 'Updated mid-flight',
                  prompt: '[scenario:worktree-edit] [edit:src/updated.ts] Updated mid-flight',
                  allowPaths: ['src/updated.ts'],
                  ephemeralSpec: {
                    displayName: 'Ephemeral OpenCode',
                    adapterId: 'opencode',
                    model: null,
                    personaPrompt: 'Ephemeral update worker',
                    skillIds: [],
                  },
                },
              ],
              cancel: ['st_to_cancel'],
              reason: 'Mid-flight DAG mutation verified in Wave2 E2E',
            },
          },
        });

        const approveRes = await d.api('POST', `/api/plans/${proposedPlan.id}/approve`, {
          baselineMode: 'clean_head',
        });
        assert.equal(approveRes.status, 200);

        // Wait for plan.updated WS event triggered by update_plan_dag
        await wsCollector.waitForEvent(
          (ev) =>
            ev.event_type === 'plan.updated' &&
            ev.payload?.plan?.id === proposedPlan.id &&
            Array.isArray(ev.payload?.updatedSubtaskIds) &&
            ev.payload.updatedSubtaskIds.includes('st_to_update'),
          25_000,
        );

        // Clear updatePlanDag immediately so subsequent planner wakeups don't re-add st_added
        d.setScenario({ 'claude-code': { scenario: 'planner-mcp' } });

        const mutatedDetail = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
            const byId = new Map(res.json.subtasks.map((s) => [s.id, s]));
            const doneFirst = byId.get('st_done_first');
            const cancelled = byId.get('st_to_cancel');
            const updated = byId.get('st_to_update');
            const added = byId.get('st_added');
            if (
              doneFirst?.status === 'merged' &&
              cancelled?.status === 'cancelled' &&
              updated?.title === 'Updated mid-flight' &&
              added?.status === 'pending'
            ) {
              return res.json;
            }
            return null;
          },
          { timeoutMs: 20_000, message: 'mid-flight update_plan_dag state persisted' },
        );

        const updatedSubtask = mutatedDetail.subtasks.find((s) => s.id === 'st_to_update');
        assert.equal(
          updatedSubtask.assigneeRosterId,
          null,
          'AUD-P1-06: toggling to ephemeralSpec must null assigneeRosterId',
        );
        assert.equal(updatedSubtask.ephemeralSpec?.adapterId, 'opencode');

        // Now release st_hold so st_to_update and st_added execute
        const pendingPerm = await d.waitUntil(
          async () => {
            const res = await d.api('GET', '/api/permissions?status=pending');
            return res.json.requests.find((r) => r.subtaskId === 'st_hold') ?? null;
          },
          { timeoutMs: 20_000, message: 'pending permission for st_hold' },
        );

        const resolveRes = await d.api(
          'POST',
          `/api/permissions/${encodeURIComponent(pendingPerm.requestId)}/resolve`,
          { decision: 'allow_once', reason: 'Unblock downstream mutated DAG' },
        );
        assert.equal(resolveRes.status, 200);

        await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
            const planStatus = res.json?.plan?.status;
            if (planStatus === 'ready_to_merge') return res.json;
            if (planStatus === 'failed' || planStatus === 'cancelled') {
              throw new Error(
                `Mutated plan transitioned unexpectedly to ${planStatus}: ${JSON.stringify(
                  res.json.subtasks?.map((s) => ({
                    id: s.id,
                    status: s.status,
                    error: s.lastError ?? null,
                  })),
                )}`,
              );
            }
            return null;
          },
          { timeoutMs: 65_000, message: 'mutated plan ready_to_merge' },
        );

        const gate1 = await d.preparePlanMergeGate(proposedPlan.id);
        const mergeRes = await d.api('POST', `/api/plans/${proposedPlan.id}/merge`, {
          ...gate1,
          strategy: 'merge_commit',
          cleanupWorktrees: true,
        });
        assert.equal(mergeRes.status, 200);
        assert.equal(repo.exists('src/first.ts'), true);
        assert.equal(repo.exists('src/updated.ts'), true);
        assert.equal(repo.exists('src/added.ts'), true);
        assert.equal(repo.exists('src/old.ts'), false);
        assert.equal(repo.exists('src/drop.ts'), false);
      } finally {
        if (wsCollector) {
          await wsCollector.close();
        }
        await d.dispose();
      }
    },
  );

  it('2. supports user steering: plan pause/resume and subtask pause/continue/reassign', async () => {
    const d = await startWave2Daemon({ label: 'm5-steer', seedAuth: true });

    try {
      const repo = d.createGitRepo({ label: 'm5-steer-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M5 Steering Workspace',
          repoPath: repo.repoDir,
          defaultTrustMode: 'sandbox_smart',
        })
      ).json.workspace;

      const agPlanner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Planner Claude',
          adapterId: 'claude-code',
        })
      ).json.agent;
      const agCodex = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Codex Original',
          adapterId: 'codex',
        })
      ).json.agent;
      const agPi = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Pi Reassigned',
          adapterId: 'pi',
          canDelegate: false,
        })
      ).json.agent;

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'User Steering Plan',
            summary: 'Hold subtasks for plan and subtask steering verification',
            subtasks: [
              {
                id: 'st_steer_1',
                title: 'Steered continue task',
                prompt: '[scenario:hang] Wait for pause and continue steering',
                assigneeRosterId: agCodex.id,
                allowPaths: ['src/steered-continue.ts'],
              },
              {
                id: 'st_steer_2',
                title: 'Steered reassign task',
                prompt: '[scenario:hang] Wait for pause and reassign steering',
                assigneeRosterId: agCodex.id,
                allowPaths: ['src/steered-reassign.ts'],
              },
            ],
          },
        },
      });

      const plannerCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Steering Planner',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
        content: 'Propose steering plan',
      });

      const plan = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
          return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
        },
        { timeoutMs: 20_000, message: 'steering plan awaiting_approval' },
      );

      const approveRes = await d.api('POST', `/api/plans/${plan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(approveRes.status, 200);

      await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${plan.id}`);
          return res.json.subtasks.every((s) => s.status === 'running') ? res.json : null;
        },
        { timeoutMs: 20_000, message: 'both steering subtasks running' },
      );

      // 1. Plan-level pause & resume
      const planPauseRes = await d.api('POST', `/api/plans/${plan.id}/pause`, {
        reason: 'Operator checkpoint pause',
        abortRunningSubtasks: true,
      });
      assert.equal(planPauseRes.status, 200);
      assert.equal(planPauseRes.json.plan.status, 'paused');
      for (const st of planPauseRes.json.subtasks) {
        assert.equal(st.status, 'paused');
      }

      const planResumeRes = await d.api('POST', `/api/plans/${plan.id}/resume`, {
        note: 'Resume checkpoint',
      });
      assert.equal(planResumeRes.status, 200);
      assert.equal(planResumeRes.json.plan.status, 'running');

      await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${plan.id}`);
          return res.json.subtasks.every((s) => s.status === 'running') ? res.json : null;
        },
        { timeoutMs: 20_000, message: 'both steering subtasks running after plan resume' },
      );

      // 2. Subtask-level pause on both subtasks
      const pause1 = await d.api('POST', '/api/subtasks/st_steer_1/pause', {
        reason: 'Pause st_steer_1 for continue',
      });
      assert.equal(pause1.status, 200);
      assert.equal(pause1.json.subtask.status, 'paused');

      const pause2 = await d.api('POST', '/api/subtasks/st_steer_2/pause', {
        reason: 'Pause st_steer_2 for reassign',
      });
      assert.equal(pause2.status, 200);
      assert.equal(pause2.json.subtask.status, 'paused');

      // 3. Continue st_steer_1 with updated prompt and reassign st_steer_2 to Pi
      const contRes = await d.api('POST', '/api/subtasks/st_steer_1/continue', {
        prompt: '[scenario:worktree-edit] [edit:src/steered-continue.ts] Resumed via continue',
        feedback: 'Write steered-continue.ts',
      });
      assert.equal(contRes.status, 200);

      const reassignRes = await d.api('POST', '/api/subtasks/st_steer_2/reassign', {
        assigneeRosterId: agPi.id,
        keepChanges: false,
        prompt: '[scenario:worktree-edit] [edit:src/steered-reassign.ts] Reassigned to Pi',
        feedback: 'Write steered-reassign.ts',
      });
      assert.equal(reassignRes.status, 200);
      assert.equal(reassignRes.json.subtask.assigneeRosterId, agPi.id);

      const readyDetail = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${plan.id}`);
          return res.json.plan.status === 'ready_to_merge' ? res.json : null;
        },
        { timeoutMs: 35_000, message: 'steered plan ready_to_merge' },
      );

      const finalSt2 = readyDetail.subtasks.find((s) => s.id === 'st_steer_2');
      assert.equal(finalSt2.assigneeRosterId, agPi.id);

      const gate2 = await d.preparePlanMergeGate(plan.id);
      const mergeRes = await d.api('POST', `/api/plans/${plan.id}/merge`, {
        ...gate2,
        strategy: 'merge_commit',
        cleanupWorktrees: true,
      });
      assert.equal(mergeRes.status, 200);
      assert.equal(repo.exists('src/steered-continue.ts'), true);
      assert.equal(repo.exists('src/steered-reassign.ts'), true);
    } finally {
      await d.dispose();
    }
  });

  it(
    '3. handles merge_conflict resolution via integration merge + continue (AUD-P1-04 baseCommit advancement)',
    { timeout: 120_000 },
    async () => {
      const d = await startWave2Daemon({ label: 'm5-conflict', seedAuth: true });
      let wsCollector = null;

      try {
        wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
        const repo = d.createGitRepo({
          label: 'm5-conflict-repo',
          files: {
            // Keep the manual merge and the isolated daemon on the same line endings.
            // Windows Git can otherwise rewrite an unrelated sibling's file on checkout.
            '.gitattributes': '* text=auto eol=lf\n',
            'README.md': '# Conflict Repo\n',
            'src/shared.ts': 'export const v = 0;\n',
          },
        });
        const initialHead = repo.headCommit;

        const ws = (
          await d.api('POST', '/api/workspaces', {
            name: 'M5 Conflict Workspace',
            repoPath: repo.repoDir,
            defaultTrustMode: 'sandbox_smart',
          })
        ).json.workspace;

        const agPlanner = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Planner Claude',
            adapterId: 'claude-code',
          })
        ).json.agent;
        const agPi = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Pi Other',
            adapterId: 'pi',
            canDelegate: false,
          })
        ).json.agent;
        const agCodex = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Codex First',
            adapterId: 'codex',
          })
        ).json.agent;
        const agOpenCode = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'OpenCode Conflict',
            adapterId: 'opencode',
          })
        ).json.agent;

        d.setScenario({
          'claude-code': {
            scenario: 'planner-mcp',
            proposePlan: {
              title: 'Merge Conflict Resolution Plan',
              summary: 'Exercise real git merge conflict and AUD-P1-04 baseCommit advancement',
              subtasks: [
                {
                  id: 'st_a_other',
                  title: 'Unrelated file edit',
                  prompt: '[scenario:worktree-edit] [edit:src/other.txt] Write unrelated file',
                  assigneeRosterId: agPi.id,
                  allowPaths: ['src/other.txt'],
                },
                {
                  id: 'st_a_first',
                  title: 'First shared edit',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/shared.ts] [content:export const v = 1;] Write v=1',
                  assigneeRosterId: agCodex.id,
                  allowPaths: ['src/shared.ts'],
                },
                {
                  id: 'st_z_conflict',
                  title: 'Conflicting shared edit',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/shared.ts] [content:export const v = 2;] Write v=2',
                  assigneeRosterId: agOpenCode.id,
                  allowPaths: ['src/shared.ts'],
                  // M5 ①（07 §6/§7）：两个**并行**子任务改同一文件现在在计划期就被拦下。
                  // 本用例要验的是执行期 merge_conflict + continue（AUD-P1-04），所以改成
                  // **串行**（dependsOn）放行，再由集成工作树上的冲突提交制造执行期冲突。
                  dependsOn: ['st_a_first'],
                  verifyCommand: 'node -e "setTimeout(() => process.exit(0), 8000)"',
                },
              ],
            },
          },
        });

        const plannerCh = (
          await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Conflict Planner',
            plannerAgentId: agPlanner.id,
          })
        ).json.channel;

        await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
          content: 'Propose conflict plan',
        });

        const plan = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
            return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
          },
          { timeoutMs: 20_000, message: 'conflict plan awaiting_approval' },
        );

        const approveRes = await d.api('POST', `/api/plans/${plan.id}/approve`, {
          baselineMode: 'clean_head',
        });
        assert.equal(approveRes.status, 200);
        const integrationBranch = approveRes.json.plan.integrationBranch;
        assert.ok(integrationBranch, 'Expected integrationBranch on approved plan');
        const integrationWorktreePath = approveRes.json.integrationWorktree?.worktreePath;
        assert.ok(integrationWorktreePath, 'Expected integration worktree path on approved plan');

        // 等 st_a_first 合入集成、st_z_conflict 已经开始跑（它的 base 已定格），
        // 然后在**集成工作树**上直接提交一处冲突改动 → st_z 合入集成时真实冲突。
        await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${plan.id}`);
            const byId = new Map(res.json.subtasks.map((st) => [st.id, st]));
            const first = byId.get('st_a_first');
            const conflict = byId.get('st_z_conflict');
            return (
              first?.status === 'merged' &&
              (conflict?.status === 'running' || conflict?.status === 'awaiting_review')
            );
          },
          { timeoutMs: 40_000, message: 'st_a_first merged and st_z_conflict started' },
        );

        fs.writeFileSync(
          path.join(integrationWorktreePath, 'src/shared.ts'),
          'export const v = 99; // integration advance\n',
          'utf8',
        );
        gitCheckedInDir(integrationWorktreePath, ['add', 'src/shared.ts']);
        gitCheckedInDir(integrationWorktreePath, [
          'commit',
          '-m',
          'integration advances src/shared.ts',
        ]);

        const conflictEvent = await wsCollector.waitForEvent(
          (ev) => ev.event_type === 'worktree.merge_conflict' && ev.payload?.planId === plan.id,
          30_000,
        );
        assert.ok(
          Array.isArray(conflictEvent.payload?.conflictFiles) &&
            conflictEvent.payload.conflictFiles.includes('src/shared.ts'),
          `Expected conflictFiles to include src/shared.ts, got ${JSON.stringify(conflictEvent.payload)}`,
        );

        const conflictDetail = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${plan.id}`);
            const byId = new Map(res.json.subtasks.map((s) => [s.id, s]));
            const other = byId.get('st_a_other');
            const first = byId.get('st_a_first');
            const conflict = byId.get('st_z_conflict');
            if (
              other?.status === 'merged' &&
              first?.status === 'merged' &&
              conflict?.status === 'merge_conflict'
            ) {
              return res.json;
            }
            return null;
          },
          {
            timeoutMs: 25_000,
            message: 'st_z_conflict reached merge_conflict after st_a_other & st_a_first merged',
          },
        );

        const conflictSubtask = conflictDetail.subtasks.find((s) => s.id === 'st_z_conflict');
        assert.ok(conflictSubtask.subtaskWorktreePath, 'Preserved subtaskWorktreePath required');
        assert.equal(fs.existsSync(conflictSubtask.subtaskWorktreePath), true);

        // Resolve merge conflict in st_z_conflict worktree by merging the detached integration ref
        const integrationRef = `refs/delegate/plans/${plan.id}/integration`;
        const mergeIntoWt = gitInDir(conflictSubtask.subtaskWorktreePath, [
          'merge',
          integrationRef,
        ]);
        assert.notEqual(mergeIntoWt.status, 0, 'Expected git merge conflict on src/shared.ts');
        fs.writeFileSync(
          path.join(conflictSubtask.subtaskWorktreePath, 'src/shared.ts'),
          'export const v = 3;\n',
          'utf8',
        );
        gitCheckedInDir(conflictSubtask.subtaskWorktreePath, ['add', 'src/shared.ts']);
        gitCheckedInDir(conflictSubtask.subtaskWorktreePath, ['commit', '--no-edit']);

        // Continue st_z_conflict — AUD-P1-04 must advance baseCommit & avoid flagging src/other.txt
        const contRes = await d.api('POST', '/api/subtasks/st_z_conflict/continue', {
          prompt:
            '[scenario:worktree-edit] [edit:src/shared.ts] [content:export const v = 3;] Finalize conflict resolution',
          feedback: 'Resolved merge conflict against integration branch',
        });
        assert.equal(contRes.status, 200);

        const readyDetail = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${plan.id}`);
            const planStatus = res.json?.plan?.status;
            if (planStatus === 'ready_to_merge') return res.json;
            if (planStatus === 'failed' || planStatus === 'cancelled') {
              throw new Error(
                `Conflict-resolved plan transitioned unexpectedly to ${planStatus}: ${JSON.stringify(
                  res.json.subtasks?.map((s) => ({
                    id: s.id,
                    status: s.status,
                    error: s.lastError ?? null,
                  })),
                )}`,
              );
            }
            return null;
          },
          { timeoutMs: 65_000, message: 'conflict-resolved plan ready_to_merge' },
        );

        const mergedConflictSt = readyDetail.subtasks.find((s) => s.id === 'st_z_conflict');
        assert.equal(mergedConflictSt.status, 'merged');
        assert.notEqual(
          mergedConflictSt.baseCommit,
          initialHead,
          'AUD-P1-04 must advance subtask baseCommit past initialHead after integration merge',
        );

        const gate3 = await d.preparePlanMergeGate(plan.id);
        const mergeRes = await d.api('POST', `/api/plans/${plan.id}/merge`, {
          ...gate3,
          strategy: 'merge_commit',
          cleanupWorktrees: true,
        });
        assert.equal(mergeRes.status, 200);
        assert.equal(repo.readFile('src/shared.ts').trim(), 'export const v = 3;');
        assert.equal(repo.exists('src/other.txt'), true);
      } finally {
        if (wsCollector) {
          await wsCollector.close();
        }
        await d.dispose();
      }
    },
  );

  it('4. executes POST /api/plans/:id/create-pr against a real bare git remote + fake gh binary with cleanupWorktrees=true', async () => {
    const prAuxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-pr-aux-'));
    const ghLogPath = path.join(prAuxDir, 'gh-invocations.json');
    const d = await startWave2Daemon({
      label: 'm5-pr',
      seedAuth: true,
      env: { FAKE_GH_LOG_FILE: ghLogPath },
    });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
      const repo = d.createGitRepo({ label: 'm5-pr-repo' });
      const bareRemote = path.join(prAuxDir, 'remote.git');
      gitCheckedInDir(prAuxDir, ['init', '--bare', bareRemote]);
      repo.git(['remote', 'add', 'origin', bareRemote]);
      repo.git(['push', '-u', 'origin', 'main']);

      // Install executable fake `gh` into d.world.fakeBinDir (first on daemon PATH)
      const fakeGhPath = path.join(d.world.fakeBinDir, 'gh');
      fs.writeFileSync(
        fakeGhPath,
        `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = process.env.FAKE_GH_LOG_FILE;
const entry = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasDaemonToken: Boolean(process.env.DAEMON_TOKEN || process.env.AGENT_DELEGATE_DAEMON_TOKEN),
  hasAgentDelegateEnv: Object.keys(process.env).some((k) => k.toUpperCase().startsWith('AGENT_DELEGATE_')),
};
fs.writeFileSync(logPath, JSON.stringify(entry), 'utf8');
process.stdout.write('https://github.com/acme/agent-delegate/pull/88\\n');
`,
        { encoding: 'utf8', mode: 0o755 },
      );
      if (process.platform === 'win32') {
        fs.writeFileSync(
          path.join(d.world.fakeBinDir, 'gh.cmd'),
          `@echo off\r\n"${process.execPath}" "${fakeGhPath}" %*\r\n`,
          'utf8',
        );
      } else {
        fs.chmodSync(fakeGhPath, 0o755);
      }

      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M5 PR Workspace',
          repoPath: repo.repoDir,
          defaultTrustMode: 'sandbox_smart',
        })
      ).json.workspace;

      const agPlanner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Planner Claude',
          adapterId: 'claude-code',
        })
      ).json.agent;
      const agCodex = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Codex Worker',
          adapterId: 'codex',
        })
      ).json.agent;

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Wave2 Bare Remote PR Plan',
            summary: 'Single task delivery for PR test',
            subtasks: [
              {
                id: 'st_pr_1',
                title: 'PR feature edit',
                prompt: '[scenario:worktree-edit] [edit:src/pr-feature.ts] PR feature',
                assigneeRosterId: agCodex.id,
                allowPaths: ['src/pr-feature.ts'],
              },
            ],
          },
        },
      });

      const plannerCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# PR Planner',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;

      await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
        content: 'Propose PR test plan',
      });

      const plan = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
          return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
        },
        { timeoutMs: 20_000, message: 'PR plan awaiting_approval' },
      );

      const approveRes = await d.api('POST', `/api/plans/${plan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(approveRes.status, 200);
      const integrationBranch = approveRes.json.plan.integrationBranch;
      assert.ok(integrationBranch);
      const integrationWorktreePath = approveRes.json.integrationWorktree.worktreePath;
      const integrationRef = `refs/delegate/plans/${plan.id}/integration`;
      const expectedPrHeadBranch = `delegate/${plan.id}`;

      await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${plan.id}`);
          return res.json.plan.status === 'ready_to_merge' ? res.json : null;
        },
        { timeoutMs: 25_000, message: 'PR plan ready_to_merge' },
      );

      // M3 Detached HEAD invariant: zero refs/heads/* branch pollution during execution
      assert.equal(
        gitCheckedInDir(integrationWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        'HEAD',
      );
      assert.equal(
        repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads/integration/']).trim(),
        '',
      );
      assert.equal(
        repo.git(['for-each-ref', '--format=%(refname)', 'refs/heads/subtask/']).trim(),
        '',
      );
      const intBranchSha = repo.git(['rev-parse', integrationRef]).trim();

      const prGate = await d.preparePlanMergeGate(plan.id);
      const prRes = await d.api('POST', `/api/plans/${plan.id}/create-pr`, {
        ...prGate,
        title: 'Wave2 Bare Remote PR',
        body: 'Created via real git push + fake gh in Wave2 E2E',
        draft: true,
        cleanupWorktrees: true,
      });
      assert.equal(prRes.status, 200, prRes.text);
      assert.equal(prRes.json.prUrl, 'https://github.com/acme/agent-delegate/pull/88');
      assert.equal(prRes.json.prNumber, 88);
      assert.equal(prRes.json.headBranch, expectedPrHeadBranch);
      assert.equal(prRes.json.baseBranch, 'main');
      assert.equal(prRes.json.remote, 'origin');
      assert.equal(prRes.json.plan.integrationWorktreePath, null);
      assert.equal(prRes.json.plan.integrationBranch, null);
      assert.equal(fs.existsSync(integrationWorktreePath), false);
      assert.equal(
        repo.git(['for-each-ref', '--format=%(refname)', `refs/delegate/plans/${plan.id}/`]).trim(),
        '',
      );

      // Verify bare remote received the on-demand delegate/<planId> branch at the exact SHA
      const remoteRefs = repo
        .git(['ls-remote', '--heads', bareRemote, expectedPrHeadBranch])
        .trim();
      assert.ok(
        remoteRefs.startsWith(intBranchSha),
        `Expected bare remote SHA ${intBranchSha}, got ${remoteRefs}`,
      );

      // Verify fake gh invocation & scrubbed environment
      const ghInv = JSON.parse(fs.readFileSync(ghLogPath, 'utf8'));
      const canonicalRepoDir = fs.realpathSync.native(repo.repoDir);
      const canonicalGhCwd = fs.realpathSync.native(ghInv.cwd);
      assert.equal(
        process.platform === 'win32' ? canonicalGhCwd.toLowerCase() : canonicalGhCwd,
        process.platform === 'win32' ? canonicalRepoDir.toLowerCase() : canonicalRepoDir,
      );
      assert.ok(ghInv.argv.includes('--draft'));
      assert.ok(ghInv.argv.includes('--base'));
      assert.ok(ghInv.argv.includes('main'));
      assert.ok(ghInv.argv.includes('--head'));
      assert.ok(ghInv.argv.includes(expectedPrHeadBranch));
      assert.equal(ghInv.hasDaemonToken, false);
      assert.equal(ghInv.hasAgentDelegateEnv, false);

      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'plan.pr_created' && ev.payload?.planId === plan.id,
        10_000,
      );
      await wsCollector.waitForEvent(
        (ev) => ev.event_type === 'worktree.cleaned' && ev.payload?.planId === plan.id,
        10_000,
      );

      // Subsequent diff, merge, and create-pr must return 409 WORKTREE_CLEANED
      const diffAfterClean = await d.api('GET', `/api/plans/${plan.id}/diff`);
      assert.equal(diffAfterClean.status, 409);
      assert.equal(diffAfterClean.json.code, 'WORKTREE_CLEANED');

      const mergeAfterClean = await d.api('POST', `/api/plans/${plan.id}/merge`, {});
      assert.equal(mergeAfterClean.status, 409);
      assert.equal(mergeAfterClean.json.code, 'WORKTREE_CLEANED');

      const prAfterClean = await d.api('POST', `/api/plans/${plan.id}/create-pr`, {});
      assert.equal(prAfterClean.status, 409);
      assert.equal(prAfterClean.json.code, 'WORKTREE_CLEANED');
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
      fs.rmSync(prAuxDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it(
    '5. unblocks downstream dependents and delivers plan cleanly when an optional: true subtask fails verification and is cancelled',
    { timeout: 120_000 },
    async () => {
      const d = await startWave2Daemon({ label: 'm5-opt-subtask', seedAuth: true });
      let wsCollector = null;

      try {
        wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });
        const repo = d.createGitRepo({ label: 'm5-opt-subtask-repo' });

        const ws = (
          await d.api('POST', '/api/workspaces', {
            name: 'Optional Subtask Delivery Workspace',
            repoPath: repo.repoDir,
            defaultTrustMode: 'full_trust',
          })
        ).json.workspace;

        const agPlanner = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Planner Claude',
            adapterId: 'claude-code',
          })
        ).json.agent;
        const agWorker = (
          await d.api('POST', '/api/roster-agents', {
            displayName: 'Worker Codex',
            adapterId: 'codex',
            defaultTrustMode: 'full_trust',
          })
        ).json.agent;

        d.setScenario({
          'claude-code': {
            scenario: 'planner-mcp',
            proposePlan: {
              title: 'Optional Subtask Recovery Plan',
              summary: 'Required + failing optional + downstream dependent on both',
              subtasks: [
                {
                  id: 'st_req',
                  title: 'Required core module',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/core-feature.ts] [content:export const core = 1;] Write core',
                  assigneeRosterId: agWorker.id,
                  allowPaths: ['src/core-feature.ts'],
                  verifyCommand: 'node -e "process.exit(0)"',
                },
                {
                  id: 'st_opt_unblock',
                  title: 'Optional benchmark (fails verify and unblocks downstream)',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/optional-bench.ts] [content:export const bench = false;] Write optional bench',
                  assigneeRosterId: agWorker.id,
                  allowPaths: ['src/optional-bench.ts'],
                  verifyCommand: 'node -e "process.exit(1)"',
                  optional: true,
                },
                {
                  id: 'st_opt_cancel',
                  title: 'Optional check (fails verify and is cancelled via update_plan_dag)',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/optional-cancel.ts] [content:export const dropOpt = 0;] Write optional cancel',
                  assigneeRosterId: agWorker.id,
                  allowPaths: ['src/optional-cancel.ts'],
                  verifyCommand: 'node -e "process.exit(1)"',
                  optional: true,
                },
                {
                  id: 'st_after_opt',
                  title: 'Downstream integration after optional settles',
                  prompt:
                    '[scenario:worktree-edit] [edit:src/downstream.ts] [content:export const downstream = true;] Write downstream',
                  dependsOn: ['st_req', 'st_opt_unblock'],
                  assigneeRosterId: agWorker.id,
                  allowPaths: ['src/downstream.ts'],
                  verifyCommand: 'node -e "process.exit(0)"',
                },
              ],
            },
            updatePlanDag: {
              cancel: ['st_opt_cancel'],
              reason: 'Cancel optional subtask whose verifyCommand exited non-zero',
            },
          },
          default: { scenario: 'worktree-edit' },
        });

        const plannerCh = (
          await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Optional Subtask Delivery',
            plannerAgentId: agPlanner.id,
          })
        ).json.channel;

        const msgRes = await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
          content: 'Propose plan with optional subtask and downstream dependency',
        });
        assert.equal(msgRes.status, 201);

        const proposedPlan = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
            return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
          },
          { timeoutMs: 20_000, message: 'optional plan awaiting_approval' },
        );

        const approveRes = await d.api('POST', `/api/plans/${proposedPlan.id}/approve`, {
          baselineMode: 'clean_head',
        });
        assert.equal(approveRes.status, 200);

        // Clear updatePlanDag once st_opt_cancel is cancelled so subsequent wakeups run review & submit_final_delivery
        await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
            const opt = (res.json.subtasks ?? []).find((s) => s.id === 'st_opt_cancel');
            if (opt?.status === 'cancelled') {
              return true;
            }
            return null;
          },
          { timeoutMs: 40_000, message: 'st_opt_cancel cancelled via update_plan_dag' },
        );

        // Configure planner-mcp explicit action to submit_final_delivery once required + downstream subtasks are merged
        await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
            const map = new Map((res.json.subtasks ?? []).map((s) => [s.id, s]));
            if (
              map.get('st_req')?.status === 'merged' &&
              map.get('st_after_opt')?.status === 'merged' &&
              map.get('st_opt_unblock')?.status === 'failed' &&
              map.get('st_opt_cancel')?.status === 'cancelled'
            ) {
              return true;
            }
            return null;
          },
          {
            timeoutMs: 40_000,
            message: 'st_req and st_after_opt merged after st_opt_unblock failed',
          },
        );

        d.setScenario({
          'claude-code': {
            scenario: 'planner-mcp',
            mcpActions: [
              {
                tool: 'submit_final_delivery',
                arguments: {
                  summary: 'Required and downstream subtasks merged; optional failures settled.',
                  verificationNotes: 'Verified core-feature.ts and downstream.ts cleanly.',
                },
              },
            ],
          },
          default: { scenario: 'worktree-edit' },
        });

        await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
          content: 'Submit final delivery for completed required and downstream subtasks',
        });

        const readyDetail = await d.waitUntil(
          async () => {
            const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
            if (res.json.plan.status === 'ready_to_merge') {
              return res.json;
            }
            return null;
          },
          { timeoutMs: 30_000, message: 'optional plan ready_to_merge' },
        );

        const byId = new Map(readyDetail.subtasks.map((s) => [s.id, s]));
        assert.equal(byId.get('st_req')?.status, 'merged');
        assert.equal(byId.get('st_opt_unblock')?.optional, true);
        assert.equal(byId.get('st_opt_unblock')?.status, 'failed');
        assert.equal(byId.get('st_opt_cancel')?.optional, true);
        assert.equal(byId.get('st_opt_cancel')?.status, 'cancelled');
        assert.equal(byId.get('st_after_opt')?.status, 'merged');

        const gateOpt = await d.preparePlanMergeGate(proposedPlan.id, {
          forceMergeReason: 'Optional subtask failed cleanly in DAG gate test',
        });
        const mergeRes = await d.api('POST', `/api/plans/${proposedPlan.id}/merge`, gateOpt);
        assert.equal(
          mergeRes.status,
          200,
          `Expected 200 merge, got ${mergeRes.status}: ${mergeRes.text}`,
        );

        assert.equal(fs.existsSync(path.join(repo.repoDir, 'src/core-feature.ts')), true);
        assert.equal(fs.existsSync(path.join(repo.repoDir, 'src/downstream.ts')), true);
        assert.equal(
          fs.existsSync(path.join(repo.repoDir, 'src/optional-bench.ts')),
          false,
          'Failed optional subtask changes must never leak into main',
        );
        assert.equal(
          fs.existsSync(path.join(repo.repoDir, 'src/optional-cancel.ts')),
          false,
          'Cancelled optional subtask changes must never leak into main',
        );
      } finally {
        if (wsCollector) {
          await wsCollector.close();
        }
        await d.dispose();
      }
    },
  );
});
