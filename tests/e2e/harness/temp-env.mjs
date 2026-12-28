import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ResourceTracker } from './resource-tracker.mjs';

export function createTempDir(tracker, label = 'tmp') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ad-e2e-${label}-`));
  if (tracker) {
    tracker.trackTempDir(dir);
  }
  return dir;
}

/**
 * Returns a fresh `<stateDir>` path inside an isolated tracked temp directory.
 * By default (`preCreate = false`), `<stateDir>` itself does not exist yet so Daemon's
 * own startup code is genuinely exercised to create `<stateDir>` with mode `0700`.
 */
export function createTempStateDir(
  tracker,
  { label = 'state', preCreate = false, mode = 0o700, subPath = 'state-root' } = {},
) {
  const parent = createTempDir(tracker, label);
  const stateDir = path.join(parent, subPath);
  if (preCreate) {
    fs.mkdirSync(stateDir, { recursive: true, mode });
    fs.chmodSync(stateDir, mode);
  }
  return stateDir;
}

function writeJsonMode(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.chmodSync(filePath, mode);
  return filePath;
}

export function createFakeHome(tracker, label = 'home') {
  const homeDir = createTempDir(tracker, label);
  fs.chmodSync(homeDir, 0o700);

  return {
    homeDir,
    seedCliAuth({ codex, piAuth, piModels, claude, opencode, antigravity } = {}) {
      const created = {};
      if (codex !== undefined) {
        created.codexAuthPath = writeJsonMode(path.join(homeDir, '.codex/auth.json'), codex, 0o600);
      }
      if (piAuth !== undefined) {
        created.piAuthPath = writeJsonMode(
          path.join(homeDir, '.pi/agent/auth.json'),
          piAuth,
          0o600,
        );
      }
      if (piModels !== undefined) {
        created.piModelsPath = writeJsonMode(
          path.join(homeDir, '.pi/agent/models.json'),
          piModels,
          0o600,
        );
      }
      if (claude !== undefined) {
        created.claudeCredentialsPath = writeJsonMode(
          path.join(homeDir, '.claude/.credentials.json'),
          claude,
          0o600,
        );
      }
      if (opencode !== undefined) {
        created.opencodeAuthPath = writeJsonMode(
          path.join(homeDir, '.local/share/opencode/auth.json'),
          opencode,
          0o600,
        );
      }
      if (antigravity !== undefined) {
        created.antigravityAuthPath = writeJsonMode(
          path.join(homeDir, '.gemini/antigravity-cli/auth.json'),
          antigravity,
          0o600,
        );
      }
      return created;
    },
  };
}

function execGitChecked(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || (process.platform === 'win32' ? '' : '/usr/bin:/bin'),
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
            ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
            PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
            ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
            ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          }
        : {}),
      GIT_AUTHOR_NAME: 'E2E Test',
      GIT_AUTHOR_EMAIL: 'e2e@agent-delegate.local',
      GIT_COMMITTER_NAME: 'E2E Test',
      GIT_COMMITTER_EMAIL: 'e2e@agent-delegate.local',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

export function createTempGitRepo(
  tracker,
  {
    label = 'repo',
    branch = 'main',
    files = {
      'README.md': '# E2E Sandbox Target Repo\n',
      'allowed/a.txt': 'baseline-allowed\n',
      'other/protected.txt': 'baseline-protected\n',
    },
  } = {},
) {
  const repoDir = createTempDir(tracker, label);
  const initRes = spawnSync('git', ['init', '-b', branch], { cwd: repoDir, encoding: 'utf8' });
  if (initRes.status !== 0) {
    execGitChecked(repoDir, ['init']);
    execGitChecked(repoDir, ['checkout', '-b', branch]);
  }
  execGitChecked(repoDir, ['config', 'user.name', 'E2E Test']);
  execGitChecked(repoDir, ['config', 'user.email', 'e2e@agent-delegate.local']);

  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execGitChecked(repoDir, ['add', '-A']);
  execGitChecked(repoDir, ['commit', '-m', 'chore: initial e2e baseline']);
  const headCommit = execGitChecked(repoDir, ['rev-parse', 'HEAD']).trim();

  return {
    repoDir,
    headCommit,
    gitStatusPorcelain() {
      return execGitChecked(repoDir, ['status', '--porcelain']);
    },
    assertZeroGitPollution(context = 'Expected zero untracked or modified git files') {
      const status = execGitChecked(repoDir, ['status', '--porcelain']);
      assert.equal(status, '', `${context}: got dirty git status:\n${status}`);
    },
    diffNameOnlyFromBaseline() {
      const trackedDiff = execGitChecked(repoDir, ['diff', '--name-only', headCommit])
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const untracked = execGitChecked(repoDir, ['ls-files', '--others', '--exclude-standard'])
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      return [...new Set([...trackedDiff, ...untracked])].sort();
    },
  };
}

export function writeCustomCliStub(
  dir,
  name,
  bodySource,
  { shebang = '#!/usr/bin/env node\n', mode = 0o755 } = {},
) {
  fs.mkdirSync(dir, { recursive: true });
  const stubPath = path.join(dir, name);
  const fullContent = bodySource.startsWith('#!') ? bodySource : `${shebang}${bodySource}`;
  const normalized = fullContent.replace(/\r\n/g, '\n');
  fs.writeFileSync(stubPath, normalized, { mode });
  fs.chmodSync(stubPath, mode);
  if (
    process.platform === 'win32' &&
    (mode & 0o111) !== 0 &&
    /^#!\/usr\/bin\/env(?:\s+-S)?\s+node\b/.test(normalized)
  ) {
    const cmdPath = `${stubPath}.cmd`;
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${stubPath}" %*\r\n`, 'utf8');
  }
  return stubPath;
}

export function installCliTrampoline(targetBin, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (process.platform !== 'win32') {
    fs.symlinkSync(targetBin, destPath);
    return destPath;
  }
  try {
    fs.symlinkSync(targetBin, destPath);
    return destPath;
  } catch (err) {
    if (!err || typeof err !== 'object' || err.code !== 'EPERM') {
      throw err;
    }
  }
  const ext = path.extname(targetBin).toLowerCase();
  if (ext === '.exe' || ext === '.com') {
    const destExe = path.extname(destPath) ? destPath : `${destPath}${ext}`;
    try {
      fs.linkSync(targetBin, destExe);
    } catch {
      fs.copyFileSync(targetBin, destExe);
    }
    return destExe;
  }
  const wrapper = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(targetBin)}, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
child.on('error', (err) => {
  process.stderr.write(String(err && err.message ? err.message : err) + '\\n');
  process.exit(127);
});
child.on('close', (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal);
    try { process.kill(process.pid, signal); } catch { process.exit(1); }
    return;
  }
  process.exit(code ?? 0);
});
`;
  fs.writeFileSync(destPath, wrapper, { mode: 0o755 });
  fs.writeFileSync(
    `${destPath}.cmd`,
    `@echo off\r\n"${process.execPath}" "${targetBin}" %*\r\n`,
    'utf8',
  );
  return destPath;
}

export function writeScenarioFile(dir, scenarioObject, filename = 'scenario.json') {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(scenarioObject, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return filePath;
}

export function createTestWorld({ label = 'world', preCreateStateDir = false } = {}) {
  const tracker = new ResourceTracker(label);
  const rootDir = createTempDir(tracker, label);
  const stateDir = path.join(rootDir, 'state');
  if (preCreateStateDir) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stateDir, 0o700);
  }
  const fakeHomeCtl = createFakeHome(tracker, `${label}-home`);
  const stubsDir = path.join(rootDir, 'stubs');
  fs.mkdirSync(stubsDir, { recursive: true, mode: 0o700 });

  return {
    tracker,
    rootDir,
    stateDir,
    fakeHome: fakeHomeCtl.homeDir,
    seedCliAuth: fakeHomeCtl.seedCliAuth,
    stubsDir,
    createGitRepo(opts = {}) {
      return createTempGitRepo(tracker, opts);
    },
    writeCliStub(name, bodySource, opts = {}) {
      return writeCustomCliStub(stubsDir, name, bodySource, opts);
    },
    writeScenario(scenarioObject, filename = 'scenario.json') {
      return writeScenarioFile(rootDir, scenarioObject, filename);
    },
    async cleanup() {
      await tracker.cleanup();
    },
  };
}
