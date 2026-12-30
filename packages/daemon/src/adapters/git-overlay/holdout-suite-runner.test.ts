import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, makeTempDir } from '@agent-delegate/test-kit';
import { initializeStateRoot, resolveHoldoutSuitesDir } from '../../config/index.js';
import { WorktreeManager } from './worktree-manager.js';

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('adapters/git-overlay/holdout-suite-runner', () => {
  it('returns not_run when absent, executes suite against AD_TARGET_DIR without copying into integration worktree, and cleans sandbox', async () => {
    const root = fs.realpathSync.native(makeTempDir('holdout-runner-'));
    tempRoots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const targetDir = path.join(root, 'integration-wt');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'value.txt'), 'wrong\n');

    const wm = new WorktreeManager({ statePaths: paths });
    const absent = await wm.runHoldoutSuite({
      planId: 'p1',
      workspaceId: 'ws_h',
      integrationWorktreePath: targetDir,
    });
    assert.equal(absent.status, 'not_run');

    const suiteDir = resolveHoldoutSuitesDir(paths, 'ws_h');
    fs.mkdirSync(suiteDir, { recursive: true });
    fs.writeFileSync(
      path.join(suiteDir, 'holdout.test.mjs'),
      "import assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport path from 'node:path';\nimport { it } from 'node:test';\nit('checks target', () => { assert.equal(fs.readFileSync(path.join(process.env.AD_TARGET_DIR, 'value.txt'), 'utf8').trim(), 'expected'); });\n",
    );

    const failed = await wm.runHoldoutSuite({
      planId: 'p1',
      workspaceId: 'ws_h',
      integrationWorktreePath: targetDir,
    });
    assert.equal(failed.status, 'failed');
    assert.equal(fs.existsSync(path.join(targetDir, 'holdout.test.mjs')), false);
    assert.deepEqual(fs.readdirSync(paths.holdoutSandboxesDir), []);

    fs.writeFileSync(path.join(targetDir, 'value.txt'), 'expected\n');
    const passed = await wm.runHoldoutSuite({
      planId: 'p1',
      workspaceId: 'ws_h',
      integrationWorktreePath: targetDir,
    });
    assert.equal(passed.status, 'passed');
    assert.equal(passed.exitCode, 0);
  });
});
