import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, createTempGitRepo, makeTempDir } from '@agent-delegate/test-kit';
import { initializeStateRoot } from '../../config/index.js';
import { WorktreeManager } from './worktree-manager.js';

const tempRoots: string[] = [];
const git = (cwd: string, args: readonly string[]) =>
  execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8' });

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('adapters/git-overlay/red-check-runner', () => {
  it('passes valid bugfix Red Check, rejects fake-green, and cleans temp worktrees', async () => {
    const root = fs.realpathSync.native(makeTempDir('red-runner-'));
    tempRoots.push(root);
    const repoPath = createTempGitRepo(root, 'repo');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    fs.writeFileSync(path.join(repoPath, 'calc.mjs'), 'export const add = (a, b) => a - b;\n');
    git(repoPath, ['add', 'calc.mjs']);
    git(repoPath, ['commit', '-m', 'base bug']);
    const baseRef = git(repoPath, ['rev-parse', 'HEAD']).trim();

    const wm = new WorktreeManager({ statePaths: paths });
    const wt = await wm.createIntegrationWorktree({
      planId: 'plan_red_1',
      repoPath,
      targetBranch: 'main',
    });
    fs.writeFileSync(
      path.join(wt.integrationWorktreePath, 'calc.mjs'),
      'export const add = (a, b) => a + b;\n',
    );
    fs.writeFileSync(
      path.join(wt.integrationWorktreePath, 'calc.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\nassert.equal(add(2, 3), 5);\n",
    );
    git(wt.integrationWorktreePath, ['add', 'calc.mjs', 'calc.test.mjs']);
    git(wt.integrationWorktreePath, ['commit', '-m', 'fix add']);

    const valid = await wm.runRedCheck({
      planId: 'plan_red_1',
      title: 'Fix add bug',
      summary: 'Bugfix',
      repoPath,
      baseRef,
      headRef: wt.integrationBranch,
      changedPaths: ['calc.mjs', 'calc.test.mjs'],
      verifyCommand: 'node calc.test.mjs',
    });
    assert.equal(valid.receipt.status, 'passed');
    assert.equal(valid.receipt.exitCode, 1);

    // Fake-green test (always passes regardless of base production code)
    fs.writeFileSync(
      path.join(wt.integrationWorktreePath, 'calc.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
    );
    git(wt.integrationWorktreePath, ['add', 'calc.test.mjs']);
    git(wt.integrationWorktreePath, ['commit', '-m', 'fake green']);

    const fake = await wm.runRedCheck({
      planId: 'plan_red_1',
      title: 'Fix add bug',
      summary: 'Bugfix',
      repoPath,
      baseRef,
      headRef: wt.integrationBranch,
      changedPaths: ['calc.mjs', 'calc.test.mjs'],
      verifyCommand: 'node calc.test.mjs',
    });
    assert.equal(fake.receipt.status, 'failed');
    assert.equal(fake.receipt.exitCode, 0);
    assert.equal(
      fs.readdirSync(paths.worktreesDir).some((n) => n.startsWith('.tmp-red-')),
      false,
    );
  });
});
