import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startWave2Daemon } from '../harness/journey-client.mjs';

describe('Wave 2 M5: Planner MCP, Dirty Snapshot 409/Approve, Parallel Subtasks, PermissionBroker, Merge/GC & Negative Gates E2E', () => {
  it('runs dirty repo -> propose_plan -> 409/dirty_snapshot -> parallel codex/opencode/pi + permission resolve -> review/delivery -> diff/logs -> merge + GC', async () => {
    const d = await startWave2Daemon({ label: 'm5-main', seedAuth: true });
    let wsCollector = null;

    try {
      wsCollector = await d.openWsReplayCollector({ afterSeq: 0 });

      const repo = d.createGitRepo({ label: 'm5-dirty' });
      // Make main repo dirty with an untracked file
      repo.writeFile('dirty-draft.txt', 'local uncommitted work\n');

      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M5 Main Workspace',
          repoPath: repo.repoDir,
          defaultTrustMode: 'sandbox_smart',
        })
      ).json.workspace;

      const agPlanner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Main Planner',
          adapterId: 'claude-code',
        })
      ).json.agent;
      const agCodex = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Codex Worker',
          adapterId: 'codex',
          defaultTrustMode: 'strict',
        })
      ).json.agent;
      const agOpenCode = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'OpenCode Worker',
          adapterId: 'opencode',
        })
      ).json.agent;
      const agPi = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Pi Worker',
          adapterId: 'pi',
          canDelegate: false,
        })
      ).json.agent;

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Wave2 Parallel Delivery Plan',
            summary: 'Execute parallel subtasks across Codex, OpenCode, and Pi',
            subtasks: [
              {
                id: 'st_w2_codex',
                title: 'Guarded Codex command',
                prompt: '[scenario:permission-hang] Run guarded push check',
                assigneeRosterId: agCodex.id,
                allowPaths: ['src/index.ts'],
              },
              {
                id: 'st_w2_opencode',
                title: 'OpenCode module edit',
                prompt:
                  '[scenario:worktree-edit] [edit:src/opencode-part.ts] Write opencode module',
                assigneeRosterId: agOpenCode.id,
                allowPaths: ['src/opencode-part.ts'],
                verifyCommand: 'node -e "process.exit(0)"',
              },
              {
                id: 'st_w2_pi',
                title: 'Pi module edit',
                prompt: '[scenario:worktree-edit] [edit:src/pi-part.ts] Write pi module',
                assigneeRosterId: agPi.id,
                allowPaths: ['src/pi-part.ts'],
                verifyCommand: 'node -e "process.exit(0)"',
              },
            ],
          },
        },
      });

      const plannerCh = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Main Planner',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;

      // 1. Trigger PlannerChannel turn -> fake-claude planner-mcp -> propose_plan -> awaiting_approval
      const postMsg = await d.api('POST', `/api/channels/${plannerCh.id}/messages`, {
        content: 'Propose parallel plan across Codex, OpenCode, and Pi',
      });
      assert.equal(postMsg.status, 201);
      assert.equal(postMsg.json.triggeredTurnLoop, true);

      const proposedPlan = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/workspaces/${ws.id}/plans`);
          assert.equal(res.status, 200);
          const found = res.json.plans.find((p) => p.status === 'awaiting_approval');
          return found ?? null;
        },
        { timeoutMs: 25_000, message: 'propose_plan awaiting_approval' },
      );

      // 2. Approve without baselineMode -> 409 DIRTY_WORKING_TREE
      const dirtyErr = await d.api('POST', `/api/plans/${proposedPlan.id}/approve`, {});
      assert.equal(dirtyErr.status, 409);
      assert.equal(dirtyErr.json.code, 'DIRTY_WORKING_TREE');
      assert.ok(
        Array.isArray(dirtyErr.json.details?.changedFiles) &&
          dirtyErr.json.details.changedFiles.includes('dirty-draft.txt'),
      );

      // 3. Approve with baselineMode: 'dirty_snapshot' (main repo working tree stays untouched)
      const approveRes = await d.api('POST', `/api/plans/${proposedPlan.id}/approve`, {
        baselineMode: 'dirty_snapshot',
      });
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.json.plan.status, 'running');
      assert.equal(approveRes.json.plan.baselineMode, 'dirty_snapshot');
      assert.ok(approveRes.json.plan.dirtySnapshotCommit !== null);
      assert.equal(approveRes.json.dispatchedSubtaskIds.length, 3);
      assert.match(repo.statusPorcelain(), /\?\? dirty-draft\.txt/);
      assert.equal(repo.readFile('dirty-draft.txt'), 'local uncommitted work\n');

      // 4. Wait for PermissionBroker suspension on st_w2_codex and resolve it
      const pendingPerm = await d.waitUntil(
        async () => {
          const res = await d.api('GET', '/api/permissions?status=pending');
          assert.equal(res.status, 200);
          return res.json.requests.find((r) => r.subtaskId === 'st_w2_codex') ?? null;
        },
        { timeoutMs: 25_000, message: 'PermissionBroker pending request for st_w2_codex' },
      );

      const resolvePermRes = await d.api(
        'POST',
        `/api/permissions/${encodeURIComponent(pendingPerm.requestId)}/resolve`,
        { decision: 'allow_once', reason: 'Approved in Wave2 E2E' },
      );
      assert.equal(resolvePermRes.status, 200);
      assert.equal(resolvePermRes.json.status, 'approved');

      // 5. Wait for Planner reactive wakeup -> review_subtask -> submit_final_delivery -> ready_to_merge
      const readyPlanDetail = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${proposedPlan.id}`);
          assert.equal(res.status, 200);
          return res.json.plan.status === 'ready_to_merge' ? res.json : null;
        },
        { timeoutMs: 40_000, message: 'plan ready_to_merge' },
      );

      assert.equal(readyPlanDetail.subtasks.length, 3);
      for (const st of readyPlanDetail.subtasks) {
        assert.equal(st.status, 'merged', `Expected ${st.id} merged, got ${st.status}`);
      }

      // 6. Inspect GET /api/plans/:id/diff & GET /api/subtasks/:id/logs
      const planDiffRes = await d.api('GET', `/api/plans/${proposedPlan.id}/diff`);
      assert.equal(planDiffRes.status, 200);
      assert.ok(planDiffRes.json.dirtySnapshotCommit !== null);
      const diffPaths = planDiffRes.json.files.map((f) => f.path);
      assert.ok(diffPaths.includes('src/opencode-part.ts'));
      assert.ok(diffPaths.includes('src/pi-part.ts'));
      assert.match(planDiffRes.json.unifiedDiff ?? '', /opencode-part\.ts/);

      const ocLogsRes = await d.api('GET', '/api/subtasks/st_w2_opencode/logs?tailLines=100');
      assert.equal(ocLogsRes.status, 200);
      assert.equal(ocLogsRes.json.subtaskId, 'st_w2_opencode');
      assert.ok(ocLogsRes.json.entries.length > 0);

      // 7. Merge into main branch + verify worktree GC
      fs.unlinkSync(path.join(repo.repoDir, 'dirty-draft.txt'));
      const gate = await d.preparePlanMergeGate(proposedPlan.id);
      const mergeRes = await d.api('POST', `/api/plans/${proposedPlan.id}/merge`, {
        ...gate,
        strategy: 'merge_commit',
        cleanupWorktrees: true,
      });
      assert.equal(mergeRes.status, 200);
      assert.equal(mergeRes.json.plan.status, 'merged');
      assert.ok(mergeRes.json.cleanedWorktreePaths.length >= 1);
      assert.equal(repo.exists('src/opencode-part.ts'), true);
      assert.equal(repo.exists('src/pi-part.ts'), true);
      assert.equal(
        fs.existsSync(approveRes.json.integrationWorktree.worktreePath),
        false,
        'Integration worktree must be garbage-collected after merge',
      );

      const eventTypes = new Set(wsCollector.events.map((e) => e.event_type));
      for (const expected of [
        'plan.created',
        'plan.planner_wakeup',
        'worktree.integration_created',
        'worktree.subtask_created',
        'subtask.review_recorded',
        'worktree.cleaned',
        'plan.merged',
      ]) {
        assert.ok(eventTypes.has(expected), `Expected WS event ${expected}`);
      }
    } finally {
      if (wsCollector) {
        await wsCollector.close();
      }
      await d.dispose();
    }
  });

  it('enforces negative gates: non-planner MCP -32601, allow_paths_violation merge abort + worktree retention, and rate_limited worktree/session preservation', async () => {
    const d = await startWave2Daemon({ label: 'm5-neg', seedAuth: true });

    try {
      // 1. Negative Gate: non-planner MCP token calling propose_plan -> -32601
      const execRun = await d.api('POST', '/api/driver-runs', {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] hold executor mcp session',
      });
      assert.equal(execRun.status, 202);
      const { runId: execRunId, sessionId: execSessionId } = execRun.json;
      const mcpConfigPath = path.join(d.stateDir, 'sessions', execSessionId, 'mcp-config.json');
      await d.waitUntil(() => fs.existsSync(mcpConfigPath), {
        message: 'executor mcp-config.json',
      });
      const mcpCfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
      const execToken = String(
        mcpCfg.mcpServers['agent-delegate']?.headers?.Authorization ?? '',
      ).replace(/^Bearer /, '');
      assert.ok(execToken.length > 0, 'Expected executor MCP session token');

      const rpcRes = await d.rawHttp({
        method: 'POST',
        path: '/mcp',
        headers: {
          Authorization: `Bearer ${execToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'propose_plan', arguments: {} },
        },
      });
      assert.equal(rpcRes.status, 200);
      assert.equal(rpcRes.json?.id, 42);
      assert.equal(rpcRes.json?.error?.code, -32601);

      await d.api('POST', `/api/driver-runs/${encodeURIComponent(execRunId)}/abort`, {});

      // Setup workspace + agents for allow_paths_violation and rate_limited gates
      const repo = d.createGitRepo({ label: 'm5-neg-repo' });
      const ws = (
        await d.api('POST', '/api/workspaces', {
          name: 'M5 Negative Gates WS',
          repoPath: repo.repoDir,
        })
      ).json.workspace;
      const agPlanner = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Neg Planner',
          adapterId: 'claude-code',
        })
      ).json.agent;
      const agPi = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Neg Pi',
          adapterId: 'pi',
          canDelegate: false,
        })
      ).json.agent;
      const agCodex = (
        await d.api('POST', '/api/roster-agents', {
          displayName: 'Neg Codex',
          adapterId: 'codex',
        })
      ).json.agent;

      // 2. Negative Gate: allow_paths_violation -> merge aborted & worktree retained
      const chOob = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# OOB Planner',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'OOB Guard Plan',
            summary: 'Verify allow_paths_violation aborts merge and retains worktree',
            subtasks: [
              {
                id: 'st_w2_oob',
                title: 'Out-of-scope write',
                prompt:
                  '[scenario:allow-paths-violation] [violation:outside-forbidden.txt] Write out of scope',
                assigneeRosterId: agPi.id,
                allowPaths: ['src/index.ts'],
              },
            ],
          },
        },
      });

      await d.api('POST', `/api/channels/${chOob.id}/messages`, {
        content: 'Propose OOB test plan',
      });
      const oobPlan = await d.waitUntil(
        async () => {
          const res = await d.api(
            'GET',
            `/api/workspaces/${ws.id}/plans?plannerChannelId=${encodeURIComponent(chOob.id)}`,
          );
          return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
        },
        { timeoutMs: 25_000, message: 'OOB plan awaiting_approval' },
      );

      const oobApprove = await d.api('POST', `/api/plans/${oobPlan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(oobApprove.status, 200);

      const oobDetail = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${oobPlan.id}`);
          const st = res.json.subtasks.find((s) => s.id === 'st_w2_oob');
          return st && st.status === 'failed' ? res.json : null;
        },
        { timeoutMs: 25_000, message: 'st_w2_oob failed on allow_paths_violation' },
      );

      const oobSubtask = oobDetail.subtasks[0];
      assert.equal(oobSubtask.mergedCommit, null);
      assert.ok(oobDetail.runs[0].outOfScopePaths.includes('outside-forbidden.txt'));
      assert.ok(oobSubtask.subtaskWorktreePath !== null);
      assert.equal(
        fs.existsSync(oobSubtask.subtaskWorktreePath),
        true,
        'Subtask worktree must be retained on allow_paths_violation for inspection/fix',
      );
      assert.equal(
        fs.existsSync(
          path.join(oobApprove.json.integrationWorktree.worktreePath, 'outside-forbidden.txt'),
        ),
        false,
        'Out-of-scope file must NOT be merged into integration worktree',
      );
      assert.notEqual(oobDetail.plan.status, 'ready_to_merge');

      const cancelOob = await d.api('POST', `/api/plans/${oobPlan.id}/cancel`, {
        reason: 'Clean up OOB test plan',
        cleanupWorktrees: true,
      });
      assert.equal(cancelOob.status, 200);

      // 3. Negative Gate: rate_limited -> worktree & cliSessionId preserved
      const chRate = (
        await d.api('POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: '# Rate Limit Planner',
          plannerAgentId: agPlanner.id,
        })
      ).json.channel;

      d.setScenario({
        'claude-code': {
          scenario: 'planner-mcp',
          proposePlan: {
            title: 'Rate Limit Plan',
            summary: 'Verify rate_limited preserves worktree and cliSessionId',
            subtasks: [
              {
                id: 'st_w2_rl',
                title: 'Hit rate limit',
                prompt: '[scenario:rate-limit] Hit 429 rate limit',
                assigneeRosterId: agCodex.id,
                allowPaths: ['src/index.ts'],
              },
            ],
          },
        },
      });

      await d.api('POST', `/api/channels/${chRate.id}/messages`, {
        content: 'Propose rate-limit test plan',
      });
      const rlPlan = await d.waitUntil(
        async () => {
          const res = await d.api(
            'GET',
            `/api/workspaces/${ws.id}/plans?plannerChannelId=${encodeURIComponent(chRate.id)}`,
          );
          return res.json.plans.find((p) => p.status === 'awaiting_approval') ?? null;
        },
        { timeoutMs: 25_000, message: 'RL plan awaiting_approval' },
      );

      const rlApprove = await d.api('POST', `/api/plans/${rlPlan.id}/approve`, {
        baselineMode: 'clean_head',
      });
      assert.equal(rlApprove.status, 200);

      const rlDetail = await d.waitUntil(
        async () => {
          const res = await d.api('GET', `/api/plans/${rlPlan.id}`);
          const st = res.json.subtasks.find((s) => s.id === 'st_w2_rl');
          return st && st.status === 'rate_limited' ? res.json : null;
        },
        { timeoutMs: 25_000, message: 'st_w2_rl rate_limited' },
      );

      const rlSubtask = rlDetail.subtasks[0];
      assert.ok(rlSubtask.subtaskWorktreePath !== null);
      assert.equal(
        fs.existsSync(rlSubtask.subtaskWorktreePath),
        true,
        'Subtask worktree must be preserved on rate_limited',
      );
      assert.ok(
        typeof rlSubtask.cliSessionId === 'string' && rlSubtask.cliSessionId.length > 0,
        'cliSessionId must be preserved on rate_limited',
      );
      assert.equal(rlDetail.runs[0].status, 'rate_limited');

      const cancelRl = await d.api('POST', `/api/plans/${rlPlan.id}/cancel`, {
        reason: 'Clean up rate limit test plan',
        cleanupWorktrees: true,
      });
      assert.equal(cancelRl.status, 200);
    } finally {
      await d.dispose();
    }
  });
});
