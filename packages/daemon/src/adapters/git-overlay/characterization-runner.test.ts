import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, makeTempDir } from '@agent-delegate/test-kit';
import { initializeStateRoot, resolveCharacterizationDir } from '../../config/index.js';
import { WorktreeManager } from './worktree-manager.js';

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) await cleanupDir(tempRoots.pop()!);
});

describe('adapters/git-overlay/characterization-runner', () => {
  it('returns not_run when absent, detects mismatches, and passes when candidate matches baseline', async () => {
    const root = fs.realpathSync.native(makeTempDir('char-runner-'));
    tempRoots.push(root);
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const targetDir = path.join(root, 'integration-wt');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'out.json'), JSON.stringify({ ok: false, count: 1 }));

    const wm = new WorktreeManager({ statePaths: paths });
    const absent = await wm.runCharacterization({
      planId: 'p1',
      workspaceId: 'ws_c',
      integrationWorktreePath: targetDir,
    });
    assert.equal(absent.status, 'not_run');

    const charDir = resolveCharacterizationDir(paths, 'ws_c');
    fs.mkdirSync(charDir, { recursive: true });
    fs.writeFileSync(
      path.join(charDir, 'snapshots.json'),
      JSON.stringify([
        {
          id: 'api_out',
          kind: 'json',
          command:
            "node -e \"process.stdout.write(require('fs').readFileSync('out.json','utf8'))\"",
          body: { ok: true, count: 2 },
        },
      ]),
    );

    const mismatch = await wm.runCharacterization({
      planId: 'p1',
      workspaceId: 'ws_c',
      integrationWorktreePath: targetDir,
    });
    assert.equal(mismatch.status, 'failed');
    assert.equal(mismatch.mismatches.length > 0, true);

    fs.writeFileSync(path.join(targetDir, 'out.json'), JSON.stringify({ ok: true, count: 2 }));
    const matched = await wm.runCharacterization({
      planId: 'p1',
      workspaceId: 'ws_c',
      integrationWorktreePath: targetDir,
    });
    assert.equal(matched.status, 'passed');
    assert.deepEqual(matched.mismatches, []);
  });
});
