import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildAntigravityAcpUpdates,
  buildClaudeStreamJsonLines,
  buildCodexExecLines,
  buildOpenCodeRunLines,
  buildPiStreamLines,
  checkGitClean,
  cleanupDir,
  createTempGitRepo,
  FAKE_BINS,
  initGitRepo,
  makeIsolatedEnv,
  makeTempDir,
} from './index.js';

describe('@agent-delegate/test-kit', () => {
  it('resolves all 5 fake CLI binaries inside packages/test-kit/fake-bins and isolates host env vars', async () => {
    for (const [adapterId, binPath] of Object.entries(FAKE_BINS)) {
      assert.equal(
        fs.existsSync(binPath),
        true,
        `Expected fake CLI binary for ${adapterId} at ${binPath}`,
      );
    }

    const iso = makeIsolatedEnv('ad-test-kit-probe-');
    try {
      assert.equal(iso.env['HOME'], iso.home);
      assert.equal(iso.env['CODEX_HOME'], undefined);
      assert.equal(iso.env['CLAUDE_CONFIG_DIR'], undefined);
    } finally {
      await cleanupDir(iso.tmp);
    }
  });

  it('produces deterministic sanitized transcripts for all 5 CLI drivers', () => {
    assert.ok(buildClaudeStreamJsonLines('happy-tools').length >= 5);
    assert.ok(buildCodexExecLines('happy-tools').length >= 6);
    assert.ok(buildOpenCodeRunLines('happy-tools').length >= 4);
    assert.ok(buildPiStreamLines('happy-tools').length >= 8);
    assert.ok(buildAntigravityAcpUpdates('happy-mcp-unwrap').length >= 4);
  });

  it('initializes clean temp git repos with fsmonitor disabled despite polluted GIT_* env vars', async () => {
    const tmp = makeTempDir('ad-test-kit-git-');
    const pollutedKeys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, process.env[key]);
      process.env[key] = path.join(tmp, `nonexistent-${key.toLowerCase()}`);
    }
    try {
      const repoA = path.join(tmp, 'repo-init');
      initGitRepo(repoA);
      const repoB = createTempGitRepo(tmp, 'repo-create', 'dev');

      assert.equal(await checkGitClean(repoA), true);
      assert.equal(await checkGitClean(repoB), true);

      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of pollutedKeys) {
        delete cleanEnv[key];
      }
      for (const repo of [repoA, repoB]) {
        const fsmonitor = execFileSync('git', ['-C', repo, 'config', '--get', 'core.fsmonitor'], {
          env: cleanEnv,
          encoding: 'utf8',
        }).trim();
        assert.equal(fsmonitor, 'false');
        const tracked = execFileSync('git', ['-C', repo, 'ls-files', 'README.md'], {
          env: cleanEnv,
          encoding: 'utf8',
        }).trim();
        assert.equal(tracked, 'README.md');
      }
      assert.equal(
        execFileSync('git', ['-C', repoB, 'branch', '--show-current'], {
          env: cleanEnv,
          encoding: 'utf8',
        }).trim(),
        'dev',
      );
    } finally {
      for (const [key, val] of saved) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
      await cleanupDir(tmp);
    }
  });
});
