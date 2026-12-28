import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { probeClaudeAuth } from './claude-config-injector.js';

function writeAuthStatusStub(
  tmpDir: string,
  name: string,
  payload: Record<string, unknown>,
): string {
  const stubScript = path.join(tmpDir, `${name}.mjs`);
  fs.writeFileSync(
    stubScript,
    `process.stdout.write(JSON.stringify(${JSON.stringify(payload)}) + '\\n'); process.exit(0);\n`,
    'utf8',
  );
  const stubBin =
    process.platform === 'win32' ? path.join(tmpDir, `${name}.cmd`) : path.join(tmpDir, name);
  if (process.platform === 'win32') {
    fs.writeFileSync(stubBin, `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, {
      mode: 0o755,
    });
  }
  return stubBin;
}

describe('Track 3 (T3-1): Claude Code Windows/CLI auth status fallback in probeClaudeAuth', () => {
  it('recognizes loggedIn=true via injectable checkCliAuthStatus on Windows when no .credentials.json exists', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-t3-claude-auth-'));
    try {
      const res = await probeClaudeAuth({}, emptyHome, {
        platform: 'win32',
        checkCliAuthStatus: async () => ({ loggedIn: true, authMethod: 'oauth_token' }),
      });
      assert.equal(res.authStatus, 'authenticated');
      assert.equal(res.credentialSource, 'cli:oauth_token');
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('recognizes loggedIn=true from real subprocess "<binary> auth status" JSON output when home is default homedir', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-t3-claude-bin-'));
    try {
      const stubScript = path.join(tmp, 'fake-claude-auth.mjs');
      fs.writeFileSync(
        stubScript,
        `if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }) + '\\n');
  process.exit(0);
}
process.exit(1);
`,
        'utf8',
      );
      const stubBin =
        process.platform === 'win32'
          ? path.join(tmp, 'fake-claude-auth.cmd')
          : path.join(tmp, 'fake-claude-auth');
      if (process.platform === 'win32') {
        fs.writeFileSync(
          stubBin,
          `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`,
          'utf8',
        );
      } else {
        fs.writeFileSync(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, {
          mode: 0o755,
        });
      }

      // Use isolated empty CLAUDE_CONFIG_DIR? No — pass default homedir with no env keys,
      // and ensure our temp bin is invoked even if user's real ~/.claude has no .credentials.json.
      // To make the test deterministic regardless of host ~/.claude/.credentials.json, also test explicit
      // CLAUDE_CONFIG_DIR pointing to an empty temp dir with binary fallback allowed when binary is explicitly supplied.
      const emptyConfigDir = path.join(tmp, 'empty-claude-cfg');
      fs.mkdirSync(emptyConfigDir, { recursive: true });
      const res = await probeClaudeAuth({ CLAUDE_CONFIG_DIR: emptyConfigDir }, os.homedir(), {
        platform: 'win32',
        binary: stubBin,
        cwd: tmp,
        timeoutMs: 5000,
      });
      assert.equal(res.authStatus, 'authenticated');
      assert.equal(res.credentialSource, 'cli:oauth_token');

      // Negative case: stub returns loggedIn: false -> must report unauthenticated
      fs.writeFileSync(
        stubScript,
        `process.stdout.write(JSON.stringify({ loggedIn: false }) + '\\n'); process.exit(0);\n`,
        'utf8',
      );
      const neg = await probeClaudeAuth({ CLAUDE_CONFIG_DIR: emptyConfigDir }, os.homedir(), {
        platform: 'win32',
        binary: stubBin,
        cwd: tmp,
        timeoutMs: 5000,
      });
      assert.equal(neg.authStatus, 'unauthenticated');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does NOT leak host CLI login when an isolated synthetic userHomeDir is passed without explicit checkCliAuthStatus', async () => {
    const syntheticHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-t3-claude-iso-'));
    try {
      const emptyConfigDir = path.join(syntheticHome, 'empty-claude-cfg');
      fs.mkdirSync(emptyConfigDir, { recursive: true });
      // Host-login stub: returns loggedIn:true for `auth status`, so the only thing that can
      // keep the isolated synthetic home unauthenticated is the isHostHome isolation gate.
      const stubBin = writeAuthStatusStub(syntheticHome, 'fake-claude-host-login', {
        loggedIn: true,
        authMethod: 'oauth_token',
      });
      // Control: the same stub is honored when home is the real host homedir, proving the
      // stub itself works (otherwise the isolated assertion below would be a tautology).
      const hostControl = await probeClaudeAuth(
        { CLAUDE_CONFIG_DIR: emptyConfigDir },
        os.homedir(),
        { platform: 'win32', binary: stubBin, cwd: syntheticHome, timeoutMs: 5000 },
      );
      assert.equal(hostControl.authStatus, 'authenticated');
      assert.equal(hostControl.credentialSource, 'cli:oauth_token');

      // Isolation: synthetic home must NOT invoke the host-login stub even when binary is passed.
      const res = await probeClaudeAuth({ CLAUDE_CONFIG_DIR: emptyConfigDir }, syntheticHome, {
        platform: 'win32',
        binary: stubBin,
        cwd: syntheticHome,
        timeoutMs: 5000,
      });
      assert.equal(res.authStatus, 'unauthenticated');
    } finally {
      fs.rmSync(syntheticHome, { recursive: true, force: true });
    }
  });
});
