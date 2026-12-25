import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(THIS_DIR, '../fake-bins');

export const FAKE_CLAUDE = path.join(HARNESS_DIR, 'fake-claude');
export const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');
export const FAKE_OPENCODE = path.join(HARNESS_DIR, 'fake-opencode');
export const FAKE_PI = path.join(HARNESS_DIR, 'fake-pi');
export const FAKE_AGY = path.join(HARNESS_DIR, 'fake-agy');

export const FAKE_BINS = Object.freeze({
  'claude-code': FAKE_CLAUDE,
  codex: FAKE_CODEX,
  opencode: FAKE_OPENCODE,
  pi: FAKE_PI,
  antigravity: FAKE_AGY,
});

export interface IsolatedEnv {
  readonly tmp: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

const HOST_LEAKING_ENV_KEYS = [
  'CODEX_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'CLAUDE_CONFIG_DIR',
  'FAKE_CLI_SCENARIO',
  'FAKE_CLI_SCENARIO_FILE',
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'DAEMON_TOKEN',
  'AGENT_DELEGATE_AUTO_SCAN_NATIVE_SESSIONS',
  'AGENT_DELEGATE_AGY_BIN',
] as const;

export function makeIsolatedEnv(prefix: string, extra: NodeJS.ProcessEnv = {}): IsolatedEnv {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const tmpDir = path.join(tmp, 'tmp');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const xdgDataHome = path.join(home, '.local', 'share');
  for (const dir of [home, tmpDir, appData, localAppData, xdgDataHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_DATA_HOME: xdgDataHome,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
    AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
    AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
    AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_BINS.antigravity,
    AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
  };
  for (const key of HOST_LEAKING_ENV_KEYS) {
    delete env[key];
  }
  return { tmp, home, env: { ...env, ...extra } };
}

export interface LiveEnvDirs {
  readonly tmp: string;
  readonly home: string;
  readonly codexHome: string;
  readonly opencodeConfigDir: string;
}

export function buildIsolatedEnv(tmp: string): NodeJS.ProcessEnv;
export function buildIsolatedEnv(h: LiveEnvDirs, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function buildIsolatedEnv(
  tmpOrDirs: string | LiveEnvDirs,
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (typeof tmpOrDirs === 'string') {
    const env: NodeJS.ProcessEnv = {
      ...(process.env as NodeJS.ProcessEnv),
      HOME: path.join(tmpOrDirs, 'home'),
      TMPDIR: path.join(tmpOrDirs, 'tmp'),
      FAKE_CLI_STATE_DIR: path.join(tmpOrDirs, 'fake-state'),
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE,
      AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE,
      AGENT_DELEGATE_PI_BIN: FAKE_PI,
      AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_AGY,
      AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    };
    delete env['PI_CODING_AGENT_DIR'];
    delete env['CLAUDE_CONFIG_DIR'];
    return env;
  }

  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(base)) {
    if (
      key.startsWith('FAKE_CLI_') ||
      key === 'AGENT_DELEGATE_CODEX_MODE' ||
      key === 'AGENT_DELEGATE_OPENCODE_MODE'
    ) {
      delete base[key];
    }
  }
  base['HOME'] = tmpOrDirs.home;
  base['TMPDIR'] = path.join(tmpOrDirs.tmp, 'tmp');
  base['CODEX_HOME'] = tmpOrDirs.codexHome;
  base['OPENCODE_CONFIG_DIR'] = tmpOrDirs.opencodeConfigDir;
  base['FAKE_CLI_STATE_DIR'] = path.join(tmpOrDirs.tmp, 'fake-state');
  base['AGENT_DELEGATE_CLAUDE_BIN'] = FAKE_CLAUDE;
  base['AGENT_DELEGATE_CODEX_BIN'] = FAKE_CODEX;
  base['AGENT_DELEGATE_OPENCODE_BIN'] = FAKE_OPENCODE;
  base['AGENT_DELEGATE_PI_BIN'] = FAKE_PI;
  base['AGENT_DELEGATE_ANTIGRAVITY_BIN'] = FAKE_AGY;
  return { ...base, ...(extra ?? {}) };
}

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test Kit Driver'], {
    env,
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test-kit@test.local'], {
    env,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env, stdio: 'ignore' });
}

export function createTempGitRepo(parentDir: string, name: string, branch = 'main'): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

export async function checkGitClean(cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete env['GIT_DIR'];
    delete env['GIT_WORK_TREE'];
    delete env['GIT_INDEX_FILE'];
    execFile(
      'git',
      ['-C', cwd, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'],
      { env, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout.trim().length === 0);
      },
    );
  });
}

export function writeFallbackWrapper(
  dir: string,
  name: string,
  body: (fakeBinPath: string) => string,
  fakeBin: string,
): string {
  fs.mkdirSync(dir, { recursive: true });
  const wrapperPath = path.join(dir, name);
  const script = `#!/usr/bin/env node\n${body(fakeBin.split(path.sep).join('/'))}`;
  fs.writeFileSync(wrapperPath, script, { mode: 0o755 });
  fs.chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

export async function cleanupDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
