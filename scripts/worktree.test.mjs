import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  READONLY_DIRNAME,
  TYPES,
  isManagedReviewDirName,
  isUnderManagedDir,
  makeReviewDirName,
  parseBranch,
  parseGitHubRepoSlug,
  parsePrTarget,
} from './worktree.mjs';

const sourceScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'worktree.mjs');
const tempRoots = [];

after(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best-effort cleanup of temp fixtures.
    }
  }
});

const REPO_BINDING_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];

function cleanGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of REPO_BINDING_GIT_ENV_KEYS) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function command(cwd, cmd, args) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: cleanGitEnv() });
  assert.equal(
    result.status,
    0,
    `${cmd} ${args.join(' ')} failed: ${result.stderr || result.stdout}`,
  );
  return result.stdout.trim();
}

function git(cwd, ...args) {
  return command(cwd, 'git', args);
}

function tryGit(cwd, ...args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv() });
}

function makeFixture({ withUpstream = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-delegate-worktree-'));
  tempRoots.push(root);
  const remote = path.join(root, 'remote.git');
  command(root, 'git', ['init', '--bare', '-b', 'main', remote]);

  const repo = path.join(root, 'agent-delegate');
  command(root, 'git', ['init', '-b', 'main', repo]);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  copyFileSync(sourceScript, path.join(repo, 'scripts', 'worktree.mjs'));
  writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture","private":true}\n');
  writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'main');

  const other = path.join(root, 'other');
  command(root, 'git', ['clone', '-q', remote, other]);
  git(other, 'config', 'user.email', 'test@example.com');
  git(other, 'config', 'user.name', 'Test');

  let upstream = null;
  let upstreamClone = null;
  if (withUpstream) {
    upstream = path.join(root, 'upstream.git');
    command(root, 'git', ['init', '--bare', '-b', 'main', upstream]);
    git(repo, 'remote', 'add', 'upstream', upstream);
    git(repo, 'push', 'upstream', 'main');
    upstreamClone = path.join(root, 'upstream-clone');
    command(root, 'git', ['clone', '-q', upstream, upstreamClone]);
    git(upstreamClone, 'config', 'user.email', 'test@example.com');
    git(upstreamClone, 'config', 'user.name', 'Test');
  }

  return {
    root,
    remote,
    repo,
    other,
    upstream,
    upstreamClone,
    worktreesRoot: path.join(root, 'ad-worktrees'),
  };
}

function addFakePnpm(fixture, exitCode = 0) {
  const binDir = path.join(fixture.root, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const argsFile = path.join(fixture.root, 'pnpm-args.txt');
  if (existsSync(argsFile)) rmSync(argsFile);
  if (process.platform === 'win32') {
    writeFileSync(
      path.join(binDir, 'pnpm.cmd'),
      `@echo off\r\necho %* > "%PNPM_ARGS_FILE%"\r\n${exitCode === 0 ? '' : `echo fake pnpm failed 1>&2\r\n`}exit /b ${exitCode}\r\n`,
    );
  } else {
    const fake = path.join(binDir, 'pnpm');
    writeFileSync(
      fake,
      `#!/bin/sh\nprintf '%s\\n' "$*" > "$PNPM_ARGS_FILE"\n${exitCode === 0 ? '' : 'echo fake pnpm failed >&2\n'}exit ${exitCode}\n`,
      { mode: 0o755 },
    );
  }
  return {
    argsFile,
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}`,
      PNPM_ARGS_FILE: argsFile,
    },
  };
}

function addFakeGh(fixture, { stdout = '[]', exitCode = 0 } = {}) {
  const binDir = path.join(fixture.root, 'fake-gh');
  mkdirSync(binDir, { recursive: true });
  const payloadFile = path.join(binDir, 'payload.txt');
  const argsFile = path.join(binDir, 'gh-args.txt');
  writeFileSync(payloadFile, stdout, 'utf8');
  const runner = path.join(binDir, 'gh.mjs');
  writeFileSync(
    runner,
    `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, 'utf8'));
process.exit(${exitCode});
`,
    'utf8',
  );
  let binPath;
  if (process.platform === 'win32') {
    binPath = path.join(binDir, 'gh.cmd');
    writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${runner}" %*\r\n`, 'utf8');
  } else {
    binPath = path.join(binDir, 'gh');
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${runner}" "$@"\n`, {
      mode: 0o755,
    });
  }
  return {
    argsFile,
    env: { AGENT_DELEGATE_GH_BIN: binPath },
  };
}

function runScript(fixture, args, { cwd = fixture.repo, env = {} } = {}) {
  return spawnSync(
    process.execPath,
    [path.join(fixture.repo, 'scripts', 'worktree.mjs'), ...args],
    {
      cwd,
      encoding: 'utf8',
      env: cleanGitEnv({ AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '1', ...env }),
    },
  );
}

// --- Pure helper unit tests ---

test('parses PR targets, GitHub repo slugs, and sanitizes review directory names safely', () => {
  assert.deepEqual(parsePrTarget('#42'), { number: 42, repoSlug: null });
  assert.deepEqual(parsePrTarget('pr/42'), { number: 42, repoSlug: null });
  assert.deepEqual(parsePrTarget('PR:108'), { number: 108, repoSlug: null });
  assert.deepEqual(parsePrTarget('https://github.com/org/repo/pull/99/files?w=1#diff'), {
    number: 99,
    repoSlug: 'org/repo',
  });
  assert.equal(parsePrTarget('#0'), null);
  assert.equal(parsePrTarget('pr/abc'), null);
  assert.equal(parsePrTarget('feat/pr-42'), null);

  assert.equal(parseGitHubRepoSlug('https://github.com/foo/bar.git'), 'foo/bar');
  assert.equal(parseGitHubRepoSlug('https://github.com/foo/bar/'), 'foo/bar');
  assert.equal(parseGitHubRepoSlug('https://user@github.com/foo/bar.git'), 'foo/bar');
  assert.equal(
    parseGitHubRepoSlug('https://x-access-token:ghs_abc@github.com/foo/bar.git'),
    'foo/bar',
  );
  assert.equal(parseGitHubRepoSlug('git@github.com:foo/bar.git'), 'foo/bar');
  assert.equal(parseGitHubRepoSlug('ssh://git@github.com/foo/bar.git'), 'foo/bar');
  assert.equal(parseGitHubRepoSlug('ssh://git@github.com:22/foo/bar.git'), 'foo/bar');
  assert.equal(parseGitHubRepoSlug('/tmp/local.git'), null);

  assert.equal(makeReviewDirName('origin/main'), 'review-origin-main');
  assert.equal(makeReviewDirName('v1.2.3'), 'review-v1.2.3');
  assert.equal(makeReviewDirName('feat/foo-bar'), 'review-feat-foo-bar');
  assert.equal(isManagedReviewDirName(makeReviewDirName('_release')), true);
  assert.equal(isManagedReviewDirName(makeReviewDirName('___')), true);
  assert.equal(isManagedReviewDirName(makeReviewDirName('._-weird')), true);

  const traversal = makeReviewDirName('../../etc/passwd');
  assert.equal(isManagedReviewDirName(traversal), true);
  assert.equal(traversal.includes('..'), false);
  assert.equal(traversal.includes('/'), false);

  const longName = makeReviewDirName('feat/' + 'a'.repeat(100));
  assert.equal(isManagedReviewDirName(longName), true);
  assert.equal(longName.length <= 60, true);

  const weird = makeReviewDirName('Feature/With Spaces@2026!');
  assert.equal(isManagedReviewDirName(weird), true);

  assert.equal(isManagedReviewDirName('review-pr-42'), true);
  assert.equal(isManagedReviewDirName('review-'), false);
  assert.equal(isManagedReviewDirName('review-../escape'), false);
  assert.equal(isManagedReviewDirName('review-a/b'), false);
  assert.equal(isManagedReviewDirName('main'), false);
});

test('isUnderManagedDir allows direct children and rejects outside, nested, or symlink-escaped paths', () => {
  const f = makeFixture();
  mkdirSync(f.worktreesRoot, { recursive: true });
  const direct = path.join(f.worktreesRoot, 'review-pr-1');
  const nested = path.join(f.worktreesRoot, 'a', 'b');
  const outside = path.join(f.root, 'elsewhere');
  mkdirSync(outside, { recursive: true });
  const escapedLink = path.join(f.worktreesRoot, 'review-escaped');
  symlinkSync(outside, escapedLink, process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(direct, { recursive: true });
  const internalAlias = path.join(f.worktreesRoot, 'review-alias');
  symlinkSync(direct, internalAlias, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(isUnderManagedDir(f.worktreesRoot, direct), true);
  assert.equal(isUnderManagedDir(f.worktreesRoot, nested), false);
  assert.equal(isUnderManagedDir(f.worktreesRoot, outside), false);
  assert.equal(isUnderManagedDir(f.worktreesRoot, f.worktreesRoot), false);
  assert.equal(isUnderManagedDir(f.worktreesRoot, escapedLink), false);
  assert.equal(isUnderManagedDir(f.worktreesRoot, internalAlias), false);
});

// --- Original 10 core tests (preserved) ---

test('rejects invalid arguments', () => {
  const f = makeFixture();
  for (const args of [
    [],
    ['fix/Bad'],
    ['wip/foo'],
    ['fix/'],
    ['fix/123'],
    ['fix/1abc'],
    ['feat'],
    ['feat/a', 'extra'],
    ['main'],
    ['--list', 'extra'],
    ['--readonly', 'extra'],
    ['--readonly', '--unknown'],
    ['--review'],
    ['--review', '--install'],
    ['--review', '--detach'],
    ['--review', 'a', 'b'],
    ['--remove'],
    ['--remove', 'a', 'b'],
    ['--remove', '-f'],
  ]) {
    const result = runScript(f, args);
    assert.equal(result.status, 1, `args ${JSON.stringify(args)} should fail`);
    assert.match(result.stderr, /用法/);
  }
});

test('creates a worktree from the latest origin/main without touching the dirty checkout', () => {
  const f = makeFixture();

  // Advance origin/main from the second clone.
  writeFileSync(path.join(f.other, 'new-main.txt'), 'from remote main\n');
  git(f.other, 'add', 'new-main.txt');
  git(f.other, 'commit', '-m', 'advance main');
  git(f.other, 'push', 'origin', 'main');
  const newBase = git(f.other, 'rev-parse', 'HEAD');

  // Put the developer checkout on another branch with an uncommitted change.
  git(f.repo, 'checkout', '-b', 'feat/local-work');
  writeFileSync(path.join(f.repo, 'README.md'), 'dirty local edit\n');

  const result = runScript(f, ['feat/worktree-flow']);
  assert.equal(result.status, 0, result.stderr);

  const target = path.join(f.worktreesRoot, 'feat-worktree-flow');
  assert.equal(existsSync(target), true);
  assert.match(
    result.stdout.replaceAll('\\', '/'),
    new RegExp(`worktree: .*ad-worktrees/feat-worktree-flow`),
  );
  assert.match(result.stdout, /branch: feat\/worktree-flow/);
  assert.equal(git(target, 'rev-parse', 'HEAD'), newBase);
  assert.equal(git(target, 'branch', '--show-current'), 'feat/worktree-flow');
  assert.equal(git(target, 'status', '--porcelain'), '');
  assert.equal(
    readFileSync(path.join(target, 'new-main.txt'), 'utf8').replaceAll('\r\n', '\n'),
    'from remote main\n',
  );

  // The original checkout is untouched.
  assert.equal(git(f.repo, 'branch', '--show-current'), 'feat/local-work');
  assert.equal(readFileSync(path.join(f.repo, 'README.md'), 'utf8'), 'dirty local edit\n');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), git(target, 'rev-parse', 'HEAD~1'));
});

test('refuses duplicate worktrees, existing branches and existing directories', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/worktree-flow']).status, 0);

  const duplicate = runScript(f, ['feat/worktree-flow']);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /已存在/);

  git(f.repo, 'branch', 'fix/taken');
  const branch = runScript(f, ['fix/taken']);
  assert.equal(branch.status, 1);
  assert.match(branch.stderr, /分支已存在/);

  mkdirSync(path.join(f.worktreesRoot, 'chore-dir-taken'), { recursive: true });
  const directory = runScript(f, ['chore/dir-taken']);
  assert.equal(directory.status, 1);
  assert.match(directory.stderr, /目录已存在/);

  // A branch that exists on the remote (not yet fetched locally) must be refused too.
  git(f.other, 'checkout', '-b', 'fix/remote-taken');
  writeFileSync(path.join(f.other, 'remote-branch.txt'), 'remote\n');
  git(f.other, 'add', 'remote-branch.txt');
  git(f.other, 'commit', '-m', 'remote branch');
  git(f.other, 'push', 'origin', 'fix/remote-taken');
  const remote = runScript(f, ['fix/remote-taken']);
  assert.equal(remote.status, 1);
  assert.match(remote.stderr, /origin 上已存在同名分支/);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'fix-remote-taken')), false);
});

test('refuses to nest a new worktree inside a linked worktree', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/outer']).status, 0);
  const outer = path.join(f.worktreesRoot, 'feat-outer');

  const nested = runScript(f, ['fix/nested'], { cwd: outer });
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /linked worktree/);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'fix-nested')), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/fix/nested').status,
    0,
  );
});

test('fails without side effects when fetching origin/main fails', () => {
  const f = makeFixture();
  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.root, 'missing.git'));

  const result = runScript(f, ['feat/offline']);
  assert.equal(result.status, 1);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'feat-offline')), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/offline').status,
    0,
  );
});

test('accepts every documented branch type', () => {
  for (const type of ['feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'chore', 'build', 'ci']) {
    assert.equal(TYPES.includes(type), true, `missing type ${type}`);
    assert.equal(parseBranch(`${type}/some-slug`)?.branch, `${type}/some-slug`);
  }
});

test('runs pnpm install with --frozen-lockfile and reports failures with the worktree path', () => {
  const f = makeFixture();
  writeFileSync(path.join(f.repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(f.repo, 'add', 'pnpm-lock.yaml');
  git(f.repo, 'commit', '-m', 'add lockfile');
  git(f.repo, 'push', 'origin', 'main');

  const ok = addFakePnpm(f, 0);
  const created = runScript(f, ['feat/install-ok'], {
    env: { ...ok.env, AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '0' },
  });
  assert.equal(created.status, 0, created.stderr);
  assert.match(readFileSync(ok.argsFile, 'utf8'), /install --frozen-lockfile/);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'feat-install-ok')), true);

  const failing = addFakePnpm(f, 1);
  const result = runScript(f, ['feat/install-fail'], {
    env: { ...failing.env, AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '0' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pnpm install 失败/);
  assert.match(result.stderr.replaceAll('\\', '/'), /ad-worktrees\/feat-install-fail/);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'feat-install-fail')), true);
});

test('removes only an explicitly named clean worktree whose branch is merged into origin/main', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/done']).status, 0);
  assert.equal(runScript(f, ['feat/keep']).status, 0);
  const target = path.join(f.worktreesRoot, 'feat-done');
  const keep = path.join(f.worktreesRoot, 'feat-keep');

  // Dirty worktree is refused and left intact.
  writeFileSync(path.join(target, 'untracked.txt'), 'wip\n');
  const dirty = runScript(f, ['--remove', 'feat/done']);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /未提交/);
  assert.equal(existsSync(target), true);

  // Committed but unmerged work is refused as well.
  rmSync(path.join(target, 'untracked.txt'));
  writeFileSync(path.join(target, 'feature.txt'), 'feature\n');
  git(target, 'add', 'feature.txt');
  git(target, 'commit', '-m', 'feature work');
  assert.equal(git(target, 'status', '--porcelain'), '');
  const unmerged = runScript(f, ['--remove', 'feat/done']);
  assert.equal(unmerged.status, 1);
  assert.match(unmerged.stderr, /未合并/);
  assert.equal(existsSync(target), true);

  // Once the commit lands on origin/main, the clean worktree and branch are removed.
  git(f.repo, 'push', 'origin', 'feat/done:main');
  const removed = runScript(f, ['--remove', 'feat/done']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(target), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/done').status,
    0,
  );
  assert.equal(existsSync(keep), true);

  // Names outside the managed branch format are rejected.
  const main = runScript(f, ['--remove', 'main']);
  assert.equal(main.status, 1);
  assert.match(main.stderr, /用法/);
});

test('refuses to remove a registered worktree outside the managed ad-worktrees directory', () => {
  const f = makeFixture();
  const outside = path.join(f.root, 'elsewhere');
  git(f.repo, 'worktree', 'add', '--no-track', '-b', 'feat/outside', outside, 'origin/main');

  const result = runScript(f, ['--remove', 'feat/outside']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不是本脚本管理位置下已注册的 worktree/);
  assert.equal(existsSync(outside), true);
  assert.equal(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/outside').status,
    0,
  );
});

test('--remove preserves a clean merged worktree when fetching origin/main fails', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/keep-on-fetch-fail']).status, 0);
  const target = path.join(f.worktreesRoot, 'feat-keep-on-fetch-fail');
  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.root, 'missing.git'));

  const result = runScript(f, ['--remove', 'feat/keep-on-fetch-fail']);
  assert.equal(result.status, 1);
  assert.equal(existsSync(target), true);
  assert.equal(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/keep-on-fetch-fail').status,
    0,
  );
});

// --- Multi-remote topology tests ---

test('prefers upstream over origin when both exist and checks both remotes for branch conflicts', () => {
  const f = makeFixture({ withUpstream: true });

  // Advance upstream/main while leaving origin/main behind.
  writeFileSync(path.join(f.upstreamClone, 'upstream-only.txt'), 'from upstream\n');
  git(f.upstreamClone, 'add', 'upstream-only.txt');
  git(f.upstreamClone, 'commit', '-m', 'upstream advance');
  git(f.upstreamClone, 'push', 'origin', 'main');
  const upstreamHead = git(f.upstreamClone, 'rev-parse', 'HEAD');

  // Create worktree should base on upstream/main, not stale origin/main.
  const created = runScript(f, ['feat/from-upstream']);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /base: upstream\/main @/);
  const target = path.join(f.worktreesRoot, 'feat-from-upstream');
  assert.equal(git(target, 'rev-parse', 'HEAD'), upstreamHead);
  assert.equal(existsSync(path.join(target, 'upstream-only.txt')), true);

  // Branch collision on fork origin must still be caught even when baseRemote is upstream.
  git(f.other, 'checkout', '-b', 'fix/on-fork');
  writeFileSync(path.join(f.other, 'fork.txt'), 'fork\n');
  git(f.other, 'add', 'fork.txt');
  git(f.other, 'commit', '-m', 'fork branch');
  git(f.other, 'push', 'origin', 'fix/on-fork');

  const forkCollision = runScript(f, ['fix/on-fork']);
  assert.equal(forkCollision.status, 1);
  assert.match(forkCollision.stderr, /origin 上已存在同名分支/);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'fix-on-fork')), false);

  // Verify --readonly also aligns with upstream/main.
  git(f.repo, 'checkout', '-b', 'feat/local-dirty');
  const ro = runScript(f, ['--readonly']);
  assert.equal(ro.status, 0, ro.stderr);
  assert.match(ro.stdout, /ref: upstream\/main/);
  assert.equal(
    git(path.join(f.worktreesRoot, READONLY_DIRNAME), 'rev-parse', 'HEAD'),
    upstreamHead,
  );

  // Verify --remove checks upstream/main even when origin/main is stale.
  writeFileSync(path.join(target, 'up-work.txt'), 'done\n');
  git(target, 'add', 'up-work.txt');
  git(target, 'commit', '-m', 'done on upstream');
  git(f.repo, 'push', 'upstream', 'feat/from-upstream:main');
  const removed = runScript(f, ['--remove', 'feat/from-upstream']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(target), false);
});

test('fails clearly when neither upstream nor origin remote exists', () => {
  const f = makeFixture();
  git(f.repo, 'remote', 'remove', 'origin');

  for (const args of [['feat/no-remote'], ['--readonly'], ['--review', 'main']]) {
    const res = runScript(f, args);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /找不到可用的基线 remote/);
  }
});

// --- --readonly tests ---

test('--readonly fast-forwards clean main clone in place without creating _readonly-main', () => {
  const f = makeFixture();

  // Advance origin/main from another clone.
  writeFileSync(path.join(f.other, 'upstream.txt'), 'v2\n');
  git(f.other, 'add', 'upstream.txt');
  git(f.other, 'commit', '-m', 'v2');
  git(f.other, 'push', 'origin', 'main');
  const latestMain = git(f.other, 'rev-parse', 'HEAD');

  // Main clone is on clean, fast-forwardable main.
  assert.equal(git(f.repo, 'branch', '--show-current'), 'main');
  const res = runScript(f, ['--readonly']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /mode: main-clone \(ff-only\)/);
  assert.match(res.stdout, /ref: origin\/main/);
  assert.match(res.stdout, new RegExp(latestMain));
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), latestMain);
  assert.equal(existsSync(path.join(f.worktreesRoot, READONLY_DIRNAME)), false);

  // Running again when already up to date still uses main clone with zero new worktree.
  const again = runScript(f, ['--readonly']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /mode: main-clone \(ff-only\)/);
  assert.equal(existsSync(path.join(f.worktreesRoot, READONLY_DIRNAME)), false);

  // Main-clone path skips install by default and honors --install when requested.
  writeFileSync(path.join(f.other, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(f.other, 'add', 'pnpm-lock.yaml');
  git(f.other, 'commit', '-m', 'add lockfile');
  git(f.other, 'push', 'origin', 'main');
  const fake = addFakePnpm(f, 0);
  const noInst = runScript(f, ['--readonly'], {
    env: { ...fake.env, AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '0' },
  });
  assert.equal(noInst.status, 0, noInst.stderr);
  assert.equal(existsSync(fake.argsFile), false);

  const withInst = runScript(f, ['--readonly', '--install'], { env: fake.env });
  assert.equal(withInst.status, 0, withInst.stderr);
  assert.match(readFileSync(fake.argsFile, 'utf8'), /install --frozen-lockfile/);
  assert.equal(existsSync(path.join(f.worktreesRoot, READONLY_DIRNAME)), false);
});

test('--readonly falls back to _readonly-main when main clone is on another branch, dirty, or diverged', () => {
  // Case 1: main clone on another branch
  const f1 = makeFixture();
  writeFileSync(path.join(f1.other, 'v2.txt'), 'v2\n');
  git(f1.other, 'add', 'v2.txt');
  git(f1.other, 'commit', '-m', 'v2');
  git(f1.other, 'push', 'origin', 'main');
  const v2 = git(f1.other, 'rev-parse', 'HEAD');

  git(f1.repo, 'checkout', '-b', 'feat/ui-refactor');
  writeFileSync(path.join(f1.repo, 'README.md'), 'dirty\n');

  const r1 = runScript(f1, ['--readonly']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /mode: readonly-mirror \(detached\)/);
  const mirror1 = path.join(f1.worktreesRoot, READONLY_DIRNAME);
  assert.equal(existsSync(mirror1), true);
  assert.equal(git(mirror1, 'rev-parse', 'HEAD'), v2);
  assert.equal(git(mirror1, 'branch', '--show-current'), '');
  // Main clone completely untouched.
  assert.equal(git(f1.repo, 'branch', '--show-current'), 'feat/ui-refactor');
  assert.equal(readFileSync(path.join(f1.repo, 'README.md'), 'utf8'), 'dirty\n');

  // Advance origin/main again -> _readonly-main cleanly updates in place.
  writeFileSync(path.join(f1.other, 'v3.txt'), 'v3\n');
  git(f1.other, 'add', 'v3.txt');
  git(f1.other, 'commit', '-m', 'v3');
  git(f1.other, 'push', 'origin', 'main');
  const v3 = git(f1.other, 'rev-parse', 'HEAD');

  const r1Update = runScript(f1, ['--readonly']);
  assert.equal(r1Update.status, 0, r1Update.stderr);
  assert.equal(git(mirror1, 'rev-parse', 'HEAD'), v3);

  // Case 2: main clone is on `main` but dirty
  const f2 = makeFixture();
  const base2 = git(f2.repo, 'rev-parse', 'HEAD');
  writeFileSync(path.join(f2.other, 'v2.txt'), 'v2\n');
  git(f2.other, 'add', 'v2.txt');
  git(f2.other, 'commit', '-m', 'v2');
  git(f2.other, 'push', 'origin', 'main');
  const v2b = git(f2.other, 'rev-parse', 'HEAD');
  writeFileSync(path.join(f2.repo, 'README.md'), 'dirty main\n');

  const r2 = runScript(f2, ['--readonly']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /mode: readonly-mirror \(detached\)/);
  assert.equal(git(f2.repo, 'rev-parse', 'HEAD'), base2);
  assert.equal(readFileSync(path.join(f2.repo, 'README.md'), 'utf8'), 'dirty main\n');
  assert.equal(git(path.join(f2.worktreesRoot, READONLY_DIRNAME), 'rev-parse', 'HEAD'), v2b);

  // Case 3: main clone is on clean `main` but has local unpushed commit (diverged, cannot ff-only)
  const f3 = makeFixture();
  writeFileSync(path.join(f3.repo, 'local-only.txt'), 'local\n');
  git(f3.repo, 'add', 'local-only.txt');
  git(f3.repo, 'commit', '-m', 'local ahead');
  const localAhead = git(f3.repo, 'rev-parse', 'HEAD');
  const remoteMain3 = git(f3.other, 'rev-parse', 'HEAD');

  const r3 = runScript(f3, ['--readonly']);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /mode: readonly-mirror \(detached\)/);
  assert.match(r3.stdout, /无法 --ff-only 快进/);
  assert.equal(git(f3.repo, 'rev-parse', 'HEAD'), localAhead);
  assert.equal(
    git(path.join(f3.worktreesRoot, READONLY_DIRNAME), 'rev-parse', 'HEAD'),
    remoteMain3,
  );
});

test('--readonly protects dirty mirror, skips install by default, honors --install, and works from linked worktree', () => {
  const f = makeFixture();
  writeFileSync(path.join(f.repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(f.repo, 'add', 'pnpm-lock.yaml');
  git(f.repo, 'commit', '-m', 'lockfile');
  git(f.repo, 'push', 'origin', 'main');

  // Create a linked worktree and switch main clone to another branch.
  assert.equal(runScript(f, ['feat/linked-ctx']).status, 0);
  const linked = path.join(f.worktreesRoot, 'feat-linked-ctx');
  git(f.repo, 'checkout', '-b', 'feat/other-main');

  // Default --readonly skips pnpm install even if SKIP_INSTALL=0, and works from inside linked worktree.
  const fake = addFakePnpm(f, 0);
  const noInstall = runScript(f, ['--readonly'], {
    cwd: linked,
    env: { ...fake.env, AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '0' },
  });
  assert.equal(noInstall.status, 0, noInstall.stderr);
  assert.equal(existsSync(fake.argsFile), false);

  // --readonly --install runs pnpm install --frozen-lockfile.
  const withInstall = runScript(f, ['--readonly', '--install'], {
    cwd: linked,
    env: fake.env,
  });
  assert.equal(withInstall.status, 0, withInstall.stderr);
  assert.match(readFileSync(fake.argsFile, 'utf8'), /install --frozen-lockfile/);

  // Dirty _readonly-main refuses overwrite.
  const mirror = path.join(f.worktreesRoot, READONLY_DIRNAME);
  writeFileSync(path.join(mirror, 'dirty.txt'), 'oops\n');
  const dirtyRes = runScript(f, ['--readonly']);
  assert.equal(dirtyRes.status, 1);
  assert.match(dirtyRes.stderr, /拒绝覆盖/);
  rmSync(path.join(mirror, 'dirty.txt'));

  // Named branch checked out in _readonly-main refuses overwrite.
  git(mirror, 'checkout', '-b', 'temp/accidental');
  const namedRes = runScript(f, ['--readonly']);
  assert.equal(namedRes.status, 1);
  assert.match(namedRes.stderr, /非 detached HEAD/);
  git(mirror, 'checkout', '--detach', 'HEAD');
  git(f.repo, 'branch', '-D', 'temp/accidental');

  // Fetch failure reports available local snapshot SHA and leaves mirror intact.
  const mirrorHead = git(mirror, 'rev-parse', '--short', 'HEAD');
  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.root, 'missing.git'));
  const offline = runScript(f, ['--readonly']);
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /基于本地快照/);
  assert.match(offline.stderr, new RegExp(mirrorHead));
});

// --- --review tests ---

test('--review fetches PR refs, updates on new push, and validates GitHub PR URL repo match', () => {
  const f = makeFixture();

  // Simulate PR #42 commit 1 on remote as refs/pull/42/head.
  git(f.other, 'checkout', '-b', 'pr-branch');
  writeFileSync(path.join(f.other, 'pr.txt'), 'pr v1\n');
  git(f.other, 'add', 'pr.txt');
  git(f.other, 'commit', '-m', 'pr commit 1');
  const prV1 = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'push', 'origin', 'HEAD:refs/pull/42/head');

  const first = runScript(f, ['--review', '#42']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /mode: review \(detached\)/);
  assert.match(first.stdout, /PR #42/);
  const reviewDir = path.join(f.worktreesRoot, 'review-pr-42');
  assert.equal(existsSync(reviewDir), true);
  assert.equal(git(reviewDir, 'rev-parse', 'HEAD'), prV1);
  assert.equal(git(reviewDir, 'branch', '--show-current'), '');

  // Push commit 2 to PR #42 and re-review via pr/42 -> updates in place.
  writeFileSync(path.join(f.other, 'pr.txt'), 'pr v2\n');
  git(f.other, 'add', 'pr.txt');
  git(f.other, 'commit', '-m', 'pr commit 2');
  const prV2 = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'push', '-f', 'origin', 'HEAD:refs/pull/42/head');

  const updated = runScript(f, ['--review', 'pr/42']);
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(git(reviewDir, 'rev-parse', 'HEAD'), prV2);

  // Dirty review worktree refuses overwrite.
  writeFileSync(path.join(reviewDir, 'note.tmp'), 'dirty\n');
  const dirty = runScript(f, ['--review', 'pr:42']);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /拒绝覆盖/);
  rmSync(path.join(reviewDir, 'note.tmp'));

  // GitHub PR URL works against local remote and rejects mismatched GitHub remote.
  const byUrl = runScript(f, ['--review', 'https://github.com/acme/demo/pull/42/files']);
  assert.equal(byUrl.status, 0, byUrl.stderr);
  assert.equal(git(reviewDir, 'rev-parse', 'HEAD'), prV2);

  git(f.repo, 'remote', 'set-url', 'origin', 'https://github.com/someone/other-repo.git');
  const mismatch = runScript(f, ['--review', 'https://github.com/acme/demo/pull/42']);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /不匹配/);
});

test('--review handles remote branches, local-only branches, pinned tags/commits, install flag, and traversal rejection', () => {
  const f = makeFixture();
  const initialSha = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'tag', 'v0.1.0', initialSha);

  writeFileSync(path.join(f.repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(f.repo, 'add', 'pnpm-lock.yaml');
  git(f.repo, 'commit', '-m', 'add lockfile');
  git(f.repo, 'push', 'origin', 'main');

  // Remote feature branch + diverged local branch of the same name.
  git(f.other, 'pull', '--ff-only', 'origin', 'main');
  git(f.other, 'checkout', '-b', 'feat/demo');
  writeFileSync(path.join(f.other, 'demo.txt'), 'remote demo\n');
  git(f.other, 'add', 'demo.txt');
  git(f.other, 'commit', '-m', 'remote demo');
  const remoteDemoSha = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'push', 'origin', 'feat/demo');

  git(f.repo, 'branch', 'feat/demo', initialSha);

  // Explicit remote branch origin/feat/demo.
  const explicit = runScript(f, ['--review', 'origin/feat/demo']);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(
    git(path.join(f.worktreesRoot, 'review-origin-feat-demo'), 'rev-parse', 'HEAD'),
    remoteDemoSha,
  );

  // Bare branch name prefers remote and warns about diverged local branch.
  const bare = runScript(f, ['--review', 'feat/demo']);
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /ref: origin\/feat\/demo/);
  assert.match(bare.stdout, /本地分支 feat\/demo .* 与远端 origin\/feat\/demo .* 不同/);
  assert.equal(
    git(path.join(f.worktreesRoot, 'review-feat-demo'), 'rev-parse', 'HEAD'),
    remoteDemoSha,
  );

  // Local-only branch falls back cleanly with local:<branch>.
  git(f.repo, 'checkout', '-b', 'feat/local-only');
  writeFileSync(path.join(f.repo, 'local.txt'), 'only here\n');
  git(f.repo, 'add', 'local.txt');
  git(f.repo, 'commit', '-m', 'local only');
  const localOnlySha = git(f.repo, 'rev-parse', 'HEAD');

  const localRes = runScript(f, ['--review', 'feat/local-only']);
  assert.equal(localRes.status, 0, localRes.stderr);
  assert.match(localRes.stdout, /ref: local:feat\/local-only/);
  assert.equal(
    git(path.join(f.worktreesRoot, 'review-feat-local-only'), 'rev-parse', 'HEAD'),
    localOnlySha,
  );

  // Pinned historical tag & commit SHA stay at the exact requested commit (even if remote moves or is offline).
  const savedOrigin = git(f.repo, 'remote', 'get-url', 'origin');
  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.root, 'offline.git'));

  const tagRes = runScript(f, ['--review', 'v0.1.0']);
  assert.equal(tagRes.status, 0, tagRes.stderr);
  assert.match(tagRes.stdout, /ref: tag:v0\.1\.0/);
  assert.equal(git(path.join(f.worktreesRoot, 'review-v0.1.0'), 'rev-parse', 'HEAD'), initialSha);

  const shaRes = runScript(f, ['--review', initialSha.slice(0, 7)]);
  assert.equal(shaRes.status, 0, shaRes.stderr);
  assert.match(shaRes.stdout, /ref: commit:/);
  assert.equal(
    git(path.join(f.worktreesRoot, `review-${initialSha.slice(0, 7)}`), 'rev-parse', 'HEAD'),
    initialSha,
  );

  git(f.repo, 'remote', 'set-url', 'origin', savedOrigin);

  // Default skips install; --install runs pnpm install --frozen-lockfile (also works from linked worktree).
  assert.equal(runScript(f, ['feat/review-caller']).status, 0);
  const callerWt = path.join(f.worktreesRoot, 'feat-review-caller');
  const fake = addFakePnpm(f, 0);
  const skipInstall = runScript(f, ['--review', 'origin/main'], {
    cwd: callerWt,
    env: { ...fake.env, AGENT_DELEGATE_WORKTREE_SKIP_INSTALL: '0' },
  });
  assert.equal(skipInstall.status, 0, skipInstall.stderr);
  assert.equal(existsSync(fake.argsFile), false);

  const withInstall = runScript(f, ['--review', '--install', 'origin/main'], {
    cwd: callerWt,
    env: fake.env,
  });
  assert.equal(withInstall.status, 0, withInstall.stderr);
  assert.match(readFileSync(fake.argsFile, 'utf8'), /install --frozen-lockfile/);

  // Remote-only annotated tag & remote-only commit SHA are fetched and pinned.
  git(f.other, 'checkout', 'main');
  git(f.other, 'checkout', '-b', 'feat/remote-sha-holder');
  writeFileSync(path.join(f.other, 'remote-sha.txt'), 'remote sha\n');
  git(f.other, 'add', 'remote-sha.txt');
  git(f.other, 'commit', '-m', 'remote sha commit');
  const remoteOnlySha = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'tag', '-a', 'v0.2.0', '-m', 'annotated release', remoteOnlySha);
  git(f.other, 'push', 'origin', 'feat/remote-sha-holder', 'v0.2.0');

  const remoteTagRes = runScript(f, ['--review', 'v0.2.0']);
  assert.equal(remoteTagRes.status, 0, remoteTagRes.stderr);
  assert.match(remoteTagRes.stdout, /ref: tag:v0\.2\.0/);
  assert.equal(
    git(path.join(f.worktreesRoot, 'review-v0.2.0'), 'rev-parse', 'HEAD'),
    remoteOnlySha,
  );

  // Create a second commit only on remote (not yet locally present) and fetch by full SHA.
  writeFileSync(path.join(f.other, 'remote-sha-2.txt'), 'remote sha 2\n');
  git(f.other, 'add', 'remote-sha-2.txt');
  git(f.other, 'commit', '-m', 'remote sha commit 2');
  const remoteOnlySha2 = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'push', 'origin', 'feat/remote-sha-holder');
  assert.notEqual(tryGit(f.repo, 'cat-file', '-e', `${remoteOnlySha2}^{commit}`).status, 0);

  const remoteShaRes = runScript(f, ['--review', remoteOnlySha2]);
  assert.equal(remoteShaRes.status, 0, remoteShaRes.stderr);
  assert.match(remoteShaRes.stdout, /ref: commit:/);
  assert.equal(
    git(path.join(f.worktreesRoot, `review-${remoteOnlySha2.slice(0, 7)}`), 'rev-parse', 'HEAD'),
    remoteOnlySha2,
  );

  // Rejects path traversal and malformed targets.
  for (const bad of ['../../etc/passwd', '../secret', 'main..HEAD', 'a\\b', 'has space']) {
    const res = runScript(f, ['--review', bad]);
    assert.equal(res.status, 1, `bad target ${bad} should fail`);
    assert.match(res.stderr, /非法的审查目标/);
  }
});

// --- Enhanced --remove tests ---

test('--remove cleans clean detached _readonly-main and review-* worktrees and refuses dirty or unsafe ones', () => {
  const f = makeFixture();
  git(f.repo, 'checkout', '-b', 'feat/work');

  assert.equal(runScript(f, ['--readonly']).status, 0);
  assert.equal(runScript(f, ['--review', 'origin/main']).status, 0);
  const mirror = path.join(f.worktreesRoot, READONLY_DIRNAME);
  const review = path.join(f.worktreesRoot, 'review-origin-main');
  assert.equal(existsSync(mirror), true);
  assert.equal(existsSync(review), true);

  // Dirty detached review worktree is refused.
  writeFileSync(path.join(review, 'dirty.txt'), 'dirty\n');
  const dirty = runScript(f, ['--remove', 'review-origin-main']);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /未提交/);
  assert.equal(existsSync(review), true);
  rmSync(path.join(review, 'dirty.txt'));

  // Clean detached review worktree is removed.
  const removedReview = runScript(f, ['--remove', 'review-origin-main']);
  assert.equal(removedReview.status, 0, removedReview.stderr);
  assert.equal(existsSync(review), false);

  // Clean detached _readonly-main is removed.
  const removedMirror = runScript(f, ['--remove', READONLY_DIRNAME]);
  assert.equal(removedMirror.status, 0, removedMirror.stderr);
  assert.equal(existsSync(mirror), false);

  // Traversal / invalid names are rejected.
  for (const bad of ['../agent-delegate', 'review-../x', 'review-', 'agent-delegate']) {
    const res = runScript(f, ['--remove', bad]);
    assert.equal(res.status, 1);
  }
});

test('--remove supports rebase/cherry-pick merge (Tier 2) and pure git squash merge (Tier 3a)', () => {
  const f = makeFixture();

  // Advance origin/main first so feature commits won't be ancestors after rebase/squash.
  assert.equal(runScript(f, ['feat/rebased']).status, 0);
  assert.equal(runScript(f, ['feat/squashed']).status, 0);
  const rebasedDir = path.join(f.worktreesRoot, 'feat-rebased');
  const squashedDir = path.join(f.worktreesRoot, 'feat-squashed');

  writeFileSync(path.join(f.other, 'other-change.txt'), 'main moved\n');
  git(f.other, 'add', 'other-change.txt');
  git(f.other, 'commit', '-m', 'main moved');
  git(f.other, 'push', 'origin', 'main');

  // 1) Rebase / cherry-pick branch: two commits cherry-picked onto main.
  writeFileSync(path.join(rebasedDir, 'r1.txt'), 'r1\n');
  git(rebasedDir, 'add', 'r1.txt');
  git(rebasedDir, 'commit', '-m', 'r1');
  const r1 = git(rebasedDir, 'rev-parse', 'HEAD');
  writeFileSync(path.join(rebasedDir, 'r2.txt'), 'r2\n');
  git(rebasedDir, 'add', 'r2.txt');
  git(rebasedDir, 'commit', '-m', 'r2');
  const r2 = git(rebasedDir, 'rev-parse', 'HEAD');

  git(f.other, 'fetch', 'origin');
  git(f.other, 'fetch', f.repo, 'feat/rebased');
  git(f.other, 'cherry-pick', r1, r2);
  git(f.other, 'push', 'origin', 'main');

  // Confirm Tier 1 ancestor check is false, yet --remove succeeds via Tier 2.
  git(f.repo, 'fetch', 'origin', 'main');
  assert.notEqual(
    tryGit(f.repo, 'merge-base', '--is-ancestor', 'refs/heads/feat/rebased', 'origin/main').status,
    0,
  );
  const removedRebased = runScript(f, ['--remove', 'feat/rebased']);
  assert.equal(removedRebased.status, 0, removedRebased.stderr);
  assert.match(removedRebased.stdout, /rebase\/cherry-pick/);
  assert.equal(existsSync(rebasedDir), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/rebased').status,
    0,
  );

  // 2) Pure Git Squash merge: two commits squashed into one commit on main.
  writeFileSync(path.join(squashedDir, 's1.txt'), 's1\n');
  git(squashedDir, 'add', 's1.txt');
  git(squashedDir, 'commit', '-m', 's1');
  writeFileSync(path.join(squashedDir, 's2.txt'), 's2\n');
  git(squashedDir, 'add', 's2.txt');
  git(squashedDir, 'commit', '-m', 's2');

  git(f.other, 'fetch', f.repo, 'feat/squashed');
  git(f.other, 'merge', '--squash', 'FETCH_HEAD');
  git(f.other, 'commit', '-m', 'feat: squashed (#10)');
  git(f.other, 'push', 'origin', 'main');

  git(f.repo, 'fetch', 'origin', 'main');
  assert.notEqual(
    tryGit(f.repo, 'merge-base', '--is-ancestor', 'refs/heads/feat/squashed', 'origin/main').status,
    0,
  );
  const removedSquashed = runScript(f, ['--remove', 'feat/squashed']);
  assert.equal(removedSquashed.status, 0, removedSquashed.stderr);
  assert.match(removedSquashed.stdout, /squash/);
  assert.equal(existsSync(squashedDir), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/squashed').status,
    0,
  );
});

test('--remove supports conflict-resolved squash merge via gh (Tier 3b) and refuses extra local commits', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/conflict-squash']).status, 0);
  const branchDir = path.join(f.worktreesRoot, 'feat-conflict-squash');

  // Edit README.md differently on main and on the feature branch to simulate conflict resolution on squash.
  writeFileSync(path.join(f.other, 'README.md'), 'main edit\n');
  git(f.other, 'add', 'README.md');
  git(f.other, 'commit', '-m', 'main edit');
  git(f.other, 'push', 'origin', 'main');

  writeFileSync(path.join(branchDir, 'README.md'), 'feature edit\n');
  git(branchDir, 'add', 'README.md');
  git(branchDir, 'commit', '-m', 'feature edit');
  const prHeadSha = git(branchDir, 'rev-parse', 'HEAD');

  // Squash merge on main with manual conflict resolution (different patch-id from branch!).
  writeFileSync(path.join(f.other, 'README.md'), 'main edit + feature edit resolved\n');
  git(f.other, 'add', 'README.md');
  git(f.other, 'commit', '-m', 'squash merge with conflict resolution');
  git(f.other, 'push', 'origin', 'main');

  // Without gh, Tiers 1..3a cannot prove merge -> refused safely.
  const withoutGh = runScript(f, ['--remove', 'feat/conflict-squash']);
  assert.equal(withoutGh.status, 1);
  assert.match(withoutGh.stderr, /未合并/);
  assert.equal(existsSync(branchDir), true);

  // Add an extra local commit NOT in the merged PR -> even with gh, MUST refuse!
  writeFileSync(path.join(branchDir, 'extra.txt'), 'unpushed extra work\n');
  git(branchDir, 'add', 'extra.txt');
  git(branchDir, 'commit', '-m', 'extra local commit');

  const fakeGh = addFakeGh(f, {
    stdout: JSON.stringify([
      {
        number: 77,
        state: 'MERGED',
        headRefName: 'feat/conflict-squash',
        headRefOid: prHeadSha,
        baseRefName: 'main',
      },
    ]),
  });

  const withExtra = runScript(f, ['--remove', 'feat/conflict-squash'], { env: fakeGh.env });
  assert.equal(withExtra.status, 1);
  assert.match(withExtra.stderr, /不在已合并 PR #77 中的额外提交/);
  assert.equal(existsSync(branchDir), true);

  // Reset local branch back to prHeadSha -> now all local commits are in PR #77 -> succeeds!
  git(branchDir, 'reset', '--hard', prHeadSha);

  // First verify a PR merged into a non-main branch is NOT accepted.
  const wrongBaseGh = addFakeGh(f, {
    stdout: JSON.stringify([
      {
        number: 78,
        state: 'MERGED',
        headRefName: 'feat/conflict-squash',
        headRefOid: prHeadSha,
        baseRefName: 'release-1',
      },
    ]),
  });
  const wrongBase = runScript(f, ['--remove', 'feat/conflict-squash'], { env: wrongBaseGh.env });
  assert.equal(wrongBase.status, 1);

  // Failing gh or invalid JSON must fail closed (refuse removal safely).
  const badJsonGh = addFakeGh(f, { stdout: 'not-json', exitCode: 0 });
  assert.equal(
    runScript(f, ['--remove', 'feat/conflict-squash'], { env: badJsonGh.env }).status,
    1,
  );
  const failingGh = addFakeGh(f, { stdout: '', exitCode: 1 });
  assert.equal(
    runScript(f, ['--remove', 'feat/conflict-squash'], { env: failingGh.env }).status,
    1,
  );

  // Now with merged PR into main -> succeeds!
  const okGh = addFakeGh(f, {
    stdout: JSON.stringify([
      {
        number: 77,
        state: 'MERGED',
        headRefName: 'feat/conflict-squash',
        headRefOid: prHeadSha,
        baseRefName: 'main',
      },
    ]),
  });
  const removed = runScript(f, ['--remove', 'feat/conflict-squash'], { env: okGh.env });
  assert.equal(removed.status, 0, removed.stderr);
  assert.match(removed.stdout, /gh-pr#77/);
  assert.equal(existsSync(branchDir), false);
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/conflict-squash').status,
    0,
  );
});

// --- --list role classification tests ---

test('--list outputs role tags for main-clone, readonly-mirror, review, dev, and other worktrees', () => {
  const f = makeFixture();
  git(f.repo, 'checkout', '-b', 'feat/main-dirty');

  assert.equal(runScript(f, ['--readonly']).status, 0);
  assert.equal(runScript(f, ['--review', 'origin/main']).status, 0);
  assert.equal(runScript(f, ['feat/dev-one']).status, 0);
  const extraOutside = path.join(f.root, 'outside-wt');
  git(f.repo, 'worktree', 'add', '--detach', extraOutside, 'origin/main');

  const res = runScript(f, ['--list']);
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split('\t'));

  assert.equal(lines.length, 5);
  assert.equal(lines[0][1], '[main-clone]');
  assert.ok(
    lines.some(
      (cols) =>
        cols[0].endsWith(`/${READONLY_DIRNAME}`) &&
        cols[1] === '[readonly-mirror]' &&
        cols[2] === '(detached)',
    ),
  );
  assert.ok(
    lines.some(
      (cols) =>
        cols[0].endsWith('/review-origin-main') &&
        cols[1] === '[review]' &&
        cols[2] === '(detached)',
    ),
  );
  assert.ok(
    lines.some(
      (cols) =>
        cols[0].endsWith('/feat-dev-one') &&
        cols[1] === '[dev]' &&
        cols[2] === 'refs/heads/feat/dev-one',
    ),
  );
  assert.ok(lines.some((cols) => cols[0].endsWith('/outside-wt') && cols[1] === '[other]'));
  for (const cols of lines) {
    assert.equal(cols.length, 4, `expected 4 tab columns in ${JSON.stringify(cols)}`);
    assert.match(cols[3], /^[0-9a-f]{7}$/);
  }
});

// --- Hardening & edge-case regression tests ---

test('allows creating dev worktrees from _readonly-main, review-*, or another repo linked worktree', () => {
  const f = makeFixture();
  git(f.repo, 'checkout', '-b', 'feat/main-busy');
  assert.equal(runScript(f, ['--readonly']).status, 0);
  assert.equal(runScript(f, ['--review', 'origin/main']).status, 0);

  const roDir = path.join(f.worktreesRoot, READONLY_DIRNAME);
  const rvDir = path.join(f.worktreesRoot, 'review-origin-main');

  const fromRo = runScript(f, ['feat/from-readonly'], { cwd: roDir });
  assert.equal(fromRo.status, 0, fromRo.stderr);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'feat-from-readonly')), true);

  const fromRv = runScript(f, ['fix/from-review'], { cwd: rvDir });
  assert.equal(fromRv.status, 0, fromRv.stderr);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'fix-from-review')), true);

  // A linked worktree belonging to an unrelated repository must not block creating a worktree here.
  const otherRepo = path.join(f.root, 'unrelated-repo');
  command(f.root, 'git', ['init', '-b', 'main', otherRepo]);
  git(otherRepo, 'config', 'user.email', 'test@example.com');
  git(otherRepo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(otherRepo, 'x.txt'), 'x\n');
  git(otherRepo, 'add', 'x.txt');
  git(otherRepo, 'commit', '-m', 'init');
  const otherWt = path.join(f.root, 'unrelated-wt');
  git(otherRepo, 'worktree', 'add', '-b', 'other-branch', otherWt);

  const fromOtherRepo = runScript(f, ['chore/from-other-repo'], { cwd: otherWt });
  assert.equal(fromOtherRepo.status, 0, fromOtherRepo.stderr);
  assert.equal(existsSync(path.join(f.worktreesRoot, 'chore-from-other-repo')), true);
});

test('protects untracked files even when status.showUntrackedFiles=no, guards cwd self-removal, symlink aliases, and prunable dirs', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/untracked-guard']).status, 0);
  const devDir = path.join(f.worktreesRoot, 'feat-untracked-guard');
  git(devDir, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(path.join(devDir, 'untracked-secret.txt'), 'keep me\n');

  // Even with status.showUntrackedFiles=no, --remove MUST detect untracked files and refuse.
  const untrackedRefused = runScript(f, ['--remove', 'feat/untracked-guard']);
  assert.equal(untrackedRefused.status, 1);
  assert.match(untrackedRefused.stderr, /未跟踪文件/);
  assert.equal(existsSync(path.join(devDir, 'untracked-secret.txt')), true);
  rmSync(path.join(devDir, 'untracked-secret.txt'));

  // Calling --remove while cwd is inside the target worktree must refuse BEFORE unregistering.
  const selfRemoveDev = runScript(f, ['--remove', 'feat/untracked-guard'], { cwd: devDir });
  assert.equal(selfRemoveDev.status, 1);
  assert.match(selfRemoveDev.stderr, /当前工作目录位于待删除的 worktree 内/);
  assert.equal(existsSync(devDir), true);

  // Same self-removal guard for detached review worktrees + symlink alias guard.
  assert.equal(runScript(f, ['--review', 'origin/main']).status, 0);
  const rvDir = path.join(f.worktreesRoot, 'review-origin-main');
  const selfRemoveRv = runScript(f, ['--remove', 'review-origin-main'], { cwd: rvDir });
  assert.equal(selfRemoveRv.status, 1);
  assert.match(selfRemoveRv.stderr, /当前工作目录位于待删除的 worktree 内/);
  assert.equal(existsSync(rvDir), true);

  const aliasRv = path.join(f.worktreesRoot, 'review-alias');
  symlinkSync(rvDir, aliasRv, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasRemove = runScript(f, ['--remove', 'review-alias']);
  assert.equal(aliasRemove.status, 1);
  assert.match(aliasRemove.stderr, /符号链接/);
  assert.equal(existsSync(rvDir), true);
  rmSync(aliasRv, { recursive: true, force: true });

  // Prunable worktree replaced with a plain non-git directory reports clean prunable refusal.
  git(f.repo, 'checkout', '-b', 'feat/busy');
  assert.equal(runScript(f, ['--readonly']).status, 0);
  const roDir = path.join(f.worktreesRoot, READONLY_DIRNAME);
  rmSync(roDir, { recursive: true, force: true });
  mkdirSync(roDir, { recursive: true });

  const prunableRo = runScript(f, ['--readonly']);
  assert.equal(prunableRo.status, 1);
  assert.match(prunableRo.stderr, /prunable/);
  const prunableRm = runScript(f, ['--remove', READONLY_DIRNAME]);
  assert.equal(prunableRm.status, 1);
  assert.match(prunableRm.stderr, /prunable/);
});

test('--review handles underscore-prefixed refs, non-mutating remote tag fetches, offline PR snapshots, and direct 40-char SHA errors', () => {
  const f = makeFixture();
  const c0 = git(f.repo, 'rev-parse', 'HEAD');

  // 1) Underscore-prefixed tag produces a valid managed review directory name.
  git(f.repo, 'tag', '_release', c0);
  const underRes = runScript(f, ['--review', '_release']);
  assert.equal(underRes.status, 0, underRes.stderr);
  assert.match(underRes.stdout, /ref: tag:_release/);

  // 2) Remote tag fetch uses FETCH_HEAD (--no-tags) and never clobbers/mutates local refs/tags/.
  git(f.repo, 'tag', 'v1.0', c0);
  git(f.repo, 'branch', 'v1.0', c0);
  writeFileSync(path.join(f.other, 'tag-v1.txt'), 'remote v1\n');
  git(f.other, 'add', 'tag-v1.txt');
  git(f.other, 'commit', '-m', 'remote v1');
  const remoteV1Sha = git(f.other, 'rev-parse', 'HEAD');
  git(f.other, 'tag', '-a', 'v1.0', '-m', 'remote annotated v1', remoteV1Sha);
  git(f.other, 'tag', 'v-remote-only', remoteV1Sha);
  git(f.other, 'push', 'origin', 'v1.0', 'v-remote-only');

  const tagConflictRes = runScript(f, ['--review', 'v1.0']);
  assert.equal(tagConflictRes.status, 0, tagConflictRes.stderr);
  assert.equal(git(path.join(f.worktreesRoot, 'review-v1.0'), 'rev-parse', 'HEAD'), remoteV1Sha);
  // Local tag v1.0 stays completely untouched at c0!
  assert.equal(git(f.repo, 'rev-parse', 'refs/tags/v1.0'), c0);

  const remoteOnlyTagRes = runScript(f, ['--review', 'v-remote-only']);
  assert.equal(remoteOnlyTagRes.status, 0, remoteOnlyTagRes.stderr);
  assert.equal(
    git(path.join(f.worktreesRoot, 'review-v-remote-only'), 'rev-parse', 'HEAD'),
    remoteV1Sha,
  );
  assert.notEqual(
    tryGit(f.repo, 'show-ref', '--verify', '--quiet', 'refs/tags/v-remote-only').status,
    0,
  );

  // 3) Offline PR fetch reports existing review-pr-<N> local snapshot SHA, and offline 40-char SHA reports commit error.
  git(f.other, 'push', 'origin', 'HEAD:refs/pull/55/head');
  assert.equal(runScript(f, ['--review', '#55']).status, 0);
  const pr55Short = remoteV1Sha.slice(0, 7);

  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.root, 'missing.git'));
  const offlinePr = runScript(f, ['--review', '#55']);
  assert.equal(offlinePr.status, 1);
  assert.match(offlinePr.stderr, /基于本地快照/);
  assert.match(offlinePr.stderr, new RegExp(pr55Short));

  const offlineSha = runScript(f, ['--review', '0123456789abcdef0123456789abcdef01234567']);
  assert.equal(offlineSha.status, 1);
  assert.match(offlineSha.stderr, /找不到 commit/);
});

test('Tier 3b gh check fails closed when baseRefName or headRefName is missing from JSON', () => {
  const f = makeFixture();
  assert.equal(runScript(f, ['feat/fail-closed']).status, 0);
  const branchDir = path.join(f.worktreesRoot, 'feat-fail-closed');
  writeFileSync(path.join(branchDir, 'unmerged.txt'), 'do not lose\n');
  git(branchDir, 'add', 'unmerged.txt');
  git(branchDir, 'commit', '-m', 'unmerged work');
  const headSha = git(branchDir, 'rev-parse', 'HEAD');

  const missingBase = addFakeGh(f, {
    stdout: JSON.stringify([
      { number: 90, state: 'MERGED', headRefName: 'feat/fail-closed', headRefOid: headSha },
    ]),
  });
  const res1 = runScript(f, ['--remove', 'feat/fail-closed'], { env: missingBase.env });
  assert.equal(res1.status, 1);
  assert.equal(existsSync(branchDir), true);

  const missingHead = addFakeGh(f, {
    stdout: JSON.stringify([
      { number: 91, state: 'MERGED', baseRefName: 'main', headRefOid: headSha },
    ]),
  });
  const res2 = runScript(f, ['--remove', 'feat/fail-closed'], { env: missingHead.env });
  assert.equal(res2.status, 1);
  assert.equal(existsSync(branchDir), true);
});
