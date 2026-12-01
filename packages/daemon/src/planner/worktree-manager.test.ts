import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveStatePaths, type StatePaths } from '../config/state-paths.js';
import {
  type PrCommandRunner,
  WorktreeManager,
  WorktreeManagerError,
} from './worktree-manager.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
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
  if (options?.configureUser !== false) {
    gitSync(repoPath, ['config', 'user.name', 'Repo Tester']);
    gitSync(repoPath, ['config', 'user.email', 'tester@example.com']);
  }
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Initial Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, 'src', 'remove-me.ts'), 'export const old = true;\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, '.gitignore'), 'ignored-dir/\n*.log\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(
    repoPath,
    [
      '-c',
      'user.name=Repo Tester',
      '-c',
      'user.email=tester@example.com',
      'commit',
      '-m',
      'initial commit',
    ],
  );
  const initialCommit = gitSync(repoPath, ['rev-parse', '--verify', 'HEAD']).trim();
  return { repoPath, initialCommit };
}

function readIndexTreeSha(repoPath: string): string {
  return gitSync(repoPath, ['write-tree']).trim();
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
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
        'integration/plan-clean-1',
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
      fs.writeFileSync(path.join(repoPath, 'src', 'untracked.ts'), 'export const u = true;\n', 'utf8');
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
            'node -e "const fs = require(\'fs\'); fs.writeFileSync(\'.hook.log\', String(process.env.AGENT_DELEGATE_DAEMON_TOKEN || \'SCRUBBED\'))"',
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

        const failedSubtaskDir = path.join(statePaths.subtaskWorktreesDir, 'plan-hook-1', 'task-fail');
        assert.equal(fs.existsSync(failedSubtaskDir), false);
        const branchList = gitSync(repoPath, ['branch', '--list', 'subtask/plan-hook-1/task-fail']);
        assert.equal(branchList.trim(), '');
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
      fs.writeFileSync(path.join(integration.integrationWorktreePath, 'src', 'upstream.ts'), 'v2\n', 'utf8');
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
      assert.equal(fs.existsSync(path.join(resetRes.subtaskWorktreePath, 'src', 'discard.ts')), false);
      assert.equal(fs.existsSync(path.join(resetRes.subtaskWorktreePath, 'src', 'upstream.ts')), true);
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

      // Symlink escaping worktree must still be rejected even with allowPaths: [].
      const outsideFile = path.join(root, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret\n', 'utf8');
      fs.symlinkSync(outsideFile, path.join(sub.subtaskWorktreePath, 'src', 'escape-link.txt'));
      const escaped = await manager.verifySubtaskAllowPaths({
        subtaskWorktreePath: sub.subtaskWorktreePath,
        baseCommit: sub.baseCommit,
        allowPaths: [],
      });
      assert.equal(escaped.ok, false);
      assert.deepEqual(escaped.outOfScopePaths, ['src/escape-link.txt']);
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
      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'src', 'one.ts'), 'export const one = 1;\n', 'utf8');
      fs.writeFileSync(path.join(sub2.subtaskWorktreePath, 'src', 'two.ts'), 'export const two = 2;\n', 'utf8');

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

      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'one.ts')), true);
      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'two.ts')), true);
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

      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'src', 'app.ts'), 'export const app = "from-t1";\n', 'utf8');
      fs.writeFileSync(path.join(sub2.subtaskWorktreePath, 'src', 'app.ts'), 'export const app = "from-t2";\n', 'utf8');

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
      assert.equal(gitSync(integration.integrationWorktreePath, ['status', '--porcelain']).trim(), '');
      assert.equal(
        fs.existsSync(
          path.join(
            gitSync(integration.integrationWorktreePath, ['rev-parse', '--absolute-git-dir']).trim(),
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
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'feature.ts'), 'export const f = 1;\n', 'utf8');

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
      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, 'src', 'feature.ts')), false);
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
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'app.ts'), 'export const app = 200;\n', 'utf8');
      gitSync(sub.subtaskWorktreePath, ['add', 'src/app.ts']);
      gitSync(sub.subtaskWorktreePath, ['commit', '-m', 'update app']);
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'untracked-new.ts'), 'export const n = 1;\n', 'utf8');

      // Live subtask diff includes both committed and untracked edits without mutating index.
      const subIndexBefore = fs.readFileSync(
        path.join(gitSync(sub.subtaskWorktreePath, ['rev-parse', '--absolute-git-dir']).trim(), 'index'),
      );
      const liveDiff = await manager.getSubtaskDiff({
        repoPath,
        subtaskWorktreePath: sub.subtaskWorktreePath,
        subtaskBranch: sub.subtaskBranch,
        baseCommit: sub.baseCommit,
        integrationBranch: integration.integrationBranch,
      });
      const subIndexAfter = fs.readFileSync(
        path.join(gitSync(sub.subtaskWorktreePath, ['rev-parse', '--absolute-git-dir']).trim(), 'index'),
      );
      assert.equal(Buffer.compare(subIndexBefore, subIndexAfter), 0);
      assert.deepEqual(
        liveDiff.files.map((f) => f.path).sort(),
        ['src/app.ts', 'src/untracked-new.ts'],
      );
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
      assert.deepEqual(
        postGcDiff.files.map((f) => f.path).sort(),
        ['src/app.ts', 'src/untracked-new.ts'],
      );

      // Plan diff diffs dirtySnapshotCommit..integrationBranch, so README.md is excluded!
      const planDiff = await manager.getPlanDiff({
        repoPath,
        integrationWorktreePath: integration.integrationWorktreePath,
        baseRef: initialCommit,
        dirtySnapshotCommit: integration.dirtySnapshotCommit,
        integrationBranch: integration.integrationBranch,
      });
      assert.equal(planDiff.dirtySnapshotCommit, integration.dirtySnapshotCommit);
      assert.deepEqual(
        planDiff.files.map((f) => f.path).sort(),
        ['src/app.ts', 'src/untracked-new.ts'],
      );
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
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'delivered.ts'), 'export const d = 1;\n', 'utf8');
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
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'ff.ts'), 'export const ff = true;\n', 'utf8');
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

      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'src', 'mc.ts'), 'export const mc = 1;\n', 'utf8');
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
      assert.ok(planClean.cleanedWorktreePaths.includes(path.resolve(integration.integrationWorktreePath)));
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
      assert.equal(prResult.headBranch, 'integration/plan-pr-1');
      assert.equal(prResult.baseBranch, 'main');
      assert.equal(prResult.remote, 'origin');
      assert.equal(recorded.length, 2);
      assert.equal(recorded[0]?.command, 'git');
      assert.equal(recorded[1]?.command, 'gh');
      assert.ok(recorded[1]?.args.includes('--draft'));
      assert.equal(fs.existsSync(integration.integrationWorktreePath), false);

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

      // st_2 resolves conflict by merging integration/<planId> into subtask branch.
      try {
        gitSync(sub2.subtaskWorktreePath, ['merge', integration.integrationBranch]);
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
      fs.writeFileSync(path.join(sub.subtaskWorktreePath, 'src', 'app.ts'), 'export const app = 99;\n', 'utf8');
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
      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, '.hook-artifact')), false);
      assert.equal(fs.existsSync(path.join(integration.integrationWorktreePath, 'ext-cache')), false);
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
      fs.writeFileSync(path.join(sub1.subtaskWorktreePath, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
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
      fs.writeFileSync(path.join(sub2.subtaskWorktreePath, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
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
});
