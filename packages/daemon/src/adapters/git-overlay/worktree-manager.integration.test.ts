import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveStatePaths, type StatePaths } from '../../config/state-paths.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import type { DagOrchestratorOptions } from '../../application/plans/dag-orchestrator-types.js';
import { buildScrubbedEnv } from '../../config/index.js';
import { WorktreeManager } from './worktree-manager.js';
import type { PrCommandInvocation, PrCommandRunner } from '../../ports/worktree.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const realDir = fs.realpathSync.native(dir);
  tempRoots.push(realDir);
  return realDir;
}

function createState(parentDir: string): StatePaths {
  const stateDir = path.join(parentDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  return resolveStatePaths(stateDir);
}

function gitSync(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createGitRepo(
  parentDir: string,
  name = 'repo',
  options?: { readonly branch?: string; readonly configureUser?: boolean },
): { repoPath: string; initialCommit: string } {
  const repoPath = path.join(parentDir, name);
  const branch = options?.branch ?? 'main';
  fs.mkdirSync(repoPath, { recursive: true });
  gitSync(repoPath, ['init', '-b', branch]);
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  if (options?.configureUser !== false) {
    gitSync(repoPath, ['config', 'user.name', 'Repo Tester']);
    gitSync(repoPath, ['config', 'user.email', 'tester@example.com']);
  }
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Initial Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoPath, 'src', 'remove-me.ts'),
    'export const old = true;\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoPath, '.gitignore'), 'ignored-dir/\n*.log\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, [
    '-c',
    'user.name=Repo Tester',
    '-c',
    'user.email=tester@example.com',
    'commit',
    '-m',
    'initial commit',
  ]);
  const initialCommit = gitSync(repoPath, ['rev-parse', '--verify', 'HEAD']).trim();
  return { repoPath, initialCommit };
}

function readIndexTreeSha(repoPath: string): string {
  return gitSync(repoPath, ['write-tree']).trim();
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      // Windows may briefly retain a child process's working directory after exit.
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

describe('WorktreeManager', () => {
  describe('inspectRepoState', () => {
    it('rejects missing or non-git directories with 400 NOT_GIT_BOUND', async () => {
      const root = createTempDir('wt-inspect-');
      const statePaths = createState(root);
      const manager = new WorktreeManager({ statePaths });

      await assert.rejects(
        () => manager.inspectRepoState(path.join(root, 'does-not-exist')),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'NOT_GIT_BOUND',
      );

      const plainDir = path.join(root, 'plain');
      fs.mkdirSync(plainDir, { recursive: true });
      await assert.rejects(
        () => manager.inspectRepoState(plainDir),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'NOT_GIT_BOUND',
      );
    });

    it('rejects invalid targetBranch and detached HEAD with 400 INVALID_TARGET_BRANCH', async () => {
      const root = createTempDir('wt-branch-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      await assert.rejects(
        () => manager.inspectRepoState(repoPath, 'nonexistent-branch'),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_TARGET_BRANCH',
      );

      gitSync(repoPath, ['checkout', '--detach', initialCommit]);
      await assert.rejects(
        () => manager.inspectRepoState(repoPath),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_TARGET_BRANCH',
      );
    });

    it('resolves repo metadata and changedFiles via porcelain -z', async () => {
      const root = createTempDir('wt-state-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Modified\n', 'utf8');
      fs.writeFileSync(path.join(repoPath, 'src', 'new file.ts'), 'export const x = 2;\n', 'utf8');

      // Ensure inherited GIT_DIR / GIT_WORK_TREE from a parent environment do not corrupt inspection.
      const prevGitDir = process.env['GIT_DIR'];
      const prevGitWorkTree = process.env['GIT_WORK_TREE'];
      process.env['GIT_DIR'] = path.join(root, 'bogus.git');
      process.env['GIT_WORK_TREE'] = path.join(root, 'bogus-wt');
      try {
        const info = await manager.inspectRepoState(path.join(repoPath, 'src'));
        assert.equal(fs.realpathSync(info.gitTopLevel), fs.realpathSync(repoPath));
        assert.equal(fs.realpathSync(info.gitDir), fs.realpathSync(path.join(repoPath, '.git')));
        assert.equal(info.targetBranch, 'main');
        assert.equal(info.baseCommit, initialCommit);
        assert.deepEqual(info.changedFiles, ['README.md', 'src/new file.ts']);
      } finally {
        if (prevGitDir === undefined) {
          delete process.env['GIT_DIR'];
        } else {
          process.env['GIT_DIR'] = prevGitDir;
        }
        if (prevGitWorkTree === undefined) {
          delete process.env['GIT_WORK_TREE'];
        } else {
          process.env['GIT_WORK_TREE'] = prevGitWorkTree;
        }
      }
    });
  });

  describe('createIntegrationWorktree & dirty_snapshot', () => {
    it('throws 409 DIRTY_WORKING_TREE when repo is dirty and baselineMode is omitted', async () => {
      const root = createTempDir('wt-dirty-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 99;\n', 'utf8');

      await assert.rejects(
        () =>
          manager.createIntegrationWorktree({
            planId: 'plan-dirty-1',
            repoPath,
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorktreeManagerError);
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'DIRTY_WORKING_TREE');
          const details = err.details as { changedFiles?: string[] } | undefined;
          assert.deepEqual(details?.changedFiles, ['src/app.ts']);
          return true;
        },
      );
    });

    it('creates clean_head integration worktree when repo is clean', async () => {
      const root = createTempDir('wt-clean-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const result = await manager.createIntegrationWorktree({
        planId: 'plan-clean-1',
        repoPath,
      });

      assert.equal(result.baselineMode, 'clean_head');
      assert.equal(result.dirtySnapshotCommit, null);
      assert.equal(result.baseCommit, initialCommit);
      assert.equal(result.targetBranch, 'main');
      assert.equal(result.integrationBranch, 'integration/plan-clean-1');
      assert.equal(fs.existsSync(result.integrationWorktreePath), true);
      assert.equal(
        gitSync(result.integrationWorktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
        'HEAD',
      );
      assert.equal(
        gitSync(repoPath, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/heads/integration/',
        ]).trim(),
        '',
      );
      assert.equal(
        gitSync(repoPath, [
          'rev-parse',
          '--verify',
          'refs/delegate/plans/plan-clean-1/integration',
        ]).trim(),
        initialCommit,
      );
    });

    it('creates lossless dirty_snapshot (tracked edits, deletions, untracked) without touching main .git/index or working tree', async () => {
      const root = createTempDir('wt-snap-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root, 'repo', { configureUser: false });
      const manager = new WorktreeManager({ statePaths });

      // Stage one file, modify one tracked file, delete one tracked file, add untracked file, add ignored file.
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Staged Edit\n', 'utf8');
      gitSync(repoPath, ['add', 'README.md']);

      fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 42;\n', 'utf8');
      fs.rmSync(path.join(repoPath, 'src', 'remove-me.ts'));
      fs.writeFileSync(
        path.join(repoPath, 'src', 'untracked.ts'),
        'export const u = true;\n',
        'utf8',
      );
      fs.mkdirSync(path.join(repoPath, 'ignored-dir'), { recursive: true });
      fs.writeFileSync(path.join(repoPath, 'ignored-dir', 'secret.txt'), 'keep-ignored\n', 'utf8');
      const indexTreeBefore = readIndexTreeSha(repoPath);
      const statusBefore = gitSync(repoPath, ['status', '--porcelain=v1', '-z', '-uall']);
      const indexBefore = fs.readFileSync(path.join(repoPath, '.git', 'index'));

      const result = await manager.createIntegrationWorktree({
        planId: 'plan-snap-1',
        repoPath,
        baselineMode: 'dirty_snapshot',
      });

      assert.equal(result.baselineMode, 'dirty_snapshot');
      assert.ok(result.dirtySnapshotCommit !== null && result.dirtySnapshotCommit.length >= 40);
      assert.equal(result.baseCommit, initialCommit);

      // Main repo index and working tree must be 100% untouched.
      const indexAfter = fs.readFileSync(path.join(repoPath, '.git', 'index'));
      assert.equal(Buffer.compare(indexBefore, indexAfter), 0);
      assert.equal(readIndexTreeSha(repoPath), indexTreeBefore);
      assert.equal(gitSync(repoPath, ['status', '--porcelain=v1', '-z', '-uall']), statusBefore);

      // Integration worktree must have all non-ignored dirty changes and NOT ignored files.
      assert.equal(
        fs.readFileSync(path.join(result.integrationWorktreePath, 'README.md'), 'utf8'),
        '# Staged Edit\n',
      );
      assert.equal(
        fs.readFileSync(path.join(result.integrationWorktreePath, 'src', 'app.ts'), 'utf8'),
        'export const app = 42;\n',
      );
      assert.equal(
        fs.existsSync(path.join(result.integrationWorktreePath, 'src', 'remove-me.ts')),
        false,
      );
      assert.equal(
        fs.readFileSync(path.join(result.integrationWorktreePath, 'src', 'untracked.ts'), 'utf8'),
        'export const u = true;\n',
      );
      assert.equal(
        fs.existsSync(path.join(result.integrationWorktreePath, 'ignored-dir', 'secret.txt')),
        false,
      );

      // No leftover .tmp-snapshot-* directories in worktreesDir.
      const worktreeDirEntries = fs.readdirSync(statePaths.worktreesDir);
      assert.equal(
        worktreeDirEntries.some((entry) => entry.startsWith('.tmp-snapshot-')),
        false,
      );
    });

    it('still creates non-null dirtySnapshotCommit when baselineMode is dirty_snapshot on a clean repo', async () => {
      const root = createTempDir('wt-snap-clean-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const result = await manager.createIntegrationWorktree({
        planId: 'plan-snap-clean',
        repoPath,
        baselineMode: 'dirty_snapshot',
      });

      assert.equal(result.baselineMode, 'dirty_snapshot');
      assert.ok(result.dirtySnapshotCommit !== null && result.dirtySnapshotCommit.length >= 40);
    });
  });

  describe('worktreeInitHook & subtask worktree lifecycle', () => {
    it('runs worktreeInitHook with scrubbed env and cleans up on non-zero exit', async () => {
      const root = createTempDir('wt-hook-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const prevToken = process.env['AGENT_DELEGATE_DAEMON_TOKEN'];
      process.env['AGENT_DELEGATE_DAEMON_TOKEN'] = 'super-secret-token-value';
      try {
        const integration = await manager.createIntegrationWorktree({
          planId: 'plan-hook-1',
          repoPath,
          worktreeInitHook:
            "node -e \"const fs = require('fs'); fs.writeFileSync('.hook.log', String(process.env.AGENT_DELEGATE_DAEMON_TOKEN || 'SCRUBBED'))\"",
        });
        assert.equal(
          fs.readFileSync(path.join(integration.integrationWorktreePath, '.hook.log'), 'utf8'),
          'SCRUBBED',
        );

        await assert.rejects(
          () =>
            manager.createSubtaskWorktree({
              planId: 'plan-hook-1',
              subtaskId: 'task-fail',
              repoPath,
              integrationWorktreePath: integration.integrationWorktreePath,
              integrationBranch: integration.integrationBranch,
              worktreeInitHook: 'node -e "process.stderr.write(\'boom\'); process.exit(7)"',
            }),
          (err: unknown) =>
            err instanceof WorktreeManagerError &&
            err.statusCode === 500 &&
            err.code === 'WORKTREE_INIT_HOOK_FAILED',
        );

        const failedSubtaskDir = path.join(
          statePaths.subtaskWorktreesDir,
          'plan-hook-1',
          'task-fail',
        );
        assert.equal(fs.existsSync(failedSubtaskDir), false);
        const branchList = gitSync(repoPath, ['branch', '--list', 'subtask/plan-hook-1/task-fail']);
        assert.equal(branchList.trim(), '');
        const delegateRefList = gitSync(repoPath, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/delegate/plans/plan-hook-1/subtasks/task-fail',
        ]);
        assert.equal(delegateRefList.trim(), '');
      } finally {
        if (prevToken === undefined) {
          delete process.env['AGENT_DELEGATE_DAEMON_TOKEN'];
        } else {
          process.env['AGENT_DELEGATE_DAEMON_TOKEN'] = prevToken;
        }
      }
    });

    it('resetSubtaskWorktree recreates subtask worktree from latest integration HEAD', async () => {
      const root = createTempDir('wt-reset-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-reset-1',
        repoPath,
      });
      const sub1 = await manager.createSubtaskWorktree({
        planId: 'plan-reset-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'src', 'discard.ts'), 'dirty\n', 'utf8');

      // Advance integration HEAD directly (simulating another subtask merged).
      fs.writeFileSync(
        path.join(integration.integrationWorktreePath, 'src', 'upstream.ts'),
        'v2\n',
        'utf8',
      );
      gitSync(integration.integrationWorktreePath, ['add', 'src/upstream.ts']);
      gitSync(integration.integrationWorktreePath, ['commit', '-m', 'upstream change']);
      const newIntHead = gitSync(integration.integrationWorktreePath, ['rev-parse', 'HEAD']).trim();

      const resetRes = await manager.resetSubtaskWorktree({
        planId: 'plan-reset-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      assert.equal(resetRes.baseCommit, newIntHead);
      assert.equal(
        fs.existsSync(path.join(resetRes.subtaskWorktreePath, 'src', 'discard.ts')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(resetRes.subtaskWorktreePath, 'src', 'upstream.ts')),
        true,
      );
    });
  });

  describe('verifySubtaskAllowPaths & acceptAndMergeSubtask', () => {
    it('enforces allowPaths on committed + uncommitted changes and treats [] as whole-workspace while protecting .git', async () => {
      const root = createTempDir('wt-allow-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-allow-1',
        repoPath,
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan-allow-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      // Commit an out-of-scope file AND leave an in-scope untracked file.
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'README.md'), 'forbidden edit\n', 'utf8');
      gitSync(sub.subtaskWorktreePath, ['add', 'README.md']);
      gitSync(sub.subtaskWorktreePath, ['commit', '-m', 'edit readme']);
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'allowed.ts'), 'ok\n', 'utf8');

      const restricted = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: ['src'],
      });
      assert.equal(restricted.ok, false);
      assert.deepEqual(restricted.outOfScopePaths, ['README.md']);
      assert.deepEqual(restricted.changedPaths, ['README.md', 'src/allowed.ts']);

      // acceptAndMergeSubtask aborts on allow_paths_violation and retains subtask worktree.
      const mergeAttempt = await manager.acceptAndMergeSubtask({
        planId: 'plan-allow-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src'],
      });
      assert.deepEqual(mergeAttempt, {
        outcome: 'allow_paths_violation',
        outOfScopePaths: ['README.md'],
      });
      assert.equal(fs.existsSync(sub.subtaskWorktreePath), true);

      // With allowPaths: [], whole workspace is allowed.
      const whole = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: [],
      });
      assert.equal(whole.ok, true);
      assert.deepEqual(whole.outOfScopePaths, []);

      // Symlink / junction escaping worktree must still be rejected even with allowPaths: [].
      const outsideDir = path.join(root, 'outside-escape');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret\n', 'utf8');
      if (process.platform === 'win32') {
        fs.symlinkSync(
          outsideDir,
          path.join(sub.subtaskWorktreePath, 'src', 'escape-dir'),
          'junction',
        );
        const escaped = await manager.verifySubtaskAllowPaths({
          subtaskWorktreePath: sub.subtaskWorktreePath,
          baseCommit: sub.baseCommit,
          allowPaths: [],
        });
        assert.equal(escaped.ok, false);
        assert.equal(
          escaped.outOfScopePaths.some((p) => p.startsWith('src/escape-dir')),
          true,
          `Expected escape-dir in outOfScopePaths, got ${JSON.stringify(escaped.outOfScopePaths)}`,
        );
      } else {
        fs.symlinkSync(outsideFile, path.join(sub.subtaskWorktreePath, 'src', 'escape-link.txt'));
        const escaped = await manager.verifySubtaskAllowPaths({
          subtaskWorktreePath: sub.subtaskWorktreePath,
          baseCommit: sub.baseCommit,
          allowPaths: [],
        });
        assert.equal(escaped.ok, false);
        assert.deepEqual(escaped.outOfScopePaths, ['src/escape-link.txt']);
      }
    });

    it('serializes parallel acceptAndMergeSubtask calls via per-planId mutex and handles no-op + auto-commit without git user config', async () => {
      const root = createTempDir('wt-parallel-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root, 'repo', { configureUser: false });
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-par-1',
        repoPath,
      });

      const [sub1, sub2, sub3] = await Promise.all([
        manager.createSubtaskWorktree({
          planId: 'plan-par-1',
          subtaskId: 't1',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
        }),
        manager.createSubtaskWorktree({
          planId: 'plan-par-1',
          subtaskId: 't2',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
        }),
        manager.createSubtaskWorktree({
          planId: 'plan-par-1',
          subtaskId: 't3',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
        }),
      ]);

      // Leave changes uncommitted in t1 and t2; leave t3 completely clean (no-op).
      fs.writeFileSync(
        path.join(sub1.subtaskWorktreePath, 'src', 'one.ts'),
        'export const one = 1;\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(sub2.subtaskWorktreePath, 'src', 'two.ts'),
        'export const two = 2;\n',
        'utf8',
      );

      const [res1, res2, res3] = await Promise.all([
        manager.acceptAndMergeSubtask({
          planId: 'plan-par-1',
          subtaskId: 't1',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
          subtaskWorktreePath: sub1.subtaskWorktreePath,
          subtaskBranch: sub1.subtaskBranch,
          baseCommit: sub1.baseCommit,
          allowPaths: ['src'],
        }),
        manager.acceptAndMergeSubtask({
          planId: 'plan-par-1',
          subtaskId: 't2',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
          subtaskWorktreePath: sub2.subtaskWorktreePath,
          subtaskBranch: sub2.subtaskBranch,
          baseCommit: sub2.baseCommit,
          allowPaths: ['src'],
        }),
        manager.acceptAndMergeSubtask({
          planId: 'plan-par-1',
          subtaskId: 't3',
          repoPath,
          integrationWorktreePath: integration.integrationWorktreePath,
          integrationBranch: integration.integrationBranch,
          subtaskWorktreePath: sub3.subtaskWorktreePath,
          subtaskBranch: sub3.subtaskBranch,
          baseCommit: sub3.baseCommit,
          allowPaths: ['src'],
        }),
      ]);

      assert.equal(res1.outcome, 'merged');
      assert.equal(res2.outcome, 'merged');
      assert.equal(res3.outcome, 'merged');
      assert.equal(res1.worktreeCleaned, true);
      assert.equal(res2.worktreeCleaned, true);
      assert.equal(res3.worktreeCleaned, true);

      assert.equal(
        fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'one.ts')),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'two.ts')),
        true,
      );
      assert.equal(fs.existsSync(sub1.subtaskWorktreePath), false);
      assert.equal(fs.existsSync(sub2.subtaskWorktreePath), false);
      assert.equal(fs.existsSync(sub3.subtaskWorktreePath), false);
      assert.equal(fs.existsSync(path.join(statePaths.subtaskWorktreesDir, 'plan-par-1')), false);
    });

    it('reports merge_conflict with conflictFiles and conflictDetails, aborts cleanly, and retains subtask worktree', async () => {
      const root = createTempDir('wt-conflict-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-conf-1',
        repoPath,
      });

      const sub1 = await manager.createSubtaskWorktree({
        planId: 'plan-conf-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      const sub2 = await manager.createSubtaskWorktree({
        planId: 'plan-conf-1',
        subtaskId: 't2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      fs.writeFileSync(
        path.join(sub1.subtaskWorktreePath, 'src', 'app.ts'),
        'export const app = "from-t1";\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(sub2.subtaskWorktreePath, 'src', 'app.ts'),
        'export const app = "from-t2";\n',
        'utf8',
      );

      const merged1 = await manager.acceptAndMergeSubtask({
        planId: 'plan-conf-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub1.subtaskWorktreePath,
        subtaskBranch: sub1.subtaskBranch,
        baseCommit: sub1.baseCommit,
        allowPaths: ['src'],
      });
      assert.equal(merged1.outcome, 'merged');

      const conflict2 = await manager.acceptAndMergeSubtask({
        planId: 'plan-conf-1',
        subtaskId: 't2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src'],
      });
      assert.equal(conflict2.outcome, 'merge_conflict');
      assert.deepEqual(conflict2.conflictFiles, ['src/app.ts']);
      assert.ok(conflict2.conflictDetails.length > 0);
      assert.equal(fs.existsSync(sub2.subtaskWorktreePath), true);

      // Integration worktree must have no lingering merge conflict state.
      assert.equal(
        gitSync(integration.integrationWorktreePath, ['status', '--porcelain']).trim(),
        '',
      );
      assert.equal(
        fs.existsSync(
          path.join(
            gitSync(integration.integrationWorktreePath, [
              'rev-parse',
              '--absolute-git-dir',
            ]).trim(),
            'MERGE_HEAD',
          ),
        ),
        false,
      );
    });

    it('aborts acceptAndMergeSubtask without merging if verifyFirstCommand fails', async () => {
      const root = createTempDir('wt-verify-first-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-verify-1',
        repoPath,
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan-verify-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'feature.ts'),
        'export const f = 1;\n',
        'utf8',
      );

      await assert.rejects(
        () =>
          manager.acceptAndMergeSubtask({
            planId: 'plan-verify-1',
            subtaskId: 't1',
            repoPath,
            integrationWorktreePath: integration.integrationWorktreePath,
            integrationBranch: integration.integrationBranch,
            subtaskWorktreePath: sub.subtaskWorktreePath,
            subtaskBranch: sub.subtaskBranch,
            baseCommit: sub.baseCommit,
            allowPaths: ['src'],
            verifyFirstCommand: 'node -e "process.stderr.write(\'lint failed\'); process.exit(2)"',
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError && err.code === 'VERIFY_COMMAND_FAILED',
      );
      assert.equal(
        fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'feature.ts')),
        false,
      );
      assert.equal(fs.existsSync(sub.subtaskWorktreePath), true);
    });
  });

  describe('getPlanDiff & getSubtaskDiff', () => {
    it('computes getPlanDiff excluding dirtySnapshotCommit baseline and getSubtaskDiff before and after GC', async () => {
      const root = createTempDir('wt-diff-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths, maxDiffBytes: 256 });

      // Pre-existing dirty change captured in dirtySnapshotCommit.
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# User Dirty Edit\n', 'utf8');

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-diff-1',
        repoPath,
        baselineMode: 'dirty_snapshot',
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan-diff-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      // One committed file and one untracked file in subtask worktree.
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'app.ts'),
        'export const app = 200;\n',
        'utf8',
      );
      gitSync(sub.subtaskWorktreePath, ['add', 'src/app.ts']);
      gitSync(sub.subtaskWorktreePath, ['commit', '-m', 'update app']);
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'untracked-new.ts'),
        'export const n = 1;\n',
        'utf8',
      );

      // Live subtask diff includes both committed and untracked edits without mutating index.
      const subIndexBefore = fs.readFileSync(
        path.join(
          gitSync(sub.subtaskWorktreePath, ['rev-parse', '--absolute-git-dir']).trim(),
          'index',
        ),
      );
      const liveDiff = await manager.getSubtaskDiff({
        repoPath,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        integrationBranch: integration.integrationBranch,
      });
      const subIndexAfter = fs.readFileSync(
        path.join(
          gitSync(sub.subtaskWorktreePath, ['rev-parse', '--absolute-git-dir']).trim(),
          'index',
        ),
      );
      assert.equal(Buffer.compare(subIndexBefore, subIndexAfter), 0);
      assert.deepEqual(liveDiff.files.map((f) => f.path).sort(), [
        'src/app.ts',
        'src/untracked-new.ts',
      ]);
      assert.ok((liveDiff.unifiedDiff ?? '').includes('src/untracked-new.ts'));

      const merged = await manager.acceptAndMergeSubtask({
        planId: 'plan-diff-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src'],
      });
      assert.equal(merged.outcome, 'merged');
      assert.equal(fs.existsSync(sub.subtaskWorktreePath), false);

      // Post-GC subtask diff uses mergedCommit cleanly.
      const postGcDiff = await manager.getSubtaskDiff({
        repoPath,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        mergedCommit: merged.mergedCommit,
        integrationBranch: integration.integrationBranch,
        statOnly: true,
      });
      assert.equal(postGcDiff.unifiedDiff, null);
      assert.equal(postGcDiff.truncated, false);
      assert.deepEqual(postGcDiff.files.map((f) => f.path).sort(), [
        'src/app.ts',
        'src/untracked-new.ts',
      ]);

      // Plan diff diffs dirtySnapshotCommit..integrationBranch, so README.md is excluded!
      const planDiff = await manager.getPlanDiff({
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        baseRef: initialCommit,
        dirtySnapshotCommit: integration.dirtySnapshotCommit,
        integrationBranch: integration.integrationBranch,
      });
      assert.equal(planDiff.dirtySnapshotCommit, integration.dirtySnapshotCommit);
      assert.deepEqual(planDiff.files.map((f) => f.path).sort(), [
        'src/app.ts',
        'src/untracked-new.ts',
      ]);
      // maxDiffBytes: 256 triggers truncation on full diff.
      assert.equal(planDiff.truncated, true);
      assert.ok((planDiff.unifiedDiff ?? '').length <= 256);
    });
  });

  describe('mergeIntegrationToTarget, createPullRequest, & cleanupPlanWorktrees', () => {
    it('guards against dirty main repo, supports merge_commit / squash / ff_only, aborts on conflict, and runs GC', async () => {
      const root = createTempDir('wt-final-merge-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-merge-1',
        repoPath,
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan-merge-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'delivered.ts'),
        'export const d = 1;\n',
        'utf8',
      );
      const mergedSub = await manager.acceptAndMergeSubtask({
        planId: 'plan-merge-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src'],
        cleanupSubtaskWorktree: false,
      });
      assert.equal(mergedSub.outcome, 'merged');

      // Dirty main repo guard -> 409 DIRTY_WORKING_TREE.
      fs.writeFileSync(path.join(repoPath, 'README.md'), 'user local edit\n', 'utf8');
      await assert.rejects(
        () =>
          manager.mergeIntegrationToTarget({
            planId: 'plan-merge-1',
            repoPath,
            targetBranch: 'main',
            integrationBranch: integration.integrationBranch,
            integrationWorktreePath: integration.integrationWorktreePath,
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 409 &&
          err.code === 'DIRTY_WORKING_TREE',
      );

      // Simulate main advancing with conflicting change -> 409 MERGE_CONFLICT & clean abort.
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Initial Repo\n', 'utf8');
      fs.writeFileSync(path.join(repoPath, 'src', 'delivered.ts'), 'main conflicting\n', 'utf8');
      gitSync(repoPath, ['add', 'src/delivered.ts']);
      gitSync(repoPath, ['commit', '-m', 'main conflict']);

      await assert.rejects(
        () =>
          manager.mergeIntegrationToTarget({
            planId: 'plan-merge-1',
            repoPath,
            targetBranch: 'main',
            integrationBranch: integration.integrationBranch,
            integrationWorktreePath: integration.integrationWorktreePath,
            strategy: 'merge_commit',
          }),
        (err: unknown) => {
          assert.ok(err instanceof WorktreeManagerError);
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'MERGE_CONFLICT');
          const details = err.details as { conflictFiles?: string[] } | undefined;
          assert.deepEqual(details?.conflictFiles, ['src/delivered.ts']);
          return true;
        },
      );
      assert.equal(gitSync(repoPath, ['status', '--porcelain']).trim(), '');

      // Reset main back to clean non-conflicting commit and test squash + full GC.
      gitSync(repoPath, ['reset', '--hard', 'HEAD~1']);
      const finalMerge = await manager.mergeIntegrationToTarget({
        planId: 'plan-merge-1',
        repoPath,
        targetBranch: 'main',
        integrationBranch: integration.integrationBranch,
        integrationWorktreePath: integration.integrationWorktreePath,
        strategy: 'squash',
        commitMessage: 'feat: squash delivered plan',
      });

      assert.equal(finalMerge.targetBranch, 'main');
      assert.ok(finalMerge.mergedCommit.length >= 40);
      assert.equal(fs.existsSync(path.join(repoPath, 'src', 'delivered.ts')), true);
      assert.equal(fs.existsSync(integration.integrationWorktreePath), false);
      assert.equal(fs.existsSync(sub.subtaskWorktreePath), false);
      assert.ok(finalMerge.cleanedWorktreePaths.includes(integration.integrationWorktreePath));
      assert.ok(finalMerge.cleanedWorktreePaths.includes(sub.subtaskWorktreePath));
      assert.equal(gitSync(repoPath, ['branch', '--list', 'integration/plan-merge-1']).trim(), '');
      assert.equal(gitSync(repoPath, ['branch', '--list', 'subtask/plan-merge-1/*']).trim(), '');
      assert.equal(
        gitSync(repoPath, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/delegate/plans/plan-merge-1/',
        ]).trim(),
        '',
      );
    });

    it('supports ff_only strategy when main has not diverged', async () => {
      const root = createTempDir('wt-ff-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-ff-1',
        repoPath,
      });
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan-ff-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'ff.ts'),
        'export const ff = true;\n',
        'utf8',
      );
      await manager.acceptAndMergeSubtask({
        planId: 'plan-ff-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src'],
      });

      const ffRes = await manager.mergeIntegrationToTarget({
        planId: 'plan-ff-1',
        repoPath,
        targetBranch: 'main',
        integrationBranch: integration.integrationBranch,
        integrationWorktreePath: integration.integrationWorktreePath,
        strategy: 'ff_only',
      });
      assert.equal(ffRes.targetBranch, 'main');
      assert.equal(fs.existsSync(path.join(repoPath, 'src', 'ff.ts')), true);
      assert.equal(fs.existsSync(integration.integrationWorktreePath), false);
    });

    it('supports merge_commit strategy, rejects diverged ff_only with 409 MERGE_CONFLICT, and cleans up via cleanupSubtaskWorktree / cleanupPlanWorktrees', async () => {
      const root = createTempDir('wt-mc-gc-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-mc-1',
        repoPath,
      });
      const sub1 = await manager.createSubtaskWorktree({
        planId: 'plan-mc-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      const sub2 = await manager.createSubtaskWorktree({
        planId: 'plan-mc-1',
        subtaskId: 't2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      fs.writeFileSync(
        path.join(sub1.subtaskWorktreePath, 'src', 'mc.ts'),
        'export const mc = 1;\n',
        'utf8',
      );
      await manager.acceptAndMergeSubtask({
        planId: 'plan-mc-1',
        subtaskId: 't1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub1.subtaskWorktreePath,
        subtaskBranch: sub1.subtaskBranch,
        baseCommit: sub1.baseCommit,
        allowPaths: ['src'],
        cleanupSubtaskWorktree: false,
      });

      const subClean = await manager.cleanupSubtaskWorktree({
        planId: 'plan-mc-1',
        subtaskId: 't1',
        repoPath,
        subtaskWorktreePath: sub1.subtaskWorktreePath,
        subtaskBranch: sub1.subtaskBranch,
      });
      assert.deepEqual(subClean.cleanedWorktreePaths, [path.resolve(sub1.subtaskWorktreePath)]);
      assert.equal(fs.existsSync(sub1.subtaskWorktreePath), false);

      // Advance main non-conflictingly so ff_only fails, then merge_commit succeeds.
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Diverged non-conflicting\n', 'utf8');
      gitSync(repoPath, ['add', 'README.md']);
      gitSync(repoPath, ['commit', '-m', 'main advance']);

      await assert.rejects(
        () =>
          manager.mergeIntegrationToTarget({
            planId: 'plan-mc-1',
            repoPath,
            targetBranch: 'main',
            integrationBranch: integration.integrationBranch,
            integrationWorktreePath: integration.integrationWorktreePath,
            strategy: 'ff_only',
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 409 &&
          err.code === 'MERGE_CONFLICT',
      );

      const mcRes = await manager.mergeIntegrationToTarget({
        planId: 'plan-mc-1',
        repoPath,
        targetBranch: 'main',
        integrationBranch: integration.integrationBranch,
        integrationWorktreePath: integration.integrationWorktreePath,
        strategy: 'merge_commit',
        cleanupWorktrees: false,
      });
      assert.equal(fs.existsSync(path.join(repoPath, 'src', 'mc.ts')), true);
      assert.deepEqual(mcRes.cleanedWorktreePaths, []);
      assert.equal(fs.existsSync(integration.integrationWorktreePath), true);
      assert.equal(fs.existsSync(sub2.subtaskWorktreePath), true);

      // Explicit cleanupPlanWorktrees discovers and cleans up both integration + remaining sub2.
      const planClean = await manager.cleanupPlanWorktrees({
        planId: 'plan-mc-1',
        repoPath,
      });
      assert.ok(
        planClean.cleanedWorktreePaths.includes(path.resolve(integration.integrationWorktreePath)),
      );
      assert.ok(planClean.cleanedWorktreePaths.includes(path.resolve(sub2.subtaskWorktreePath)));
      assert.equal(fs.existsSync(integration.integrationWorktreePath), false);
      assert.equal(fs.existsSync(sub2.subtaskWorktreePath), false);
      assert.equal(fs.existsSync(path.join(statePaths.subtaskWorktreesDir, 'plan-mc-1')), false);
    });

    it('creates pull requests via injectable commandRunner, parses URL/number, and maps missing remote/gh errors', async () => {
      const root = createTempDir('wt-pr-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-pr-1',
        repoPath,
      });

      const recorded: Array<{ command: string; args: readonly string[] }> = [];
      const okRunner: PrCommandRunner = async (invocation) => {
        recorded.push({ command: invocation.command, args: invocation.args });
        if (invocation.command === 'git') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return {
          exitCode: 0,
          stdout: 'https://github.com/acme/agent-delegate/pull/123\n',
          stderr: '',
        };
      };

      const prResult = await manager.createPullRequest({
        planId: 'plan-pr-1',
        repoPath,
        integrationBranch: integration.integrationBranch,
        baseBranch: 'main',
        title: 'Add feature',
        body: 'Summary',
        draft: true,
        cleanupWorktrees: true,
        commandRunner: okRunner,
      });

      assert.equal(prResult.prUrl, 'https://github.com/acme/agent-delegate/pull/123');
      assert.equal(prResult.prNumber, 123);
      assert.equal(prResult.headBranch, 'delegate/plan-pr-1');
      assert.equal(prResult.baseBranch, 'main');
      assert.equal(prResult.remote, 'origin');
      assert.equal(recorded.length, 2);
      assert.equal(recorded[0]?.command, 'git');
      assert.ok(recorded[0]?.args.includes('delegate/plan-pr-1'));
      assert.equal(recorded[1]?.command, 'gh');
      assert.ok(recorded[1]?.args.includes('delegate/plan-pr-1'));
      assert.ok(recorded[1]?.args.includes('--draft'));
      assert.equal(fs.existsSync(integration.integrationWorktreePath), false);
      assert.equal(
        gitSync(repoPath, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/delegate/plans/plan-pr-1/',
        ]).trim(),
        '',
      );

      // Recreate integration worktree to test failure mappings.
      const integration2 = await manager.createIntegrationWorktree({
        planId: 'plan-pr-2',
        repoPath,
      });

      // Missing remote without custom runner -> 400 PR_CREATION_FAILED.
      await assert.rejects(
        () =>
          manager.createPullRequest({
            planId: 'plan-pr-2',
            repoPath,
            integrationBranch: integration2.integrationBranch,
            baseBranch: 'main',
            title: 'Should fail',
            body: '',
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'PR_CREATION_FAILED',
      );

      // Missing gh CLI (ENOENT) -> 400 PR_CREATION_FAILED; non-zero gh exit -> 502 PR_CREATION_FAILED.
      const enoentRunner: PrCommandRunner = async (invocation) => {
        if (invocation.command === 'git') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        const err = new Error('spawn gh ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      };
      await assert.rejects(
        () =>
          manager.createPullRequest({
            planId: 'plan-pr-2',
            repoPath,
            integrationBranch: integration2.integrationBranch,
            baseBranch: 'main',
            title: 'Missing gh',
            body: '',
            commandRunner: enoentRunner,
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 400 &&
          err.code === 'PR_CREATION_FAILED',
      );

      const fail502Runner: PrCommandRunner = async (invocation) => {
        if (invocation.command === 'git') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'GraphQL rate limit exceeded' };
      };
      await assert.rejects(
        () =>
          manager.createPullRequest({
            planId: 'plan-pr-2',
            repoPath,
            integrationBranch: integration2.integrationBranch,
            baseBranch: 'main',
            title: 'GH error',
            body: '',
            commandRunner: fail502Runner,
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 502 &&
          err.code === 'PR_CREATION_FAILED',
      );
    });

    it('AUD-P1-04: allows merge_conflict resolution via merging integration/<planId> without flagging prior merged files while still catching unauthorized edits', async () => {
      const root = createTempDir('wt-p1-04-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      fs.writeFileSync(path.join(repoPath, 'src', 'shared.ts'), 'export const v = 0;\n', 'utf8');
      gitSync(repoPath, ['add', 'src/shared.ts']);
      gitSync(repoPath, ['commit', '-m', 'add shared']);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_mc_res',
        repoPath,
      });
      const sub1 = await manager.createSubtaskWorktree({
        planId: 'plan_mc_res',
        subtaskId: 'st_1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });
      const sub2 = await manager.createSubtaskWorktree({
        planId: 'plan_mc_res',
        subtaskId: 'st_2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
      });

      // st_1 modifies both other.txt and src/shared.ts and merges into integration.
      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'other.txt'), 'from st_1\n', 'utf8');
      fs.writeFileSync(
        path.join(sub1.subtaskWorktreePath, 'src', 'shared.ts'),
        'export const v = 1;\n',
        'utf8',
      );
      const merge1 = await manager.acceptAndMergeSubtask({
        planId: 'plan_mc_res',
        subtaskId: 'st_1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub1.subtaskWorktreePath,
        subtaskBranch: sub1.subtaskBranch,
        baseCommit: sub1.baseCommit,
        allowPaths: ['other.txt', 'src/shared.ts'],
      });
      assert.equal(merge1.outcome, 'merged');

      // st_2 (restricted to src/shared.ts) creates a conflicting edit and hits merge_conflict.
      fs.writeFileSync(
        path.join(sub2.subtaskWorktreePath, 'src', 'shared.ts'),
        'export const v = 2;\n',
        'utf8',
      );
      gitSync(sub2.subtaskWorktreePath, ['add', 'src/shared.ts']);
      gitSync(sub2.subtaskWorktreePath, ['commit', '-m', 'st_2 edit']);

      const conflict = await manager.acceptAndMergeSubtask({
        planId: 'plan_mc_res',
        subtaskId: 'st_2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/shared.ts'],
      });
      assert.equal(conflict.outcome, 'merge_conflict');

      // st_2 resolves conflict by merging refs/delegate/plans/<planId>/integration into detached subtask worktree.
      try {
        gitSync(sub2.subtaskWorktreePath, ['merge', 'refs/delegate/plans/plan_mc_res/integration']);
      } catch {
        // Expected conflict on src/shared.ts
      }
      fs.writeFileSync(
        path.join(sub2.subtaskWorktreePath, 'src', 'shared.ts'),
        'export const v = 3;\n',
        'utf8',
      );
      gitSync(sub2.subtaskWorktreePath, ['add', 'src/shared.ts']);
      gitSync(sub2.subtaskWorktreePath, ['commit', '--no-edit']);

      // verifySubtaskAllowPaths + getSubtaskDiff + retry acceptAndMergeSubtask must ALL succeed
      // without falsely flagging other.txt from st_1!
      const allowRes = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/shared.ts'],
        integrationBranch: integration.integrationBranch,
      });
      assert.equal(allowRes.ok, true);
      assert.deepEqual(allowRes.changedPaths, ['src/shared.ts']);
      assert.notEqual(allowRes.effectiveBaseCommit, sub2.baseCommit);

      const diffRes = await manager.getSubtaskDiff({
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: sub2.baseCommit,
        integrationBranch: integration.integrationBranch,
      });
      assert.deepEqual(
        diffRes.files.map((f) => f.path),
        ['src/shared.ts'],
      );

      const retryMerge = await manager.acceptAndMergeSubtask({
        planId: 'plan_mc_res',
        subtaskId: 'st_2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/shared.ts'],
        cleanupSubtaskWorktree: false,
      });
      assert.equal(retryMerge.outcome, 'merged');

      // Even after merge with cleanupSubtaskWorktree: false, getSubtaskDiff with updated baseCommit must remain non-empty.
      const postMergeDiff = await manager.getSubtaskDiff({
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: allowRes.effectiveBaseCommit,
        integrationBranch: integration.integrationBranch,
      });
      assert.deepEqual(
        postMergeDiff.files.map((f) => f.path),
        ['src/shared.ts'],
      );

      // Verify an unauthorized edit to other.txt AFTER conflict-resolution merge IS still caught!
      fs.writeFileSync(path.join(sub2.subtaskWorktreePath, 'other.txt'), 'tampered\n', 'utf8');
      const tamperCheck = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/shared.ts'],
        integrationBranch: integration.integrationBranch,
      });
      assert.equal(tamperCheck.ok, false);
      assert.deepEqual(tamperCheck.outOfScopePaths, ['other.txt']);
    });

    it('AUD-P2-01: captures untracked worktreeInitHook baseline outside worktree, ignores unchanged hook artifacts across instances, excludes them from commits/diffs, and catches modifications', async () => {
      const root = createTempDir('wt-p2-01-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const outsideDir = path.join(root, 'outside-cache');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'cached.bin'), 'cache', 'utf8');

      const manager = new WorktreeManager({ statePaths });
      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_hook_base',
        repoPath,
      });

      const outsideDirJson = JSON.stringify(outsideDir).replace(/"/g, "'");
      const hookCmd =
        process.platform === 'win32'
          ? `node -e "const fs=require('fs');fs.writeFileSync('.hook-artifact','ok');"`
          : `node -e "const fs=require('fs');fs.writeFileSync('.hook-artifact','ok');fs.symlinkSync(${outsideDirJson},'ext-cache');"`;

      const sub = await manager.createSubtaskWorktree({
        planId: 'plan_hook_base',
        subtaskId: 'st_hook',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        worktreeInitHook: hookCmd,
      });

      // Baseline file exists in <worktreesDir>/.baselines/<planId>/<subtaskId>.json
      const baselineFile = path.join(
        statePaths.worktreesDir,
        '.baselines',
        'plan_hook_base',
        'st_hook.json',
      );
      assert.equal(fs.existsSync(baselineFile), true);

      // Fresh WorktreeManager instance (simulating daemon restart) honors persisted baseline.
      const restartedManager = new WorktreeManager({ statePaths });
      const cleanAllow = await restartedManager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/app.ts'],
      });
      assert.equal(cleanAllow.ok, true);
      assert.deepEqual(cleanAllow.changedPaths, []);

      // Subtask edits allowed src/app.ts -> getSubtaskDiff and acceptAndMergeSubtask exclude hook artifacts!
      fs.writeFileSync(
        path.join(sub.subtaskWorktreePath, 'src', 'app.ts'),
        'export const app = 99;\n',
        'utf8',
      );
      const diff = await restartedManager.getSubtaskDiff({
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
      });
      assert.deepEqual(
        diff.files.map((f) => f.path),
        ['src/app.ts'],
      );

      // Modifying .hook-artifact IS caught as outOfScopePaths.
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, '.hook-artifact'), 'modified!', 'utf8');
      const modifiedCheck = await restartedManager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/app.ts'],
      });
      assert.equal(modifiedCheck.ok, false);
      assert.deepEqual(modifiedCheck.outOfScopePaths, ['.hook-artifact']);

      // Restore .hook-artifact to original content -> allow check passes and merge does NOT commit hook artifacts.
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, '.hook-artifact'), 'ok', 'utf8');
      const mergeRes = await restartedManager.acceptAndMergeSubtask({
        planId: 'plan_hook_base',
        subtaskId: 'st_hook',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/app.ts'],
      });
      assert.equal(mergeRes.outcome, 'merged');
      assert.equal(
        fs.existsSync(path.join(integration.integrationWorktreePath, '.hook-artifact')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(integration.integrationWorktreePath, 'ext-cache')),
        false,
      );
      assert.equal(fs.existsSync(baselineFile), false);
    });

    it('AUD-P2-01: preserves sibling subtask untracked baselines across single-subtask merge, cleanup, and failed creation', async () => {
      const root = createTempDir('wt-p2-01-multi-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_hook_multi',
        repoPath,
      });

      const hookCmd = `node -e "const fs=require('fs');fs.writeFileSync('.hook-cache','ok');"`;
      const sub1 = await manager.createSubtaskWorktree({
        planId: 'plan_hook_multi',
        subtaskId: 'st_1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        worktreeInitHook: hookCmd,
      });
      const sub2 = await manager.createSubtaskWorktree({
        planId: 'plan_hook_multi',
        subtaskId: 'st_2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        worktreeInitHook: hookCmd,
      });
      const sub3 = await manager.createSubtaskWorktree({
        planId: 'plan_hook_multi',
        subtaskId: 'st_3',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        worktreeInitHook: hookCmd,
      });

      const planBaselinesDir = path.join(statePaths.worktreesDir, '.baselines', 'plan_hook_multi');
      const b1 = path.join(planBaselinesDir, 'st_1.json');
      const b2 = path.join(planBaselinesDir, 'st_2.json');
      const b3 = path.join(planBaselinesDir, 'st_3.json');
      assert.equal(fs.existsSync(b1), true);
      assert.equal(fs.existsSync(b2), true);
      assert.equal(fs.existsSync(b3), true);

      // Merge st_1 -> st_1 baseline removed, sibling st_2 and st_3 baselines preserved.
      fs.writeFileSync(
        path.join(sub1.subtaskWorktreePath, 'src', 'a.ts'),
        'export const a = 2;\n',
        'utf8',
      );
      const merge1 = await manager.acceptAndMergeSubtask({
        planId: 'plan_hook_multi',
        subtaskId: 'st_1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub1.subtaskWorktreePath,
        subtaskBranch: sub1.subtaskBranch,
        baseCommit: sub1.baseCommit,
        allowPaths: ['src/a.ts'],
      });
      assert.equal(merge1.outcome, 'merged');
      assert.equal(fs.existsSync(b1), false);
      assert.equal(fs.existsSync(b2), true);
      assert.equal(fs.existsSync(b3), true);

      // Cleanup st_3 -> st_3 baseline removed, sibling st_2 baseline preserved.
      await manager.cleanupSubtaskWorktree({
        planId: 'plan_hook_multi',
        subtaskId: 'st_3',
        repoPath,
        subtaskWorktreePath: sub3.subtaskWorktreePath,
        subtaskBranch: sub3.subtaskBranch,
      });
      assert.equal(fs.existsSync(b3), false);
      assert.equal(fs.existsSync(b2), true);

      // Failed createSubtaskWorktree for st_4 -> st_4 cleaned up, sibling st_2 baseline preserved.
      await assert.rejects(
        () =>
          manager.createSubtaskWorktree({
            planId: 'plan_hook_multi',
            subtaskId: 'st_4',
            repoPath,
            integrationWorktreePath: integration.integrationWorktreePath,
            integrationBranch: integration.integrationBranch,
            worktreeInitHook: `node -e "const fs=require('fs');fs.writeFileSync('.hook-cache','fail');process.exit(1);"`,
          }),
        (err: unknown) =>
          err instanceof WorktreeManagerError && err.code === 'WORKTREE_INIT_HOOK_FAILED',
      );
      assert.equal(fs.existsSync(path.join(planBaselinesDir, 'st_4.json')), false);
      assert.equal(fs.existsSync(b2), true);

      // st_2 edits allowed src/b.ts -> verifySubtaskAllowPaths ignores .hook-cache and merges cleanly.
      fs.writeFileSync(
        path.join(sub2.subtaskWorktreePath, 'src', 'b.ts'),
        'export const b = 1;\n',
        'utf8',
      );
      const allow2 = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/b.ts'],
        planId: 'plan_hook_multi',
        subtaskId: 'st_2',
      });
      assert.equal(allow2.ok, true);
      assert.deepEqual(allow2.outOfScopePaths, []);
      assert.deepEqual(allow2.changedPaths, ['src/b.ts']);

      const merge2 = await manager.acceptAndMergeSubtask({
        planId: 'plan_hook_multi',
        subtaskId: 'st_2',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        subtaskWorktreePath: sub2.subtaskWorktreePath,
        subtaskBranch: sub2.subtaskBranch,
        baseCommit: sub2.baseCommit,
        allowPaths: ['src/b.ts'],
      });
      assert.equal(merge2.outcome, 'merged');
      assert.equal(fs.existsSync(b2), false);
      assert.equal(fs.existsSync(planBaselinesDir), false);
    });
  });

  describe('win32 process tree cleanup on hook/verify timeout and abort', () => {
    function isPidAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) {
          const content = fs.readFileSync(filePath, 'utf8').trim();
          if (content.length > 0) {
            return content;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for ${filePath}`);
    }

    it('WorktreeManager.runShellHookOrCommand invokes stopWin32ProcessTreeFn on win32 hook timeout and kills descendant process tree', async (t) => {
      if (process.platform !== 'win32') {
        t.skip('win32-only process tree cleanup test');
        return;
      }

      const root = createTempDir('ad-wt-win32-hook-');
      const repoPath = path.join(root, 'repo');
      fs.mkdirSync(repoPath, { recursive: true });
      gitSync(repoPath, ['init', '-b', 'main']);
      gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
      gitSync(repoPath, ['config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(repoPath, 'README.md'), 'init\n', 'utf8');
      gitSync(repoPath, ['add', 'README.md']);
      gitSync(repoPath, ['commit', '-m', 'init']);

      const statePaths = createState(root);
      const calls: Array<{ pid: number | undefined; graceMs: number; settled: boolean }> = [];
      const manager = new WorktreeManager({
        statePaths,
        hookTimeoutMs: 250,
        stopWin32ProcessTreeFn: async (
          pid: number,
          graceMs: number,
          childClosed: Promise<unknown>,
        ) => {
          const rec = { pid, graceMs, settled: false };
          calls.push(rec);
          await stopWin32ProcessTree(pid, graceMs, childClosed);
          rec.settled = true;
        },
      });

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_win32_hook',
        repoPath,
        targetBranch: 'main',
      });

      const pidFile = path.join(root, 'grandchild.pid');
      const spawnerScript = [
        "const fs=require('fs'),cp=require('child_process');",
        "const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});",
        `fs.writeFileSync(${JSON.stringify(pidFile).replace(/"/g, "'")},String(c.pid));`,
        'setTimeout(()=>{},30000);',
      ].join('');
      const hookCmd = `node -e ${JSON.stringify(spawnerScript)}`;

      let grandchildPid: number | null = null;
      try {
        await assert.rejects(
          () =>
            manager.createSubtaskWorktree({
              planId: 'plan_win32_hook',
              subtaskId: 'st_timeout',
              repoPath,
              integrationWorktreePath: integration.integrationWorktreePath,
              integrationBranch: integration.integrationBranch,
              worktreeInitHook: hookCmd,
            }),
          (err: unknown) =>
            err instanceof WorktreeManagerError && err.code === 'WORKTREE_INIT_HOOK_FAILED',
        );

        assert.equal(calls.length, 1);
        assert.equal(typeof calls[0]!.pid, 'number');
        assert.ok((calls[0]!.pid ?? 0) > 0);
        assert.equal(calls[0]!.graceMs, 0);

        if (fs.existsSync(pidFile)) {
          grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
          const deadline = Date.now() + 3_000;
          while (
            Number.isFinite(grandchildPid) &&
            isPidAlive(grandchildPid) &&
            Date.now() < deadline
          ) {
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(
            isPidAlive(grandchildPid),
            false,
            'Grandchild process must be terminated on win32 hook timeout',
          );
        }
      } finally {
        if (grandchildPid !== null && Number.isFinite(grandchildPid) && isPidAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
      }
    });

    it('DagOrchestrator.runVerifyCommand invokes stopWin32ProcessTreeFn on win32 timeout and abort and kills descendant process tree', async (t) => {
      if (process.platform !== 'win32') {
        t.skip('win32-only process tree cleanup test');
        return;
      }

      const root = createTempDir('ad-dag-win32-verify-');
      const statePaths = createState(root);
      const calls: Array<{ pid: number | undefined; graceMs: number }> = [];
      const orchestrator = new DagOrchestrator({
        localFs: nodeLocalFs,
        verifyCommandRunner: defaultVerifyCommandRunner,
        statePaths,
        verifyTimeoutMs: 300,
        stopWin32ProcessTreeFn: async (
          pid: number,
          graceMs: number,
          childClosed: Promise<unknown>,
        ) => {
          calls.push({ pid, graceMs });
          await stopWin32ProcessTree(pid, graceMs, childClosed);
        },
      } as unknown as DagOrchestratorOptions);

      // 1. Timeout path kills grandchild tree
      const timeoutPidFile = path.join(root, 'verify-timeout.pid');
      const makeSpawnCmd = (outFile: string) =>
        `node -e ${JSON.stringify(
          [
            "const fs=require('fs'),cp=require('child_process');",
            "const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});",
            `fs.writeFileSync(${JSON.stringify(outFile).replace(/"/g, "'")},String(c.pid));`,
            'setTimeout(()=>{},30000);',
          ].join(''),
        )}`;

      let timeoutPid: number | null = null;
      let abortPid: number | null = null;
      try {
        const timeoutRes = await orchestrator.runVerifyCommand(makeSpawnCmd(timeoutPidFile), root);
        assert.notEqual(timeoutRes.exitCode, 0);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.graceMs, 0);
        assert.ok((calls[0]!.pid ?? 0) > 0);

        if (fs.existsSync(timeoutPidFile)) {
          timeoutPid = Number.parseInt(fs.readFileSync(timeoutPidFile, 'utf8').trim(), 10);
          const deadline = Date.now() + 3_000;
          while (Number.isFinite(timeoutPid) && isPidAlive(timeoutPid) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(
            isPidAlive(timeoutPid),
            false,
            'Verify grandchild must be killed on timeout',
          );
        }

        // 2. AbortSignal path kills grandchild tree (use a generous timeout so abort does not race verifyTimeoutMs)
        const abortOrchestrator = new DagOrchestrator({
          localFs: nodeLocalFs,
          verifyCommandRunner: defaultVerifyCommandRunner,
          statePaths,
          verifyTimeoutMs: 10_000,
          stopWin32ProcessTreeFn: async (
            pid: number,
            graceMs: number,
            childClosed: Promise<unknown>,
          ) => {
            calls.push({ pid, graceMs });
            await stopWin32ProcessTree(pid, graceMs, childClosed);
          },
        } as unknown as DagOrchestratorOptions);
        const abortPidFile = path.join(root, 'verify-abort.pid');
        const ac = new AbortController();
        const verifyPromise = abortOrchestrator.runVerifyCommand(
          makeSpawnCmd(abortPidFile),
          root,
          ac.signal,
        );
        const rawAbortPid = await waitForFile(abortPidFile);
        abortPid = Number.parseInt(rawAbortPid, 10);
        ac.abort();
        const abortRes = await verifyPromise;
        assert.notEqual(abortRes.exitCode, 0);
        assert.equal(calls.length, 2);
        assert.equal(calls[1]!.graceMs, 0);

        const deadline = Date.now() + 3_000;
        while (Number.isFinite(abortPid) && isPidAlive(abortPid) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(isPidAlive(abortPid), false, 'Verify grandchild must be killed on abort');
      } finally {
        for (const pid of [timeoutPid, abortPid]) {
          if (pid !== null && Number.isFinite(pid) && isPidAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
        }
      }
    });

    it('WorktreeManager.createPullRequest real git push + gh.cmd shim succeeds on win32 with MSYSTEM set and Git usr\\bin off PATH (B-18)', async (t) => {
      if (process.platform !== 'win32') {
        t.skip('win32-only gh.cmd shim resolution test');
        return;
      }

      const root = createTempDir('ad-wt-win32-gh-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const bareRemote = path.join(root, 'remote.git');
      execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
      gitSync(repoPath, ['remote', 'add', 'origin', bareRemote]);
      gitSync(repoPath, ['push', '-u', 'origin', 'main']);

      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const ghMjs = path.join(binDir, 'gh.mjs');
      const ghCmd = path.join(binDir, 'gh.cmd');
      fs.writeFileSync(
        ghMjs,
        'console.log("https://github.com/acme/agent-delegate/pull/777");\n',
        'utf8',
      );
      fs.writeFileSync(ghCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\gh.mjs" %*\r\n', 'utf8');

      const manager = new WorktreeManager({ statePaths });
      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_win32_gh',
        repoPath,
        targetBranch: 'main',
      });

      const prevPath = process.env['PATH'] ?? '';
      const prevMsystem = process.env['MSYSTEM'];
      const pathWithoutGitUsrBin = prevPath
        .split(path.delimiter)
        .filter((entry) => !/[\\/]Git[\\/]usr[\\/]bin$/i.test(entry))
        .join(path.delimiter);
      process.env['PATH'] = `${binDir}${path.delimiter}${pathWithoutGitUsrBin}`;
      process.env['MSYSTEM'] = 'MINGW64';
      try {
        const prRes = await manager.createPullRequest({
          planId: 'plan_win32_gh',
          repoPath,
          integrationBranch: integration.integrationBranch,
          baseBranch: 'main',
          title: 'Win32 PR test',
          body: 'Verify gh.cmd shim works',
          cleanupWorktrees: true,
        });
        assert.equal(prRes.prUrl, 'https://github.com/acme/agent-delegate/pull/777');
        assert.equal(prRes.prNumber, 777);
        assert.match(
          gitSync(bareRemote, ['branch', '--list', 'delegate/plan_win32_gh']),
          /delegate\/plan_win32_gh/,
        );
      } finally {
        process.env['PATH'] = prevPath;
        if (prevMsystem === undefined) {
          delete process.env['MSYSTEM'];
        } else {
          process.env['MSYSTEM'] = prevMsystem;
        }
      }
    });

    it('buildScrubbedEnv strips MSYSTEM inherited from Git Bash while preserving PATH (B-18)', () => {
      const prevMsystem = process.env['MSYSTEM'];
      process.env['MSYSTEM'] = 'MINGW64';
      try {
        const env = buildScrubbedEnv();
        assert.equal(
          Object.keys(env).some((key) => key.toUpperCase() === 'MSYSTEM'),
          false,
        );
        assert.equal(env['GIT_TERMINAL_PROMPT'], '0');
        const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
        assert.ok(pathKey !== undefined && (env[pathKey] ?? '').length > 0);
      } finally {
        if (prevMsystem === undefined) {
          delete process.env['MSYSTEM'];
        } else {
          process.env['MSYSTEM'] = prevMsystem;
        }
      }
    });

    it('buildScrubbedEnv strips lowercase "msystem" case-insensitively (B-18)', () => {
      const prevMsystem = process.env['MSYSTEM'];
      delete process.env['MSYSTEM'];
      process.env['msystem'] = 'MINGW64';
      try {
        const env = buildScrubbedEnv();
        assert.equal(
          Object.keys(env).some((key) => key.toUpperCase() === 'MSYSTEM'),
          false,
        );
      } finally {
        delete process.env['msystem'];
        if (prevMsystem === undefined) {
          delete process.env['MSYSTEM'];
        } else {
          process.env['MSYSTEM'] = prevMsystem;
        }
      }
    });

    it('createPullRequest pushes through runner with MSYSTEM-scrubbed env and invokes gh (B-18 regression)', async () => {
      const root = createTempDir('wt-pr-push-ok-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });
      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-push-ok',
        repoPath,
      });
      const invocations: PrCommandInvocation[] = [];
      const runner: PrCommandRunner = async (invocation) => {
        invocations.push(invocation);
        if (invocation.command === 'git') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: 'https://example.test/acme/repo/pull/42\n', stderr: '' };
      };
      const prevMsystem = process.env['MSYSTEM'];
      process.env['MSYSTEM'] = 'MINGW64';
      try {
        const prRes = await manager.createPullRequest({
          planId: 'plan-push-ok',
          repoPath,
          integrationBranch: integration.integrationBranch,
          baseBranch: 'main',
          title: 'Successful push',
          body: 'Body',
          commandRunner: runner,
        });
        assert.equal(prRes.prUrl, 'https://example.test/acme/repo/pull/42');
        assert.equal(prRes.prNumber, 42);
        assert.equal(prRes.headBranch, 'delegate/plan-push-ok');
      } finally {
        if (prevMsystem === undefined) {
          delete process.env['MSYSTEM'];
        } else {
          process.env['MSYSTEM'] = prevMsystem;
        }
      }
      assert.equal(invocations.length, 2);
      const [pushInvocation, ghInvocation] = invocations;
      assert.equal(pushInvocation?.command, 'git');
      assert.deepEqual(pushInvocation?.args, [
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        '-C',
        repoPath,
        'push',
        '-u',
        'origin',
        'delegate/plan-push-ok',
      ]);
      assert.equal(
        Object.keys(pushInvocation?.env ?? {}).some((key) => key.toUpperCase() === 'MSYSTEM'),
        false,
      );
      assert.equal(ghInvocation?.command, 'gh');
      assert.ok(ghInvocation?.args.includes('delegate/plan-push-ok'));
    });

    it('createPullRequest reports structured secret-redacted git push failures (B-18)', async () => {
      const root = createTempDir('wt-pr-push-fail-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });
      const integration = await manager.createIntegrationWorktree({
        planId: 'plan-push-fail',
        repoPath,
      });
      const calls: PrCommandInvocation[] = [];
      const failingPushRunner: PrCommandRunner = async (invocation) => {
        calls.push(invocation);
        if (invocation.command === 'git') {
          return {
            exitCode: 3221225477,
            stdout: '',
            stderr:
              'fatal: unable to access https://git:{{PASSWORD_0d81mz79}}@example.test/acme/repo.git/',
          };
        }
        return { exitCode: 0, stdout: 'https://example.test/acme/repo/pull/1\n', stderr: '' };
      };
      await assert.rejects(
        () =>
          manager.createPullRequest({
            planId: 'plan-push-fail',
            repoPath,
            integrationBranch: integration.integrationBranch,
            baseBranch: 'main',
            title: 'Push failure',
            body: '',
            commandRunner: failingPushRunner,
          }),
        (err: unknown) => {
          if (!(err instanceof WorktreeManagerError)) {
            return false;
          }
          assert.equal(err.statusCode, 502);
          assert.equal(err.code, 'PR_CREATION_FAILED');
          assert.match(err.message, /exit 3221225477 \(0xC0000005\)/);
          assert.doesNotMatch(err.message, /{{PASSWORD_0d81mz79}}/);
          const details = err.details as Record<string, unknown>;
          assert.equal(details['stage'], 'git_push');
          assert.equal(details['exitCode'], 3221225477);
          assert.equal(details['exitCodeHex'], '0xC0000005');
          assert.equal(details['remote'], 'origin');
          assert.equal(details['headBranch'], 'delegate/plan-push-fail');
          assert.match(
            String(details['command']),
            /git --no-optional-locks -c core\.quotepath=false -C .* push -u origin delegate\/plan-push-fail/,
          );
          assert.equal(details['stdout'], '');
          assert.match(String(details['stderr']), /\[REDACTED\]@example\.test/);
          assert.doesNotMatch(String(details['stderr']), /{{PASSWORD_0d81mz79}}/);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.command, 'git');
    });

    it('createDirectChannelPr reports structured secret-redacted push failures (B-18)', async () => {
      const root = createTempDir('wt-dc-pr-fail-');
      const statePaths = createState(root);
      const manager = new WorktreeManager({ statePaths });

      const folderDir = path.join(root, 'plain-docs');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'doc.md'), '# Doc\n', 'utf8');
      await manager.silentGitInit({ dirPath: folderDir, defaultBranch: 'main' });

      const direct = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_dc_fail',
        channelId: 'ch_dc_fail',
        repoPath: folderDir,
      });

      const calls: PrCommandInvocation[] = [];
      const failingRunner: PrCommandRunner = async (invocation) => {
        calls.push(invocation);
        if (invocation.command === 'git') {
          return {
            exitCode: 3221225477,
            stdout: '',
            stderr: 'fatal: unable to access https://git:p@ssw0rd@example.test/acme/repo.git/',
          };
        }
        return { exitCode: 0, stdout: 'https://example.test/acme/repo/pull/1\n', stderr: '' };
      };

      await assert.rejects(
        () =>
          manager.createDirectChannelPr({
            workspaceId: 'ws_dc_fail',
            channelId: 'ch_dc_fail',
            repoPath: folderDir,
            worktreePath: direct.worktreePath,
            baseBranch: 'main',
            title: 'Direct PR failure',
            body: '',
            commandRunner: failingRunner,
          }),
        (err: unknown) => {
          if (!(err instanceof WorktreeManagerError)) {
            return false;
          }
          assert.equal(err.statusCode, 502);
          assert.equal(err.code, 'PR_CREATION_FAILED');
          assert.match(err.message, /exit 3221225477 \(0xC0000005\)/);
          assert.doesNotMatch(err.message, /p@ssw0rd/);
          const details = err.details as Record<string, unknown>;
          assert.equal(details['stage'], 'git_push');
          assert.equal(details['exitCode'], 3221225477);
          assert.equal(details['exitCodeHex'], '0xC0000005');
          assert.equal(details['remote'], 'origin');
          assert.equal(details['headBranch'], 'delegate/ch-ch_dc_fail');
          assert.match(
            String(details['command']),
            /git --no-optional-locks -c core\.quotepath=false -C .* push -u origin delegate\/ch-ch_dc_fail/,
          );
          assert.equal(details['stdout'], '');
          assert.match(String(details['stderr']), /\[REDACTED\]@example\.test/);
          assert.doesNotMatch(String(details['stderr']), /p@ssw0rd/);
          return true;
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.command, 'git');
    });
  });

  describe('ensureDirectChannelWorktree & removeDirectChannelWorktree', () => {
    it('creates detached HEAD worktree under <worktreesDir>/<workspaceId>/direct_<channelId>, respects baseCommit, reuses idempotently, and cleans up cleanly', async () => {
      const root = createTempDir('wt-direct-');
      const statePaths = createState(root);
      const { repoPath, initialCommit } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      // Add a second commit so we can verify baseCommit pinning vs HEAD.
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Second Commit\n', 'utf8');
      gitSync(repoPath, ['add', 'README.md']);
      gitSync(repoPath, ['commit', '-m', 'second commit']);
      const secondCommit = gitSync(repoPath, ['rev-parse', '--verify', 'HEAD']).trim();
      assert.notEqual(secondCommit, initialCommit);

      // 1. Explicit baseCommit pins detached HEAD at initialCommit.
      const created = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_1',
        channelId: 'ch_direct_1',
        repoPath,
        baseCommit: initialCommit,
      });
      assert.equal(created.created, true);
      assert.equal(created.baseCommit, initialCommit);
      assert.equal(
        created.worktreePath,
        path.resolve(path.join(statePaths.worktreesDir, 'ws_1', 'direct_ch_direct_1')),
      );
      assert.equal(
        gitSync(created.worktreePath, ['rev-parse', '--verify', 'HEAD']).trim(),
        initialCommit,
      );
      assert.equal(
        fs.readFileSync(path.join(created.worktreePath, 'README.md'), 'utf8'),
        '# Initial Repo\n',
      );

      // Verify HEAD is detached (no symbolic-ref).
      assert.throws(() => gitSync(created.worktreePath, ['symbolic-ref', '--short', 'HEAD']));

      // 2. Subsequent ensureDirectChannelWorktree reuses existing worktree and preserves uncommitted edits.
      fs.writeFileSync(path.join(created.worktreePath, 'local-note.txt'), 'keep me\n', 'utf8');
      const reused = await manager.ensureDirectChannelWorktree({
        channelId: 'ch_direct_1',
        workspace: { id: 'ws_1', repoPath },
      });
      assert.equal(reused.created, false);
      assert.equal(reused.worktreePath, created.worktreePath);
      assert.equal(
        fs.readFileSync(path.join(reused.worktreePath, 'local-note.txt'), 'utf8'),
        'keep me\n',
      );

      // 3. Default baseCommit (omitted) tracks current HEAD on a fresh channel.
      const headChannel = await manager.ensureDirectChannelWorktree({
        channelId: 'ch_direct_2',
        workspace: { id: 'ws_1', repoPath },
      });
      assert.equal(headChannel.created, true);
      assert.equal(headChannel.baseCommit, secondCommit);

      // 4. removeDirectChannelWorktree removes worktree and prunes git metadata idempotently.
      const cleaned = await manager.removeDirectChannelWorktree({
        workspaceId: 'ws_1',
        channelId: 'ch_direct_1',
        repoPath,
      });
      assert.deepEqual(cleaned.cleanedWorktreePaths, [created.worktreePath]);
      assert.equal(fs.existsSync(created.worktreePath), false);

      const cleanedAgain = await manager.removeDirectChannelWorktree({
        workspaceId: 'ws_1',
        channelId: 'ch_direct_1',
        repoPath,
      });
      assert.deepEqual(cleanedAgain.cleanedWorktreePaths, []);

      // 5. Fallback disk-only removal when repoPath (and optionally workspaceId) is missing.
      await manager.removeDirectChannelWorktree({
        channelId: 'ch_direct_2',
        repoPath: null,
      });
      assert.equal(fs.existsSync(headChannel.worktreePath), false);
    });

    it('reuses direct channel worktree idempotently when worktreesDir/repoPath uses Windows 8.3 short paths, mixed casing, or symlink alias', async () => {
      const rawTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-short-'));
      const canonicalTemp = fs.realpathSync.native(rawTemp);
      tempRoots.push(canonicalTemp);

      const stateSubdir = path.join(rawTemp, 'MixedCaseState');
      fs.mkdirSync(stateSubdir, { recursive: true });
      const { repoPath } = createGitRepo(rawTemp, 'MixedCaseRepo');

      const statePaths = resolveStatePaths(stateSubdir);
      const manager = new WorktreeManager({ statePaths });

      // Turn 1: creates detached HEAD worktree under rawTemp (on win32 os.tmpdir() may contain 8.3 short names like WANGLO~1).
      const first = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_short',
        channelId: 'ch_short_1',
        repoPath,
      });
      assert.equal(first.created, true);
      fs.writeFileSync(path.join(first.worktreePath, 'keep-on-turn2.txt'), 'alive\n', 'utf8');

      // Turn 2: re-check with same short-path manager AND an alternate casing / symlinked state + repo path.
      const reusedSame = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_short',
        channelId: 'ch_short_1',
        repoPath,
      });
      assert.equal(reusedSame.created, false);
      assert.equal(
        fs.readFileSync(path.join(reusedSame.worktreePath, 'keep-on-turn2.txt'), 'utf8'),
        'alive\n',
      );

      let altStateDir: string;
      let altRepoPath: string;
      if (process.platform === 'win32') {
        altStateDir = path.join(rawTemp, 'mixedcasestate');
        altRepoPath = path.join(rawTemp, 'mixedcaserepo');
      } else {
        altStateDir = path.join(canonicalTemp, 'state-symlink');
        altRepoPath = path.join(canonicalTemp, 'repo-symlink');
        fs.symlinkSync(stateSubdir, altStateDir);
        fs.symlinkSync(repoPath, altRepoPath);
      }

      const altManager = new WorktreeManager({ statePaths: resolveStatePaths(altStateDir) });
      const reusedAlt = await altManager.ensureDirectChannelWorktree({
        workspaceId: 'ws_short',
        channelId: 'ch_short_1',
        repoPath: altRepoPath,
      });
      assert.equal(reusedAlt.created, false);
      assert.equal(
        fs.realpathSync.native(reusedAlt.worktreePath),
        fs.realpathSync.native(first.worktreePath),
      );
      assert.equal(
        fs.readFileSync(path.join(reusedAlt.worktreePath, 'keep-on-turn2.txt'), 'utf8'),
        'alive\n',
      );

      await manager.removeDirectChannelWorktree({
        workspaceId: 'ws_short',
        channelId: 'ch_short_1',
        repoPath,
      });
      assert.equal(fs.existsSync(first.worktreePath), false);
    });
  });

  describe('.worktreeinclude safe sync, archive/restore, silentGitInit & direct channel delivery', () => {
    it('syncs .worktreeinclude safely with 1MiB/16MiB/200-file caps, blocks traversal/.git/symlinks, and excludes included files from allowPaths violations', async () => {
      const root = createTempDir('wt-include-');
      const statePaths = createState(root);
      const { repoPath } = createGitRepo(root);
      const manager = new WorktreeManager({ statePaths });

      fs.writeFileSync(
        path.join(repoPath, '.gitignore'),
        '.env*\nconfig/local/\nbig.dat\n',
        'utf8',
      );
      gitSync(repoPath, ['add', '.gitignore']);
      gitSync(repoPath, ['commit', '-m', 'gitignore']);

      fs.writeFileSync(path.join(repoPath, '.env'), 'API_KEY=123\n', 'utf8');
      fs.mkdirSync(path.join(repoPath, 'config', 'local'), { recursive: true });
      fs.writeFileSync(path.join(repoPath, 'config', 'local', 'dev.json'), '{"ok":true}\n', 'utf8');
      // > 1 MiB file must be skipped
      fs.writeFileSync(path.join(repoPath, 'big.dat'), Buffer.alloc(1024 * 1024 + 10, 0x41));
      fs.writeFileSync(
        path.join(repoPath, '.worktreeinclude'),
        '# Local config\n.env\nconfig/local/\nbig.dat\n',
        'utf8',
      );

      const integration = await manager.createIntegrationWorktree({
        planId: 'plan_inc_1',
        repoPath,
        baselineMode: 'dirty_snapshot',
      });
      assert.equal(
        fs.readFileSync(path.join(integration.integrationWorktreePath, '.env'), 'utf8'),
        'API_KEY=123\n',
      );
      assert.equal(
        fs.readFileSync(
          path.join(integration.integrationWorktreePath, 'config', 'local', 'dev.json'),
          'utf8',
        ),
        '{"ok":true}\n',
      );
      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, 'big.dat')), false);

      // Subtask worktree receives .worktreeinclude files as pre-existing baseline without failing allowPaths!
      fs.writeFileSync(path.join(repoPath, '.env.extra'), 'EXTRA=1\n', 'utf8');
      const sub = await manager.createSubtaskWorktree({
        planId: 'plan_inc_1',
        subtaskId: 'st_inc_1',
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        integrationBranch: integration.integrationBranch,
        worktreeInclude: ['.env.extra'],
      });
      assert.equal(
        fs.readFileSync(path.join(sub.subtaskWorktreePath, '.env.extra'), 'utf8'),
        'EXTRA=1\n',
      );
      const allowRes = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: ['src/app.ts'],
        planId: 'plan_inc_1',
        subtaskId: 'st_inc_1',
      });
      assert.equal(allowRes.ok, true);

      // Traversal / .git patterns must be rejected with 400 INVALID_PATH
      await assert.rejects(
        () =>
          manager.syncWorktreeIncludes(repoPath, integration.integrationWorktreePath, [
            '../escape',
          ]),
        (err: unknown) => err instanceof WorktreeManagerError && err.code === 'INVALID_PATH',
      );
      await assert.rejects(
        () =>
          manager.syncWorktreeIncludes(repoPath, integration.integrationWorktreePath, [
            '.git/config',
          ]),
        (err: unknown) => err instanceof WorktreeManagerError && err.code === 'INVALID_PATH',
      );

      // 200-file cap
      const manyDir = path.join(repoPath, 'many');
      fs.mkdirSync(manyDir, { recursive: true });
      for (let i = 0; i < 210; i += 1) {
        fs.writeFileSync(path.join(manyDir, `f-${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
      }
      const dstMany = path.join(root, 'dst-many');
      fs.mkdirSync(dstMany, { recursive: true });
      const copied = await manager.syncWorktreeIncludes(repoPath, dstMany, ['many/']);
      assert.equal(copied.length, 200);
    });

    it('archives and restores worktrees via external GIT_INDEX_FILE including unborn HEAD and untracked files', async () => {
      const root = createTempDir('wt-arch-');
      const statePaths = createState(root);
      const emptyRepo = path.join(root, 'unborn-repo');
      fs.mkdirSync(emptyRepo, { recursive: true });
      gitSync(emptyRepo, ['init', '-b', 'main']);

      const manager = new WorktreeManager({ statePaths });
      const wtDir = path.join(statePaths.worktreesDir, 'ws_u', 'direct_ch_u');
      fs.mkdirSync(wtDir, { recursive: true });
      // Simulate worktree registered on unborn repo or normal repo
      const { repoPath } = createGitRepo(root, 'normal-repo');
      const direct = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_arch',
        channelId: 'ch_arch',
        repoPath,
      });
      fs.writeFileSync(
        path.join(direct.worktreePath, 'src', 'app.ts'),
        'export const app = 88;\n',
        'utf8',
      );
      fs.writeFileSync(path.join(direct.worktreePath, 'notes.txt'), 'untracked note\n', 'utf8');

      const archived = await manager.archiveWorktreeToSnapshotRef({
        repoPath,
        worktreePath: direct.worktreePath,
        snapshotId: 'snap_1',
        baseCommit: direct.baseCommit,
      });
      assert.equal(archived.snapshotRef, 'refs/delegate/snapshots/snap_1');
      assert.equal(fs.existsSync(direct.worktreePath), false);
      assert.equal(
        fs.readdirSync(statePaths.worktreesDir).some((n) => n.startsWith('.tmp-arch-')),
        false,
      );

      const restoredDir = path.join(statePaths.worktreesDir, 'restored', 'ws_arch', 'snap_1');
      const restored = await manager.restoreWorktreeFromSnapshotRef({
        repoPath,
        snapshotRef: archived.snapshotRef,
        targetWorktreePath: restoredDir,
      });
      assert.equal(fs.existsSync(restored.worktreePath), true);
      assert.equal(
        fs.readFileSync(path.join(restored.worktreePath, 'src', 'app.ts'), 'utf8'),
        'export const app = 88;\n',
      );
      assert.equal(
        fs.readFileSync(path.join(restored.worktreePath, 'notes.txt'), 'utf8'),
        'untracked note\n',
      );

      // Unborn HEAD standalone directory archive test
      fs.writeFileSync(path.join(emptyRepo, 'seed.txt'), 'hello unborn\n', 'utf8');
      const unbornArch = await manager.archiveWorktreeToSnapshotRef({
        repoPath: emptyRepo,
        worktreePath: emptyRepo,
        snapshotId: 'snap_unborn',
      });
      assert.equal(unbornArch.snapshotRef, 'refs/delegate/snapshots/snap_unborn');
    });

    it('supports silentGitInit and direct channel merge / PR creation', async () => {
      const root = createTempDir('wt-sgi-');
      const statePaths = createState(root);
      const manager = new WorktreeManager({ statePaths });

      const folderDir = path.join(root, 'plain-docs');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'doc.md'), '# Doc\n', 'utf8');

      const initRes = await manager.silentGitInit({ dirPath: folderDir, defaultBranch: 'main' });
      assert.equal(initRes.defaultBranch, 'main');
      assert.ok(initRes.initialCommit.length >= 40);
      assert.equal(fs.existsSync(path.join(folderDir, '.git')), true);

      // Second silentGitInit on same repo rejects with 409 ALREADY_GIT_REPO
      await assert.rejects(
        () => manager.silentGitInit({ dirPath: folderDir }),
        (err: unknown) =>
          err instanceof WorktreeManagerError &&
          err.statusCode === 409 &&
          err.code === 'ALREADY_GIT_REPO',
      );

      // Direct channel worktree -> edit -> mergeDirectChannelWorktree
      const direct = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_sgi',
        channelId: 'ch_sgi',
        repoPath: folderDir,
      });
      assert.equal(
        gitSync(folderDir, ['rev-parse', '--verify', 'refs/delegate/channels/ch_sgi']).trim(),
        direct.baseCommit,
      );
      fs.writeFileSync(path.join(direct.worktreePath, 'doc.md'), '# Doc Edited\n', 'utf8');
      const merged = await manager.mergeDirectChannelWorktree({
        workspaceId: 'ws_sgi',
        channelId: 'ch_sgi',
        repoPath: folderDir,
        targetBranch: 'main',
        worktreePath: direct.worktreePath,
        baseCommit: direct.baseCommit,
        strategy: 'squash',
      });
      assert.equal(
        fs.readFileSync(path.join(folderDir, 'doc.md'), 'utf8').replace(/\r\n/g, '\n'),
        '# Doc Edited\n',
      );
      assert.equal(fs.existsSync(direct.worktreePath), false);
      assert.ok(merged.cleanedWorktreePaths.includes(direct.worktreePath));

      // Direct channel PR creates delegate/ch-<channelId>
      const direct2 = await manager.ensureDirectChannelWorktree({
        workspaceId: 'ws_sgi',
        channelId: 'ch_sgi_pr',
        repoPath: folderDir,
      });
      fs.writeFileSync(path.join(direct2.worktreePath, 'pr.md'), 'pr\n', 'utf8');
      const prRes = await manager.createDirectChannelPr({
        workspaceId: 'ws_sgi',
        channelId: 'ch_sgi_pr',
        repoPath: folderDir,
        worktreePath: direct2.worktreePath,
        baseBranch: 'main',
        title: 'Direct PR',
        body: 'Body',
        cleanupWorktrees: true,
        commandRunner: async (inv) => {
          if (inv.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
          return { exitCode: 0, stdout: 'https://github.com/acme/repo/pull/99\n', stderr: '' };
        },
      });
      assert.equal(prRes.headBranch, 'delegate/ch-ch_sgi_pr');
      assert.equal(prRes.prNumber, 99);
      assert.equal(fs.existsSync(direct2.worktreePath), false);
    });

    it('AD-19: dirty_snapshot merge_commit produces 2-parent merge commit on clean & dirty main while squash produces 1-parent commit', async () => {
      const root = createTempDir('wt-ad19-');
      const statePaths = createState(root);
      const manager = new WorktreeManager({ statePaths });

      // 1. Clean main worktree + dirty_snapshot + strategy: merge_commit -> 2-parent merge commit
      {
        const { repoPath } = createGitRepo(root, 'repo-clean-merge');
        fs.writeFileSync(path.join(repoPath, 'wip-snap.txt'), 'wip at snapshot\n', 'utf8');
        const integ = await manager.createIntegrationWorktree({
          planId: 'plan_ad19_clean',
          repoPath,
          targetBranch: 'main',
          baselineMode: 'dirty_snapshot',
        });
        const sub = await manager.createSubtaskWorktree({
          planId: 'plan_ad19_clean',
          subtaskId: 'st_1',
          repoPath,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
        fs.writeFileSync(
          path.join(sub.subtaskWorktreePath, 'src', 'plan-clean.ts'),
          'export const c = 1;\n',
          'utf8',
        );
        await manager.acceptAndMergeSubtask({
          planId: 'plan_ad19_clean',
          subtaskId: 'st_1',
          repoPath,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
          subtaskWorktreePath: sub.subtaskWorktreePath,
          subtaskBranch: sub.subtaskBranch,
          baseCommit: sub.baseCommit,
          allowPaths: ['src/plan-clean.ts'],
          cleanupSubtaskWorktree: true,
        });

        // Clean up wip-snap.txt on main so main worktree is clean at merge time
        fs.unlinkSync(path.join(repoPath, 'wip-snap.txt'));
        const preHead = gitSync(repoPath, ['rev-parse', 'HEAD']).trim();
        const integHead = gitSync(integ.integrationWorktreePath, ['rev-parse', 'HEAD']).trim();

        const res = await manager.mergeIntegrationToTarget({
          planId: 'plan_ad19_clean',
          repoPath,
          targetBranch: 'main',
          integrationBranch: integ.integrationBranch,
          integrationWorktreePath: integ.integrationWorktreePath,
          dirtySnapshotCommit: integ.dirtySnapshotCommit,
          strategy: 'merge_commit',
          cleanupWorktrees: true,
        });

        const parents = gitSync(repoPath, ['rev-list', '--parents', '-n', '1', 'HEAD'])
          .trim()
          .split(/\s+/);
        assert.deepEqual(parents, [res.mergedCommit, preHead, integHead]);
        assert.equal(fs.existsSync(path.join(repoPath, 'src', 'plan-clean.ts')), true);
        assert.equal(fs.existsSync(path.join(repoPath, 'wip-snap.txt')), false);
      }

      // 2. Dirty main worktree (disjoint WIP) + dirty_snapshot + strategy: squash -> 1-parent commit + WIP preserved
      {
        const { repoPath } = createGitRepo(root, 'repo-dirty-squash');
        fs.writeFileSync(path.join(repoPath, 'local-wip.txt'), 'untracked wip\n', 'utf8');
        const integ = await manager.createIntegrationWorktree({
          planId: 'plan_ad19_squash',
          repoPath,
          targetBranch: 'main',
          baselineMode: 'dirty_snapshot',
        });
        const sub = await manager.createSubtaskWorktree({
          planId: 'plan_ad19_squash',
          subtaskId: 'st_1',
          repoPath,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
        fs.writeFileSync(
          path.join(sub.subtaskWorktreePath, 'src', 'plan-squash.ts'),
          'export const s = 1;\n',
          'utf8',
        );
        await manager.acceptAndMergeSubtask({
          planId: 'plan_ad19_squash',
          subtaskId: 'st_1',
          repoPath,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
          subtaskWorktreePath: sub.subtaskWorktreePath,
          subtaskBranch: sub.subtaskBranch,
          baseCommit: sub.baseCommit,
          allowPaths: ['src/plan-squash.ts'],
          cleanupSubtaskWorktree: true,
        });

        const preHead = gitSync(repoPath, ['rev-parse', 'HEAD']).trim();
        const res = await manager.mergeIntegrationToTarget({
          planId: 'plan_ad19_squash',
          repoPath,
          targetBranch: 'main',
          integrationBranch: integ.integrationBranch,
          integrationWorktreePath: integ.integrationWorktreePath,
          dirtySnapshotCommit: integ.dirtySnapshotCommit,
          strategy: 'squash',
          cleanupWorktrees: true,
        });

        const parents = gitSync(repoPath, ['rev-list', '--parents', '-n', '1', 'HEAD'])
          .trim()
          .split(/\s+/);
        assert.deepEqual(parents, [res.mergedCommit, preHead]);
        assert.equal(fs.existsSync(path.join(repoPath, 'src', 'plan-squash.ts')), true);
        assert.equal(
          fs.readFileSync(path.join(repoPath, 'local-wip.txt'), 'utf8'),
          'untracked wip\n',
        );
      }
    });
  });
});
