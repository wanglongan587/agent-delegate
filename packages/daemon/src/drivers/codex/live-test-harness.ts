import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../db/index.js';
import { SandboxMounter, type AllowPathsVerificationResult, type SandboxMounterOptions, type VerifyAllowPathsOptions, type WorkspaceBaseline } from '../../sandbox/index.js';
import { ProcessSupervisor, type ManagedSpawnSpec } from '../../supervisor/index.js';
import { isDeadProcState, readProcStat } from '../../supervisor/proc-identity.js';
import { getErrnoCode } from '../../config/index.js';
import { PermissionBroker } from '../core/permission-broker.js';

/**
 * Live-test harness shared by the codex and opencode driver tests. Builds an
 * isolated environment (HOME / TMPDIR / CODEX_HOME / OPENCODE_CONFIG_DIR /
 * FAKE_CLI_STATE_DIR under one temp dir), a `:memory:` SQLite store, a real
 * `ProcessSupervisor` + `SandboxMounter` + `PermissionBroker`, and a recorder
 * around `spawnManaged` so tests can assert argv / cwd / env of every spawn.
 * All four `AGENT_DELEGATE_*_BIN` variables point at the fake CLIs under
 * `test-harness/` (resolved from `dist/`, mirroring fake-cli-harness.test.ts).
 */

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(THIS_DIR, '../../../test-harness');
export const FAKE_CLAUDE = path.join(HARNESS_DIR, 'fake-claude');
export const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');
export const FAKE_OPENCODE = path.join(HARNESS_DIR, 'fake-opencode');
export const FAKE_PI = path.join(HARNESS_DIR, 'fake-pi');
export const FAKE_AGY = path.join(HARNESS_DIR, 'fake-agy');

export interface RecordedSpawn {
  readonly spec: Readonly<ManagedSpawnSpec>;
}

/**
 * Supervisor backend that makes process-tree reaping deterministic inside tests (the default for
 * `createLiveHarness`):
 * - Linux: `subreaper` — no transient systemd unit whose name is derived from the test runId. With
 *   `auto`, a Linux user bus selects Tier-1 systemd and names the unit `agent-delegate-<runId>.service`;
 *   two concurrent suites (or a unit leaked by a killed run) then collide and the second spawn fails
 *   instantly with "Unit ... was already loaded" — a load-dependent, non-reproducible failure.
 * - Other POSIX platforms: `process_group` — same "no systemd unit" property, no python3 dependency.
 * - win32: `undefined` — no POSIX backend exists; the platform default stays.
 */
export const LIVE_DETERMINISTIC_REAP_BACKEND: 'subreaper' | 'process_group' | undefined =
  process.platform === 'linux' ? 'subreaper' : process.platform === 'win32' ? undefined : 'process_group';

export interface LiveHarness {
  readonly tmp: string;
  readonly repoDir: string;
  readonly home: string;
  readonly codexHome: string;
  readonly opencodeConfigDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly paths: ReturnType<typeof initializeStateRoot>['paths'];
  readonly store: SqliteStore;
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SandboxMounter;
  /** The exact options the harness mounter was constructed with (for subclass stubs). */
  readonly mounterOptions: SandboxMounterOptions;
  readonly broker: PermissionBroker;
  readonly spawns: RecordedSpawn[];
  readonly orphanPids: number[];
  /**
   * Collision-free runId for this harness: `<label>_<harnessId>_<n>`. The suffix is random per
   * harness (unique across concurrent suite processes, not just within one) and `n` counts per
   * harness, so two turns in the same test also never share a supervisor runId. Tests must assert
   * against the value this returned, never against a literal runId constant.
   */
  runId(label: string): string;
  cleanup(): Promise<void>;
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
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'M5 Driver Test'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'm5-driver-test@example.invalid'], { env, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env, stdio: 'ignore' });
}

export function isPidAlive(pid: number): boolean {
  // On Linux a SIGKILLed-but-unreaped ZOMBIE still answers kill(pid, 0), so
  // consult /proc state first (Z/X/x = dead). Reuses the supervisor's parser.
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    if (stat === null || isDeadProcState(stat.state)) {
      return false;
    }
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrnoCode(err) !== 'ESRCH';
  }
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

export async function checkGitClean(cwd: string): Promise<boolean> {
  const { checkGitClean: check } = await import('../../sandbox/index.js');
  return check(cwd);
}

/**
 * Builds the isolated child env. Deliberately removes any inherited
 * `FAKE_CLI_*` / scenario variables so a test's explicit scenario is the only
 * input, and strips credentials-ish variables from the parent.
 */
export function buildIsolatedEnv(h: { tmp: string; home: string; codexHome: string; opencodeConfigDir: string }, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith('FAKE_CLI_') || key === 'AGENT_DELEGATE_CODEX_MODE' || key === 'AGENT_DELEGATE_OPENCODE_MODE') {
      delete base[key];
    }
  }
  base['HOME'] = h.home;
  base['TMPDIR'] = path.join(h.tmp, 'tmp');
  base['CODEX_HOME'] = h.codexHome;
  base['OPENCODE_CONFIG_DIR'] = h.opencodeConfigDir;
  base['FAKE_CLI_STATE_DIR'] = path.join(h.tmp, 'fake-state');
  base['AGENT_DELEGATE_CLAUDE_BIN'] = FAKE_CLAUDE;
  base['AGENT_DELEGATE_CODEX_BIN'] = FAKE_CODEX;
  base['AGENT_DELEGATE_OPENCODE_BIN'] = FAKE_OPENCODE;
  base['AGENT_DELEGATE_PI_BIN'] = FAKE_PI;
  base['AGENT_DELEGATE_ANTIGRAVITY_BIN'] = FAKE_AGY;
  return { ...base, ...(extra ?? {}) };
}

export interface LiveHarnessOptions {
  /**
   * Force the supervisor backend explicitly (constructor option of `ProcessSupervisor`).
   * DEFAULTS to `LIVE_DETERMINISTIC_REAP_BACKEND` (win32: no POSIX choice exists, so the platform
   * default stays): with `auto`, a Linux user bus selects Tier-1 systemd and names the transient
   * unit `agent-delegate-<runId>.service` — two concurrent suites (or one leaked unit) then collide
   * and the second spawn fails instantly. Only the single serial `auto`-detection regression test
   * passes `'auto'`, and it uses a harness-unique runId.
   */
  readonly backend?: 'auto' | 'systemd' | 'subreaper' | 'process_group';
}

export function createLiveHarness(prefix: string, supervisorOptions: LiveHarnessOptions = {}): LiveHarness {
  const tmp = makeTempDir(prefix);
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const home = path.join(tmp, 'home');
  const codexHome = path.join(tmp, 'codex-home');
  const opencodeConfigDir = path.join(tmp, 'oc-cfg');
  const tmpDir = path.join(tmp, 'tmp');
  for (const d of [home, codexHome, opencodeConfigDir, tmpDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const spawns: RecordedSpawn[] = [];
  // Default to the deterministic backend (explicit values, including the single serial `'auto'`
  // detection test, still win). Same rationale as `createHarness` in `_shared/driver-test-harness`.
  const backend = supervisorOptions.backend ?? LIVE_DETERMINISTIC_REAP_BACKEND;
  const realSupervisor = new ProcessSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    ...(backend !== undefined ? { backend } : {}),
  });
  const supervisor = new Proxy(realSupervisor, {
    get(target, prop) {
      if (prop === 'spawnManaged') {
        return async (spec: ManagedSpawnSpec) => {
          spawns.push({ spec });
          return target.spawnManaged(spec);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ProcessSupervisor;
  const mounterOptions: SandboxMounterOptions = { statePaths: paths, daemonToken, userHomeDir: home };
  const mounter = new SandboxMounter(mounterOptions);
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const env = buildIsolatedEnv({ tmp, home, codexHome, opencodeConfigDir });
  const orphanPids: number[] = [];
  const harnessId = randomBytes(4).toString('hex');
  let runSeq = 0;

  return {
    tmp,
    repoDir,
    home,
    codexHome,
    opencodeConfigDir,
    env,
    paths,
    store,
    supervisor,
    mounter,
    mounterOptions,
    broker,
    spawns,
    orphanPids,
    runId(label: string): string {
      runSeq += 1;
      // `<label>_<8 hex>_<n>`: unique across harnesses, processes AND turns in the same test.
      return `${label}_${harnessId}_${String(runSeq)}`;
    },
    async cleanup(): Promise<void> {
      await supervisor.shutdownAll();
      broker.disposeAll('test cleanup');
      store.close();
      for (const pid of orphanPids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/**
 * Writes a tiny wrapper script used as `AGENT_DELEGATE_*_BIN` to make the
 * primary path unavailable (forcing the documented auto-fallback) while
 * passing the fallback subcommand through to the real fake CLI.
 * Returns the absolute wrapper path (under `os.tmpdir()`, deleted with `tmp`).
 */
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

/** Collects every event from an `AsyncIterable` until it completes. */
export async function collectEvents<T>(events: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const ev of events) {
    out.push(ev);
  }
  return out;
}

/**
 * A real `SandboxMounter` whose post-turn `verifyAllowPaths` always reports the
 * given result. Used by the out-of-scope tests: session mounting, env
 * sanitization, and baseline capture stay the production code path (same
 * construction options as the harness mounter), so no structural stub or type
 * assertion is needed.
 */
export class StubVerifyMounter extends SandboxMounter {
  constructor(options: SandboxMounterOptions, private readonly verification: AllowPathsVerificationResult) {
    super(options);
  }

  override verifyAllowPaths(
    _cwd: string,
    _baseline: WorkspaceBaseline,
    _allowPaths: readonly string[],
    _opts?: VerifyAllowPathsOptions,
  ): Promise<AllowPathsVerificationResult> {
    return Promise.resolve(this.verification);
  }
}
