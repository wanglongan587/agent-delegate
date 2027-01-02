import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WorkspaceGitCommandPort } from '../../ports/workspace-vcs.js';
import {
  parseGitPorcelainStatusMap,
  readGitPorcelainStatusMap,
} from './workspace-file-git-status.js';

describe('parseGitPorcelainStatusMap', () => {
  it('returns empty map for clean repository output', () => {
    const map = parseGitPorcelainStatusMap('');
    assert.equal(map.size, 0);
  });

  it('maps porcelain v1 -z statuses including untracked, modified, deleted, added, renamed, copied, recreated, and ignores AD', () => {
    const raw = [
      '?? docs/new.md',
      ' M packages/web/src/App.tsx',
      'M  README.md',
      'A  staged.ts',
      ' D removed.txt',
      'R  renamed-new.ts',
      'renamed-old.ts',
      'C  copied-new.ts',
      'copied-old.ts',
      'AD transient.tmp',
      'D  recreated.ts',
      '?? recreated.ts',
      '',
    ].join('\0');

    const map = parseGitPorcelainStatusMap(raw);
    assert.equal(map.get('docs/new.md'), 'added');
    assert.equal(map.get('packages/web/src/App.tsx'), 'modified');
    assert.equal(map.get('README.md'), 'modified');
    assert.equal(map.get('staged.ts'), 'added');
    assert.equal(map.get('removed.txt'), 'deleted');
    assert.equal(map.get('renamed-new.ts'), 'renamed');
    assert.equal(map.has('renamed-old.ts'), false);
    assert.equal(map.get('copied-new.ts'), 'added');
    assert.equal(map.has('copied-old.ts'), false);
    assert.equal(map.has('transient.tmp'), false);
    assert.equal(map.get('recreated.ts'), 'modified');
  });

  it('passes --literal-pathspecs when querying a single target path', async () => {
    const calls: Array<{ readonly cwd: string; readonly args: readonly string[] }> = [];
    const stubManager: WorkspaceGitCommandPort = {
      async runGit(cwd, args) {
        calls.push({ cwd, args });
        return { ok: true, exitCode: 0, stdout: ' M src/[id]/page.tsx\0', stderr: '' };
      },
    };

    const map = await readGitPorcelainStatusMap(stubManager, '/repo', 'src/[id]/page.tsx');
    assert.equal(map?.get('src/[id]/page.tsx'), 'modified');
    assert.deepEqual(calls, [
      {
        cwd: '/repo',
        args: [
          '--literal-pathspecs',
          'status',
          '--porcelain=v1',
          '-z',
          '-uall',
          '--',
          'src/[id]/page.tsx',
        ],
      },
    ]);
  });
});
