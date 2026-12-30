import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkRedTestsAgainstBase,
  evaluateRedCheckExecution,
  formatRedCheckReport,
  hasSyntaxOrModuleCollapse,
  isFixTitle,
  isIndependentTestFile,
  partitionRedCheckTargets,
  REPO_BINDING_GIT_ENV_KEYS,
  scrubGitEnv,
} from './check-red-test.mjs';

function initTempGitRepo() {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-red-test-repo-'));
  const env = {
    ...scrubGitEnv(process.env),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.autocrlf',
    GIT_CONFIG_VALUE_0: 'false',
  };
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repoDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const writeCommit = (files, msg) => {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    git(['add', '.']);
    git(['commit', '-m', msg]);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeCommit(
    {
      'src/math.mjs': 'export function add(a, b) { return a - b; }\n',
      'src/math.test.mjs':
        "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('init', () => { assert.equal(typeof add, 'function'); });\n",
    },
    'chore: initial',
  );
  return { repoDir, git, writeCommit };
}

describe('tooling/checks/check-red-test', () => {
  it('classifies independent test files, fix titles, syntax collapses, and scrubs git env keys', () => {
    for (const p of [
      'packages/daemon/src/domain/a.test.ts',
      'packages/web/src/client/App.spec.tsx',
      'pkg/handler_test.go',
      'tests/test_router.py',
      'crates/core/tests/integration.rs',
      'src/__tests__/helper.js',
    ]) {
      assert.equal(isIndependentTestFile(p), true, p);
    }
    for (const p of [
      'packages/daemon/src/domain/a.ts',
      'packages/desktop/src-tauri/src/lib.rs',
      'README.md',
    ]) {
      assert.equal(isIndependentTestFile(p), false, p);
    }
    assert.equal(isFixTitle('fix(daemon): resolve race'), true);
    assert.equal(isFixTitle('fix!: breaking fix'), true);
    assert.equal(isFixTitle('feat(daemon): new capability'), false);
    assert.equal(hasSyntaxOrModuleCollapse('SyntaxError: Unexpected token }'), true);
    assert.equal(hasSyntaxOrModuleCollapse("ERR_MODULE_NOT_FOUND: Cannot find module './x'"), true);
    assert.equal(hasSyntaxOrModuleCollapse('AssertionError [ERR_ASSERTION]: 1 !== 2'), false);

    const partitioned = partitionRedCheckTargets([
      { status: 'M', path: 'packages/daemon/src/a.test.ts' },
      { status: 'D', path: 'packages/daemon/src/deleted.test.ts' },
      { status: 'M', path: 'packages/desktop/src-tauri/src/lib.rs' },
      { status: 'A', path: 'packages/desktop/src-tauri/tests/smoke.rs' },
      { status: 'M', path: 'packages/daemon/src/a.ts' },
    ]);
    assert.deepEqual(partitioned.testFiles, [
      'packages/daemon/src/a.test.ts',
      'packages/desktop/src-tauri/tests/smoke.rs',
    ]);
    assert.deepEqual(partitioned.rustProdFiles, ['packages/desktop/src-tauri/src/lib.rs']);
    assert.deepEqual(partitioned.otherFiles, ['packages/daemon/src/a.ts']);

    const dirtyEnv = { PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child-v8' };
    for (const key of REPO_BINDING_GIT_ENV_KEYS) dirtyEnv[key] = `/poisoned/${key}`;
    const clean = scrubGitEnv(dirtyEnv);
    for (const key of REPO_BINDING_GIT_ENV_KEYS) assert.equal(key in clean, false);
    assert.equal('NODE_TEST_CONTEXT' in clean, false);

    assert.equal(evaluateRedCheckExecution({ file: 'a.test.mjs', exitCode: 0 }).status, 'failed');
    assert.equal(
      evaluateRedCheckExecution({
        file: 'a.test.mjs',
        buildFailed: true,
        buildOutput: 'error TS2304',
      }).collapse,
      true,
    );
    assert.equal(
      evaluateRedCheckExecution({
        file: 'a.test.mjs',
        exitCode: 1,
        stderr: 'SyntaxError: Unexpected token',
      }).collapse,
      true,
    );
    assert.equal(
      evaluateRedCheckExecution({
        file: 'a.test.mjs',
        exitCode: 1,
        stderr: 'AssertionError: expected 3, got -1',
      }).status,
      'passed',
    );
  });

  it('passes when fix(*) independent test fails behaviorally on baseRef and scrubs poisoned GIT_* env', () => {
    const { repoDir, git, writeCommit } = initTempGitRepo();
    try {
      git(['checkout', '-b', 'fix/add-bug']);
      writeCommit(
        {
          'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
          'src/math.test.mjs':
            "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './math.mjs';\ntest('adds', () => { assert.equal(add(2, 1), 3); });\n",
        },
        'fix(math): add instead of subtract',
      );
      const res = checkRedTestsAgainstBase({
        repoRoot: repoDir,
        baseRef: 'main',
        env: {
          ...process.env,
          GIT_DIR: '/nonexistent/git-dir',
          GIT_INDEX_FILE: '/nonexistent/index',
        },
      });
      assert.equal(res.ok, true, formatRedCheckReport(res));
      assert.equal(res.status, 'passed');
      assert.deepEqual(res.testFiles, ['src/math.test.mjs']);
      assert.match(formatRedCheckReport(res), /PASSED/);
      assert.equal(
        git(['worktree', 'list', '--porcelain'])
          .split(/\r?\n/)
          .filter((l) => l.startsWith('worktree ')).length,
        1,
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('rejects fake-green tests and syntax/module collapses on baseRef', () => {
    const { repoDir, git, writeCommit } = initTempGitRepo();
    try {
      git(['checkout', '-b', 'fix/fake-green']);
      writeCommit(
        {
          'src/math.test.mjs':
            "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('fake', () => { assert.equal(1, 1); });\n",
        },
        'fix(math): fake green test',
      );
      const fakeGreenRes = checkRedTestsAgainstBase({ repoRoot: repoDir, baseRef: 'main' });
      assert.equal(fakeGreenRes.ok, false);
      assert.match(formatRedCheckReport(fakeGreenRes), /Fake green/);

      git(['checkout', 'main']);
      git(['checkout', '-b', 'fix/syntax-collapse']);
      writeCommit(
        { 'src/broken.test.mjs': 'import { missing } from "./does-not-exist.mjs";\n' },
        'fix(math): broken import test',
      );
      const collapseRes = checkRedTestsAgainstBase({ repoRoot: repoDir, baseRef: 'main' });
      assert.equal(collapseRes.ok, false);
      assert.equal(collapseRes.results[0]?.collapse, true);
      assert.match(formatRedCheckReport(collapseRes), /How to fix:/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('honestly reports Skipped for Rust inline #[cfg(test)] changes and not_required for feat(*)', () => {
    const { repoDir, git, writeCommit } = initTempGitRepo();
    try {
      writeCommit({ 'src-tauri/src/lib.rs': 'pub fn a() {}\n' }, 'chore: add rust file');
      git(['checkout', '-b', 'fix/rust-inline']);
      writeCommit(
        {
          'src-tauri/src/lib.rs':
            'pub fn a() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn inline_red() { assert_eq!(1, 2); }\n}\n',
        },
        'fix(desktop): inline rust test',
      );
      const skippedRes = checkRedTestsAgainstBase({ repoRoot: repoDir, baseRef: 'main' });
      assert.equal(skippedRes.ok, true);
      assert.equal(skippedRes.status, 'skipped');
      assert.deepEqual(skippedRes.inlineSkippedFiles, ['src-tauri/src/lib.rs']);
      assert.match(formatRedCheckReport(skippedRes), /SKIPPED:.*inline rust/i);
      assert.equal(
        checkRedTestsAgainstBase({
          repoRoot: repoDir,
          baseRef: 'main',
          prTitle: 'feat(desktop): other',
        }).status,
        'skipped',
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
