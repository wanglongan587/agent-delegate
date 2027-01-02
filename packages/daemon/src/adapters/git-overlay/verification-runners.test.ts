import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, createTempGitRepo, makeTempDir } from '@agent-delegate/test-kit';
import {
  initializeStateRoot,
  resolveCharacterizationDir,
  resolveHoldoutSuitesDir,
} from '../../config/index.js';
import { WorktreeManager } from './worktree-manager.js';

const roots: string[] = [];
const git = (cwd: string, a: string[]) =>
  execFileSync('git', ['--no-optional-locks', ...a], { cwd, encoding: 'utf8' }).trim();
const wr = (d: string, f: string, txt: string) => fs.writeFileSync(path.join(d, f), txt);
const commit = (d: string, files: Record<string, string>, msg = 'c') => {
  for (const [f, t] of Object.entries(files)) wr(d, f, t);
  git(d, ['add', ...Object.keys(files)]);
  git(d, ['commit', '-m', msg]);
};
afterEach(async () => {
  while (roots.length) await cleanupDir(roots.pop()!);
});

const mkState = (prefix: string) => {
  const root = fs.realpathSync.native(makeTempDir(prefix));
  roots.push(root);
  return { root, paths: initializeStateRoot(path.join(root, 'state')).paths };
};

describe('adapters/git-overlay verification runners', () => {
  it('runs bugfix Red Check, rejects fake-green, and cleans temp worktrees', async () => {
    const { root, paths } = mkState('red-');
    const repoPath = createTempGitRepo(root, 'repo');
    commit(repoPath, { 'c.mjs': 'export const add = (a, b) => a - b;\n' }, 'base');
    const baseRef = git(repoPath, ['rev-parse', 'HEAD']);

    const wm = new WorktreeManager({ statePaths: paths });
    const wt = await wm.createIntegrationWorktree({
      planId: 'pr1',
      repoPath,
      targetBranch: 'main',
    });
    const iw = wt.integrationWorktreePath;
    const tCode =
      "import a from 'node:assert/strict';import {add} from './c.mjs';a.equal(add(2,3),5);\n";
    commit(iw, { 'c.mjs': 'export const add = (a, b) => a + b;\n', 'c.test.mjs': tCode }, 'fix');

    const req = {
      planId: 'pr1',
      title: 'Fix add bug',
      summary: 'Bugfix',
      repoPath,
      baseRef,
      headRef: wt.integrationBranch,
      changedPaths: ['c.mjs', 'c.test.mjs'],
      verifyCommand: 'node c.test.mjs',
    };
    const valid = await wm.runRedCheck(req);
    assert.deepEqual([valid.receipt.status, valid.receipt.exitCode], ['passed', 1]);

    commit(iw, { 'c.test.mjs': "import a from 'node:assert/strict';a.equal(1,1);\n" }, 'fake');
    const fake = await wm.runRedCheck(req);
    assert.deepEqual([fake.receipt.status, fake.receipt.exitCode], ['failed', 0]);

    // Uncommitted new test file in live worktree must be mounted onto baseCommit (never missing-file false-green)
    wr(iw, 'uncommitted-fake.test.mjs', "import a from 'node:assert/strict';a.equal(1,1);\n");
    const uncommittedFake = await wm.runRedCheck({
      ...req,
      changedPaths: ['c.mjs', 'uncommitted-fake.test.mjs'],
      verifyCommand: 'node --test uncommitted-fake.test.mjs',
    });
    assert.deepEqual(
      [uncommittedFake.receipt.status, uncommittedFake.receipt.exitCode],
      ['failed', 0],
    );

    wr(
      iw,
      'uncommitted-real.test.mjs',
      "import a from 'node:assert/strict';import {it} from 'node:test';import {add} from './c.mjs';it('adds',()=>a.equal(add(2,3),5));\n",
    );
    const uncommittedReal = await wm.runRedCheck({
      ...req,
      changedPaths: ['c.mjs', 'uncommitted-real.test.mjs'],
      verifyCommand: 'node --test uncommitted-real.test.mjs',
    });
    assert.deepEqual(
      [uncommittedReal.receipt.status, uncommittedReal.receipt.exitCode],
      ['passed', 1],
    );

    assert.equal(
      fs.readdirSync(paths.worktreesDir).some((n) => n.startsWith('.tmp-red-')),
      false,
    );
  });

  it('runs Holdout Suite and Characterization against target worktree cleanly', async () => {
    const { root, paths } = mkState('hc-');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt, { recursive: true });
    wr(wt, 'v.txt', 'wrong\n');
    wr(wt, 'o.json', '{"ok":false}');

    const wm = new WorktreeManager({ statePaths: paths });
    const hReq = { planId: 'p1', workspaceId: 'ws_h', integrationWorktreePath: wt };
    const cReq = { planId: 'p1', workspaceId: 'ws_c', integrationWorktreePath: wt };
    assert.equal((await wm.runHoldoutSuite(hReq)).status, 'not_run');
    assert.equal((await wm.runCharacterization(cReq)).status, 'not_run');

    const sd = resolveHoldoutSuitesDir(paths, 'ws_h');
    fs.mkdirSync(sd, { recursive: true });
    const ht =
      "import a from 'node:assert/strict';import fs from 'node:fs';import p from 'node:path';";
    wr(
      sd,
      'h.test.mjs',
      `${ht}import {it} from 'node:test';it('c',()=>a.equal(fs.readFileSync(p.join(process.env.AD_TARGET_DIR,'v.txt'),'utf8').trim(),'ok'));\n`,
    );
    assert.equal((await wm.runHoldoutSuite(hReq)).status, 'failed');
    assert.equal(fs.existsSync(path.join(wt, 'h.test.mjs')), false);
    assert.deepEqual(fs.readdirSync(paths.holdoutSandboxesDir), []);
    wr(wt, 'v.txt', 'ok\n');
    assert.equal((await wm.runHoldoutSuite(hReq)).status, 'passed');

    const cd = resolveCharacterizationDir(paths, 'ws_c');
    fs.mkdirSync(cd, { recursive: true });
    const cmd = "node -e \"process.stdout.write(require('fs').readFileSync('o.json','utf8'))\"";
    wr(
      cd,
      'snapshots.json',
      JSON.stringify([{ id: 's1', kind: 'json', command: cmd, body: { ok: true } }]),
    );
    assert.equal((await wm.runCharacterization(cReq)).status, 'failed');
    wr(wt, 'o.json', '{"ok":true}');
    const matched = await wm.runCharacterization(cReq);
    assert.deepEqual([matched.status, matched.mismatches], ['passed', []]);
  });
});
