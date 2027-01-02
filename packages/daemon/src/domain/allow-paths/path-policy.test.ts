import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkPathsAgainstAllowPaths,
  evaluatePostTurnAllowPathsWithFs,
  isGitMetadataPath,
  isGitMetadataSegmentFast,
  isPathAllowedByAllowPaths,
  isStrictlyInside,
  normalizeAndValidateAllowPaths,
  type PostTurnFsProbe,
  selectCrossPlatformPathImpl,
  toPosixRelative,
} from './path-policy.js';

describe('domain/allow-paths/path-policy', () => {
  it('detects all .git metadata variants (case, NTFS trailing dot/space, ADS, shortname, HFS+ ignorable) while allowing .gitignore/.github', () => {
    for (const hit of [
      '.git',
      '.GIT',
      'a/.GiT/config',
      '//a//.git//HEAD',
      'a\\.git\\HEAD',
      '.git.',
      '.git   ',
      'sub/.git. /index',
      '.git::$DATA',
      '.git.::$DATA',
      'GIT~1',
      'sub/git~12/hooks',
      'GIT~1::$DATA',
      '.g\u200bit',
      '\ufeff.git/config',
    ]) {
      assert.equal(isGitMetadataPath(hit), true, `expected true for ${JSON.stringify(hit)}`);
    }

    assert.equal(isGitMetadataPath(null as unknown as string), false);
    for (const safe of [
      '',
      '.gitignore',
      '.gitattributes',
      '.gitmodules',
      '.github/workflows/ci.yml',
      'src/git-helper.ts',
      'src/notgit~1/a.ts',
      'src/git~1abc/a.ts',
      'src/git~notnumber/a.ts',
      'src/:notgit',
    ]) {
      assert.equal(isGitMetadataPath(safe), false, `expected false for ${JSON.stringify(safe)}`);
    }

    assert.equal(isGitMetadataSegmentFast(''), false);
    assert.equal(isGitMetadataSegmentFast('src'), false);
    assert.equal(isGitMetadataSegmentFast('.git'), true);
    assert.equal(isGitMetadataSegmentFast('git~1'), true);
    assert.equal(isGitMetadataSegmentFast('GIT~2'), true);
    assert.equal(isGitMetadataSegmentFast('\u200b.git'), true);
    assert.equal(isGitMetadataSegmentFast('.gitignore'), false);
  });

  it('normalizes, deduplicates, and matches allowPaths on strict segment boundaries', () => {
    assert.deepEqual(normalizeAndValidateAllowPaths(['src/', 'src', 'docs/guide/']), [
      'src',
      'docs/guide',
    ]);
    assert.throws(() => normalizeAndValidateAllowPaths(['./src']));
    assert.throws(() => normalizeAndValidateAllowPaths(['docs\\guide']));
    assert.throws(() => normalizeAndValidateAllowPaths(['../escape']));
    assert.throws(() => normalizeAndValidateAllowPaths(['.git/config']));

    const allow = normalizeAndValidateAllowPaths(['src', 'README.md']);
    assert.equal(isPathAllowedByAllowPaths('src', allow), true);
    assert.equal(isPathAllowedByAllowPaths('src/index.ts', allow), true);
    assert.equal(isPathAllowedByAllowPaths('README.md', allow), true);
    assert.equal(isPathAllowedByAllowPaths('src-other/index.ts', allow), false);
    assert.equal(isPathAllowedByAllowPaths('../outside.ts', allow), false);
    assert.equal(isPathAllowedByAllowPaths('src/index.ts', []), false);

    // Trailing /** directory glob matches directory prefix & legacy unnormalized rows
    assert.deepEqual(
      normalizeAndValidateAllowPaths(['packages/daemon/**', 'packages/daemon/**/']),
      ['packages/daemon'],
    );
    assert.equal(
      isPathAllowedByAllowPaths('packages/daemon/src/a.ts', ['packages/daemon/**']),
      true,
    );
    assert.equal(
      isPathAllowedByAllowPaths('packages/daemon-extra/src/a.ts', ['packages/daemon/**']),
      false,
    );
    assert.deepEqual(
      checkPathsAgainstAllowPaths(['packages/daemon/src/a.ts', 'packages/web/src/b.ts'], {
        allowPaths: ['packages/daemon/**'],
      }),
      { ok: false, outOfScopePaths: ['packages/web/src/b.ts'] },
    );
  });

  it('evaluates changed paths against allowPaths, readOnly, disableAllTools, and .git protections', () => {
    assert.deepEqual(
      checkPathsAgainstAllowPaths(['src/b.ts', 'src/a.ts/'], { allowPaths: ['src'] }),
      { ok: true, outOfScopePaths: [] },
    );
    assert.deepEqual(
      checkPathsAgainstAllowPaths(['src/a.ts', 'other/z.ts', '.git/HEAD', '../bad'], {
        allowPaths: ['src'],
      }),
      { ok: false, outOfScopePaths: ['../bad', '.git/HEAD', 'other/z.ts'] },
    );
    assert.deepEqual(
      checkPathsAgainstAllowPaths(['src/a.ts'], { allowPaths: ['src'], readOnly: true }),
      { ok: false, outOfScopePaths: ['src/a.ts'] },
    );
    assert.deepEqual(
      checkPathsAgainstAllowPaths(['src/a.ts'], { allowPaths: [], disableAllTools: true }),
      { ok: false, outOfScopePaths: ['src/a.ts'] },
    );
    assert.deepEqual(checkPathsAgainstAllowPaths(['src/a.ts', '.git/config'], { allowPaths: [] }), {
      ok: false,
      outOfScopePaths: ['.git/config'],
    });
  });

  it('handles path containment and cross-platform path implementation selection', () => {
    const root = path.resolve('/tmp/root');
    const sub = path.join(root, 'a', 'b.ts');
    assert.equal(toPosixRelative(root, sub), 'a/b.ts');
    assert.equal(isStrictlyInside(root, sub), true);
    assert.equal(isStrictlyInside(root, root), false);
    assert.equal(isStrictlyInside(root, path.resolve('/tmp/root-sibling')), false);

    const winOnPosix = selectCrossPlatformPathImpl('D:\\repo', 'linux');
    assert.equal(winOnPosix.pathImpl, path.win32);
    assert.equal(winOnPosix.isForeignSyntheticPath, true);

    const winOnWin = selectCrossPlatformPathImpl('\\\\server\\share', 'win32');
    assert.equal(winOnWin.pathImpl, path.win32);
    assert.equal(winOnWin.isForeignSyntheticPath, false);

    const posixOnWin = selectCrossPlatformPathImpl('/workspace/repo', 'win32');
    assert.equal(posixOnWin.pathImpl, path.posix);
    assert.equal(posixOnWin.isForeignSyntheticPath, true);

    const nativePosix = selectCrossPlatformPathImpl('/workspace/repo', 'linux');
    assert.equal(nativePosix.isForeignSyntheticPath, false);
  });

  it('evaluates post-turn allowPaths across restricted, readOnly, foreign synthetic, and whole-workspace FS probe branches', async () => {
    const noopProbe: PostTurnFsProbe = {
      resolveRealDirectory: () => null,
      inspectEntry: () => ({ kind: 'missing' }),
    };

    const restricted = await evaluatePostTurnAllowPathsWithFs(
      {
        cwd: '/repo',
        baseline: {},
        allowPaths: ['src'],
        verifier: async (_cwd, _b, _a, vOpts) => {
          assert.equal(vOpts?.readOnly, false);
          assert.equal(vOpts?.allowWholeWorkspace, false);
          return { ok: false, changedPaths: ['docs/a.md'], outOfScopePaths: ['docs/a.md'] };
        },
      },
      noopProbe,
    );
    assert.deepEqual(restricted, {
      ok: false,
      changedPaths: ['docs/a.md'],
      outOfScopePaths: ['docs/a.md'],
    });

    const readOnlyTurn = await evaluatePostTurnAllowPathsWithFs(
      {
        cwd: '/repo',
        baseline: {},
        allowPaths: [],
        readOnly: true,
        verifier: async (_cwd, _b, _a, vOpts) => {
          assert.equal(vOpts?.readOnly, true);
          assert.equal(vOpts?.allowWholeWorkspace, false);
          return { ok: false, changedPaths: ['a.ts'], outOfScopePaths: ['a.ts'] };
        },
      },
      noopProbe,
    );
    assert.equal(readOnlyTurn.ok, false);

    const realRoot = path.resolve('/tmp/ws-root');
    const customProbe: PostTurnFsProbe = {
      resolveRealDirectory: (p) => (p === realRoot ? realRoot : null),
      inspectEntry: (abs) => {
        if (abs.endsWith('ok.ts')) return { kind: 'other' };
        if (abs.endsWith('deleted-dir')) return { kind: 'missing' };
        if (abs.endsWith('ioerr.ts')) return { kind: 'error' };
        if (abs.endsWith('dangling.ts')) return { kind: 'symlink', realTarget: null };
        if (abs.endsWith('root-link')) return { kind: 'symlink', realTarget: realRoot };
        if (abs.endsWith('escape-link'))
          return { kind: 'symlink', realTarget: path.resolve('/tmp/outside') };
        if (abs.endsWith('git-link'))
          return { kind: 'symlink', realTarget: path.join(realRoot, '.git', 'config') };
        if (abs.endsWith('safe-link'))
          return { kind: 'symlink', realTarget: path.join(realRoot, 'src', 'ok.ts') };
        if (abs.endsWith('nested-repo')) return { kind: 'directory', hasDotGit: true };
        return { kind: 'directory', hasDotGit: false };
      },
    };

    const cleanWhole = await evaluatePostTurnAllowPathsWithFs(
      {
        cwd: realRoot,
        baseline: { gitTopLevel: '' },
        allowPaths: [],
        verifier: async () => ({
          ok: true,
          changedPaths: ['src/ok.ts', 'deleted-dir/ioerr.ts'],
          outOfScopePaths: [],
        }),
      },
      customProbe,
    );
    assert.deepEqual(cleanWhole, {
      ok: true,
      changedPaths: ['deleted-dir/ioerr.ts', 'src/ok.ts'],
      outOfScopePaths: [],
    });

    const wholeViolations = await evaluatePostTurnAllowPathsWithFs(
      {
        cwd: '/unused-fallback',
        baseline: { gitTopLevel: realRoot },
        allowPaths: [],
        verifier: async () => ({
          ok: false,
          changedPaths: [
            'src/ok.ts',
            'deleted-dir/ioerr.ts',
            'src/ioerr.ts',
            'src/dangling.ts',
            'root-link',
            'escape-link/x.ts',
            'git-link',
            'safe-link',
            'a/nested-repo/file.ts',
            '.git/HEAD',
          ],
          outOfScopePaths: ['src/ok.ts', 'extra-unlisted.ts'],
          violations: [
            { path: 'ignored-outside.ts', reason: 'outside_allow_paths' },
            { path: 'symlink-bad.ts', reason: 'symlink_escape' },
          ],
        }),
      },
      customProbe,
    );
    assert.equal(wholeViolations.ok, false);
    assert.equal(wholeViolations.outOfScopePaths.includes('ignored-outside.ts'), false);
    assert.equal(wholeViolations.outOfScopePaths.includes('src/ok.ts'), false);
    assert.equal(wholeViolations.outOfScopePaths.includes('deleted-dir/ioerr.ts'), false);
    for (const expected of [
      '.git/HEAD',
      'symlink-bad.ts',
      'src/ioerr.ts',
      'src/dangling.ts',
      'root-link',
      'escape-link/x.ts',
      'git-link',
      'a/nested-repo/.git',
      'extra-unlisted.ts',
    ]) {
      assert.equal(wholeViolations.outOfScopePaths.includes(expected), true, `missing ${expected}`);
    }
    assert.equal(wholeViolations.outOfScopePaths.includes('safe-link'), false);

    const unnamedFail = await evaluatePostTurnAllowPathsWithFs(
      {
        cwd: null,
        baseline: {},
        allowPaths: [],
        verifier: async () => ({
          ok: false,
          changedPaths: [],
          outOfScopePaths: [],
          violations: [{ path: '', reason: 'git_metadata_protected' }],
        }),
      },
      noopProbe,
    );
    assert.equal(unnamedFail.ok, false);
  });
});
