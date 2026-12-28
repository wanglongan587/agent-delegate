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

const GIT_ENV_VARS_TO_UNSET = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'MSYSTEM',
] as const;

const TRANSIENT_WIN_GIT_LOCK_RE =
  /permission denied|unable to create|index\.lock|config\.lock|resource busy|sharing violation|access is denied|ebusy|eacces|eperm|unable to write/i;

function buildCleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const key of GIT_ENV_VARS_TO_UNSET) {
    delete env[key];
  }
  return env;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runTempGitStep(args: readonly string[], cwd?: string): void {
  const env = buildCleanGitEnv();
  const maxAttempts = process.platform === 'win32' ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      execFileSync('git', [...args], {
        ...(cwd !== undefined ? { cwd } : {}),
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return;
    } catch (err) {
      const e = err as Error & { code?: string; stderr?: string | Buffer };
      const stderrText =
        typeof e.stderr === 'string'
          ? e.stderr.trim()
          : Buffer.isBuffer(e.stderr)
            ? e.stderr.toString('utf8').trim()
            : '';
      const isTransientWinLock =
        process.platform === 'win32' &&
        (TRANSIENT_WIN_GIT_LOCK_RE.test(stderrText) ||
          TRANSIENT_WIN_GIT_LOCK_RE.test(e.code ?? '') ||
          stderrText.length === 0);
      if (isTransientWinLock && attempt < maxAttempts) {
        sleepSync(50 * 2 ** (attempt - 1));
        continue;
      }
      if (stderrText.length > 0 && !e.message.includes(stderrText)) {
        e.message = `${e.message}\nstderr: ${stderrText}`;
      }
      throw e;
    }
  }
}

export function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runTempGitStep(['-C', repoDir, '-c', 'core.fsmonitor=false', 'init', '-b', 'main']);
  runTempGitStep(['-C', repoDir, 'config', 'core.fsmonitor', 'false']);
  runTempGitStep(['-C', repoDir, 'config', 'user.name', 'Test Kit Driver']);
  runTempGitStep(['-C', repoDir, 'config', 'user.email', 'test-kit@test.local']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  runTempGitStep(['-C', repoDir, 'add', '--', 'README.md']);
  runTempGitStep(['-C', repoDir, 'commit', '-m', 'init']);
}

export function createTempGitRepo(parentDir: string, name: string, branch = 'main'): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  runTempGitStep(['-c', 'core.fsmonitor=false', 'init', '-b', branch], repoDir);
  runTempGitStep(['config', 'core.fsmonitor', 'false'], repoDir);
  runTempGitStep(['config', 'user.email', 'test@example.com'], repoDir);
  runTempGitStep(['config', 'user.name', 'Test User'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  runTempGitStep(['add', '--', 'README.md'], repoDir);
  runTempGitStep(['commit', '-m', 'init'], repoDir);
  return repoDir;
}

export async function checkGitClean(cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const env = buildCleanGitEnv();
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
