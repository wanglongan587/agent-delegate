import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempGitRepo } from '@agent-delegate/test-kit';
import { ensureStateDirectories, resolveStatePaths } from '../../config/index.js';
import { SqliteStore } from '../sqlite/index.js';
import { captureWorkspaceBaseline } from './baseline-scanner.js';
import { isDaemonManagedDelegateRef } from './git-fs-primitives.js';
import { verifyAllowPaths } from './workspace-allow-paths-verifier.js';
import { WorktreeManager } from './worktree-manager.js';
import { removeDirWithTransientRetry } from './worktree-snapshot-gc.js';

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('git-overlay dogfood regressions: refs/delegate, git hooks, and subtask ordering', () => {
  it('ignores daemon-managed refs/delegate/* updates during readOnly turns while still catching rogue branch/tag edits', async () => {
    assert.equal(isDaemonManagedDelegateRef('refs/delegate'), true);
    assert.equal(isDaemonManagedDelegateRef('refs/delegate/plans/p1/subtasks/backend'), true);
    assert.equal(isDaemonManagedDelegateRef('refs/heads/delegate/old'), true);
    assert.equal(isDaemonManagedDelegateRef('refs/heads/main'), false);
    assert.equal(isDaemonManagedDelegateRef('refs/tags/v1'), false);

    const rootDir = makeTempDir('ad-refs-delegate-test-');
    try {
      const repoDir = createTempGitRepo(rootDir, 'repo', 'main');
      const headSha = gitSync(repoDir, ['rev-parse', 'HEAD']);

      const baseline = await captureWorkspaceBaseline(repoDir);

      // Simulate WorktreeManager creating refs/delegate/plans/<id>/subtasks/<st> while a read-only turn runs.
      gitSync(repoDir, ['update-ref', 'refs/delegate/plans/plan_1/integration', headSha]);
      gitSync(repoDir, ['update-ref', 'refs/delegate/plans/plan_1/subtasks/backend', headSha]);

      const okRes = await verifyAllowPaths(repoDir, baseline, [], { readOnly: true });
      assert.equal(
        okRes.ok,
        true,
        `daemon-managed refs/delegate/* must not trigger .git/refs violation: ${JSON.stringify(okRes.violations)}`,
      );

      // Unauthorized user/agent ref mutation must still be caught.
      gitSync(repoDir, ['branch', 'rogue-branch', headSha]);
      const rogueRes = await verifyAllowPaths(repoDir, baseline, [], { readOnly: true });
      assert.equal(rogueRes.ok, false);
      assert.equal(
        rogueRes.violations.some(
          (v) => v.reason === 'read_only_violation' && v.path === '.git/refs',
        ),
        true,
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('bypasses blocking repository pre-commit and commit-msg hooks during internal subtask/integration merges', async () => {
    const rootDir = makeTempDir('ad-hooks-bypass-test-');
    try {
      const repoDir = createTempGitRepo(rootDir, 'repo-hooks', 'main');
      const statePaths = resolveStatePaths(path.join(rootDir, 'state'));
      ensureStateDirectories(statePaths);

      // Install hooks that unconditionally fail if git commit/merge invokes repository hooks.
      const hooksDir = path.join(repoDir, '.git', 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      for (const hookName of ['pre-commit', 'commit-msg', 'pre-merge-commit']) {
        const hookPath = path.join(hooksDir, hookName);
        fs.writeFileSync(hookPath, '#!/bin/sh\necho "hook blocked" >&2\nexit 1\n', {
          encoding: 'utf8',
          mode: 0o755,
        });
      }

      const manager = new WorktreeManager({ statePaths });
      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_hooks_1',
        repoPath: repoDir,
        targetBranch: 'main',
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan_hooks_1',
        subtaskId: 'backend',
        repoPath: repoDir,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      fs.mkdirSync(path.join(sub.subtaskWorktreePath, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'feature.ts'),
        'export const ok = 1;\n',
      );

      const mergedSub = await manager.acceptAndMergeSubtask({
        planId: 'plan_hooks_1',
        subtaskId: 'backend',
        repoPath: repoDir,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/**'],
      });
      assert.equal(mergedSub.outcome, 'merged');

      // Advance main with a non-conflicting file so runIntegrationVerifyGate must run `git merge --no-ff`
      fs.writeFileSync(path.join(repoDir, 'MAIN_NOTE.md'), 'main advanced\n', 'utf8');
      gitSync(repoDir, ['add', 'MAIN_NOTE.md']);
      gitSync(repoDir, ['commit', '--no-verify', '-m', 'main advances']);

      const gateRes = await manager.runIntegrationVerifyGate({
        planId: 'plan_hooks_1',
        repoPath: repoDir,
        targetBranch: 'main',
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      assert.equal(gateRes.outcome, 'passed');
      assert.equal(gateRes.mainMerged, true);

      const mergedTarget = await manager.mergeIntegrationToTarget({
        planId: 'plan_hooks_1',
        repoPath: repoDir,
        targetBranch: 'main',
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        strategy: 'merge_commit',
      });
      assert.ok(mergedTarget.mergedCommit.length >= 7);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature.ts')), true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('preserves declared subtask insertion order in SubtasksRepository.listByPlan when timestamps are identical', () => {
    const rootDir = makeTempDir('ad-subtask-order-test-');
    try {
      const statePaths = resolveStatePaths(path.join(rootDir, 'state'));
      ensureStateDirectories(statePaths);
      const store = new SqliteStore({ dbPath: statePaths.dbPath });
      try {
        const ws = store.repos.workspaces.create({
          id: 'ws_order_1',
          name: 'Order Test',
          kind: 'virtual',
          repoPath: null,
        });
        const agent = store.repos.rosterAgents.create({
          id: 'ag_order_1',
          displayName: 'Planner',
          adapterId: 'codex',
        });
        const ch = store.repos.channels.create({
          id: 'ch_order_1',
          workspaceId: ws.id,
          type: 'planner',
          title: 'Order Channel',
          plannerAgentId: agent.id,
        });
        const sameTs = '2027-01-02T05:48:50.600Z';
        const plan = store.repos.executionPlans.create({
          id: 'plan_order_1',
          workspaceId: ws.id,
          plannerChannelId: ch.id,
          plannerAgentId: agent.id,
          title: 'Order Plan',
          summary: 'Declaration order check',
          status: 'awaiting_approval',
          createdAt: sameTs,
          updatedAt: sameTs,
        });
        for (const id of ['backend', 'web', 'verify', 'review']) {
          store.repos.subtasks.create({
            id,
            planId: plan.id,
            title: `Task ${id}`,
            prompt: `Do ${id}`,
            assigneeRosterId: agent.id,
            createdAt: sameTs,
            updatedAt: sameTs,
          });
        }
        assert.deepEqual(
          store.repos.subtasks.listByPlan(plan.id).map((s) => s.id),
          ['backend', 'web', 'verify', 'review'],
        );
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('syncs refs/delegate/plans/<id>/integration to integrationWorktree HEAD even on merge_conflict', async () => {
    const rootDir = makeTempDir('ad-integ-ref-sync-test-');
    try {
      const repoDir = createTempGitRepo(rootDir, 'repo-ref-sync', 'main');
      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src', 'shared.ts'), 'export const v = 0;\n', 'utf8');
      gitSync(repoDir, ['add', 'src/shared.ts']);
      gitSync(repoDir, ['commit', '-m', 'seed shared']);

      const statePaths = resolveStatePaths(path.join(rootDir, 'state'));
      ensureStateDirectories(statePaths);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_ref_sync',
        repoPath: repoDir,
        targetBranch: 'main',
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan_ref_sync',
        subtaskId: 'sub_conflict',
        repoPath: repoDir,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      // Manually advance detached integration worktree HEAD without updating refs/delegate/*
      fs.writeFileSync(
        path.join(integration.integrationWorktreePath, 'src', 'shared.ts'),
        'export const v = 99;\n',
        'utf8',
      );
      gitSync(integration.integrationWorktreePath, ['add', 'src/shared.ts']);
      gitSync(integration.integrationWorktreePath, ['commit', '-m', 'manual integration commit']);
      const actualIntegHead = gitSync(integration.integrationWorktreePath, ['rev-parse', 'HEAD']);

      // Conflicting subtask edit
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'shared.ts'),
        'export const v = 2;\n',
        'utf8',
      );
      const res = await manager.acceptAndMergeSubtask({
        planId: 'plan_ref_sync',
        subtaskId: 'sub_conflict',
        repoPath: repoDir,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/shared.ts'],
      });
      assert.equal(res.outcome, 'merge_conflict');

      const syncedRefSha = gitSync(repoDir, [
        'rev-parse',
        '--verify',
        'refs/delegate/plans/plan_ref_sync/integration',
      ]);
      assert.equal(syncedRefSha, actualIntegHead);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('retries transient Windows EBUSY/EPERM/ENOTEMPTY rm errors and rethrows persistent or non-transient errors', async () => {
    const makeErr = (code: string): NodeJS.ErrnoException =>
      Object.assign(new Error(`simulated ${code}`), { code });

    // 1. Transient errors recover on attempt 4 with linear backoff
    const delays: number[] = [];
    let calls = 0;
    const codes = ['EBUSY', 'EPERM', 'ENOTEMPTY'];
    await removeDirWithTransientRetry('/fake/dir', {
      maxAttempts: 5,
      rmFn: async () => {
        const idx = calls;
        calls += 1;
        if (idx < codes.length) {
          throw makeErr(codes[idx]!);
        }
      },
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });
    assert.equal(calls, 4);
    assert.deepEqual(delays, [150, 300, 450]);

    // 2. ENOENT resolves immediately as already removed
    let enoentCalls = 0;
    await removeDirWithTransientRetry('/fake/missing', {
      maxAttempts: 5,
      rmFn: async () => {
        enoentCalls += 1;
        throw makeErr('ENOENT');
      },
      sleepFn: async () => {
        throw new Error('must not sleep on ENOENT');
      },
    });
    assert.equal(enoentCalls, 1);

    // 3. Persistent EBUSY exhausts maxAttempts and rethrows
    let persistentCalls = 0;
    const persistentDelays: number[] = [];
    await assert.rejects(
      () =>
        removeDirWithTransientRetry('/fake/locked', {
          maxAttempts: 3,
          rmFn: async () => {
            persistentCalls += 1;
            throw makeErr('EBUSY');
          },
          sleepFn: async (ms) => {
            persistentDelays.push(ms);
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EBUSY',
    );
    assert.equal(persistentCalls, 3);
    assert.deepEqual(persistentDelays, [150, 300]);

    // 4. Non-transient error fails immediately without sleeping
    let invalidCalls = 0;
    await assert.rejects(
      () =>
        removeDirWithTransientRetry('/fake/invalid', {
          maxAttempts: 5,
          rmFn: async () => {
            invalidCalls += 1;
            throw makeErr('EINVAL');
          },
          sleepFn: async () => {
            throw new Error('must not sleep on non-transient error');
          },
        }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EINVAL',
    );
    assert.equal(invalidCalls, 1);
  });
});
