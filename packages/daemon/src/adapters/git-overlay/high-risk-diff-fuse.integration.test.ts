import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { initializeStateRoot } from '../../config/index.js';
import { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';
import { WorktreeManager } from './worktree-manager.js';

const tempRoots: string[] = [];
const gitSync = (cwd: string, args: readonly string[]) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
function mkRepo(prefix: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(root);
  const { paths: statePaths } = initializeStateRoot(path.join(root, 'state'));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  gitSync(repoPath, ['init', '-b', 'main']);
  gitSync(repoPath, ['config', 'user.name', 'Test']);
  gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
  return { root, statePaths, repoPath };
}
const markerCmd = (marker: string) =>
  `node -e "require('node:fs').writeFileSync('${marker.replace(/\\/g, '/')}', 'RAN')"`;
afterEach(() => {
  while (tempRoots.length > 0) fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe('HighRiskDiffFuse pre-verifyCommand interception', () => {
  it('blocks verifyCommand BEFORE spawning on package.json/.github/** and persists permission row', async () => {
    const { root, statePaths, repoPath } = mkRepo('ad-fuse-pre-');
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      '{"name":"d","scripts":{"test":"echo ok"}}',
      'utf8',
    );
    gitSync(repoPath, ['add', '-A']);
    gitSync(repoPath, ['commit', '-m', 'init']);
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      '{"name":"d","scripts":{"test":"node -e 1"}}',
      'utf8',
    );
    fs.mkdirSync(path.join(repoPath, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, '.github', 'workflows', 'pwn.yml'), 'on: push\n', 'utf8');

    const marker = path.join(root, 'verify-ran.marker');
    const cmd = markerCmd(marker);
    const res = await defaultVerifyCommandRunner.runVerifyCommandProcess({
      command: cmd,
      cwd: repoPath,
      timeoutMs: 10_000,
      stopWin32ProcessTreeFn: stopWin32ProcessTree,
      preVerifyFuse: { worktreeManager: new WorktreeManager({ statePaths }), baseCommit: 'HEAD' },
    });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(res.exitCode, -2);
    assert.ok(
      res.fuseReport?.hits.some((h) => h.category === 'dependency_manifest') &&
        res.fuseReport?.hits.some((h) => h.category === 'ci_workflow'),
    );

    const store = new SqliteStore({ dbPath: statePaths.dbPath });
    try {
      const perm = store.repos.permissionRequests.create({
        id: 'perm_fuse_test',
        runId: 'run_fuse_test',
        sessionId: 'sub_plan_1_st_1_ag_1',
        adapterId: 'codex',
        toolName: 'high_risk_diff_fuse',
        category: 'other',
        status: 'pending',
        command: cmd,
        description: `[${res.fuseReport!.fingerprint}] blocked`,
        targetPaths: res.fuseReport!.hits.map((h) => h.filePath),
      });
      assert.equal(perm.status, 'pending');
    } finally {
      store.close();
    }
  });

  it('detects staged and committed 100755 executable mode changes on Windows', async () => {
    const { root, statePaths, repoPath } = mkRepo('ad-fuse-chmod-');
    fs.mkdirSync(path.join(repoPath, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'bin', 'staged.txt'), 'echo s\n', 'utf8');
    gitSync(repoPath, ['add', '-A']);
    gitSync(repoPath, ['commit', '-m', 'base']);
    const baseCommit = gitSync(repoPath, ['rev-parse', 'HEAD']).trim();
    fs.writeFileSync(path.join(repoPath, 'bin', 'committed.txt'), 'echo c\n', 'utf8');
    gitSync(repoPath, ['update-index', '--add', '--chmod=+x', 'bin/committed.txt']);
    gitSync(repoPath, ['commit', '-m', 'chmod']);
    gitSync(repoPath, ['update-index', '--chmod=+x', 'bin/staged.txt']);

    const marker = path.join(root, 'chmod.marker');
    const res = await defaultVerifyCommandRunner.runVerifyCommandProcess({
      command: markerCmd(marker),
      cwd: repoPath,
      timeoutMs: 10_000,
      stopWin32ProcessTreeFn: stopWin32ProcessTree,
      preVerifyFuse: { worktreeManager: new WorktreeManager({ statePaths }), baseCommit },
    });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(res.exitCode, -2);
    assert.deepEqual(
      res.fuseReport?.hits.filter((h) => h.category === 'executable_mode').map((h) => h.filePath),
      ['bin/committed.txt', 'bin/staged.txt'],
    );
  });
});
