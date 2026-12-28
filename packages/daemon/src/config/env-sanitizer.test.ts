import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildScrubbedEnv } from './env-sanitizer.js';
import { execGitRaw } from '../adapters/git-overlay/git-exec-and-fingerprints.js';

describe('config/env-sanitizer buildScrubbedEnv', () => {
  it('case-insensitively strips MSYSTEM, GIT_* overrides, DAEMON_TOKEN, SESSION_MCP_TOKEN, and AGENT_DELEGATE_* while preserving PATH', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      MSYSTEM: 'MINGW64',
      msystem: 'UCRT64',
      GIT_DIR: '/bogus/.git',
      git_work_tree: '/bogus',
      GIT_INDEX_FILE: '/bogus/index',
      GIT_COMMON_DIR: '/bogus/common',
      GIT_OBJECT_DIRECTORY: '/bogus/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/bogus/alt',
      GIT_NAMESPACE: 'bad',
      GIT_QUARANTINE_PATH: '/bogus/quarantine',
      GIT_PREFIX: 'sub/',
      GIT_SUPER_PREFIX: 'super/',
      DAEMON_TOKEN: 'secret-daemon',
      daemon_token: 'secret-daemon-lower',
      SESSION_MCP_TOKEN: 'secret-mcp',
      AGENT_DELEGATE_DAEMON_TOKEN: 'secret-ad',
      agent_delegate_custom: 'secret-ad-lower',
      'BAD=KEY': 'drop-me',
      'BAD\0KEY': 'drop-me',
      BAD_VAL: 'a\0b',
    };

    const clean = buildScrubbedEnv({ CUSTOM_OVERRIDE: 'ok', HOME: undefined }, dirtyEnv);
    assert.equal(clean['PATH'], '/usr/bin:/bin');
    assert.equal(clean['HOME'], undefined);
    assert.equal(clean['GIT_TERMINAL_PROMPT'], '0');
    assert.equal(clean['CUSTOM_OVERRIDE'], 'ok');

    for (const forbidden of [
      'MSYSTEM',
      'msystem',
      'GIT_DIR',
      'git_work_tree',
      'GIT_INDEX_FILE',
      'GIT_COMMON_DIR',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_NAMESPACE',
      'GIT_QUARANTINE_PATH',
      'GIT_PREFIX',
      'GIT_SUPER_PREFIX',
      'DAEMON_TOKEN',
      'daemon_token',
      'SESSION_MCP_TOKEN',
      'AGENT_DELEGATE_DAEMON_TOKEN',
      'agent_delegate_custom',
      'BAD=KEY',
      'BAD\0KEY',
      'BAD_VAL',
    ]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(clean, forbidden),
        false,
        `${forbidden} leaked`,
      );
    }
    // Never mutates caller source object
    assert.equal(dirtyEnv['MSYSTEM'], 'MINGW64');
  });

  it('execGitRaw succeeds cleanly even when process.env is polluted with MSYSTEM, bogus GIT_DIR, and tokens', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-git-env-scrub-'));
    const saved: Record<string, string | undefined> = {
      MSYSTEM: process.env['MSYSTEM'],
      GIT_DIR: process.env['GIT_DIR'],
      DAEMON_TOKEN: process.env['DAEMON_TOKEN'],
      SESSION_MCP_TOKEN: process.env['SESSION_MCP_TOKEN'],
      AGENT_DELEGATE_LEAK: process.env['AGENT_DELEGATE_LEAK'],
    };
    try {
      const cleanInitEnv = buildScrubbedEnv();
      execFileSync('git', ['init', '-b', 'main'], {
        cwd: tmpRepo,
        env: cleanInitEnv,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.name', 'Test'], {
        cwd: tmpRepo,
        env: cleanInitEnv,
        stdio: 'ignore',
      });
      execFileSync('git', ['config', 'user.email', 'test@local'], {
        cwd: tmpRepo,
        env: cleanInitEnv,
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(tmpRepo, 'hello.txt'), 'hello\n', 'utf8');
      execFileSync('git', ['add', 'hello.txt'], {
        cwd: tmpRepo,
        env: cleanInitEnv,
        stdio: 'ignore',
      });
      execFileSync('git', ['commit', '-m', 'init'], {
        cwd: tmpRepo,
        env: cleanInitEnv,
        stdio: 'ignore',
      });

      process.env['MSYSTEM'] = 'MINGW64';
      process.env['GIT_DIR'] = path.join(tmpRepo, 'does-not-exist.git');
      process.env['DAEMON_TOKEN'] = 'leaked-token';
      process.env['SESSION_MCP_TOKEN'] = 'leaked-mcp';
      process.env['AGENT_DELEGATE_LEAK'] = 'leaked-ad';

      const res = await execGitRaw(tmpRepo, ['rev-parse', '--is-inside-work-tree']);
      assert.equal(res.ok, true, res.stderr);
      assert.equal(res.stdout.trim(), 'true');

      const configRes = await execGitRaw(tmpRepo, ['var', 'GIT_AUTHOR_IDENT']);
      assert.equal(configRes.ok, true, configRes.stderr);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
