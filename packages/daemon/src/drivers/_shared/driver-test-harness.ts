/**
 * Shared LIVE test harness for the ClaudeCodeDriver / PiDriver test files (fake CLIs only).
 * NOT part of the `_shared` runtime API (not exported from `index.ts`): it exists so both
 * driver test suites share one isolated-HOME / fake-bin / git-repo / supervisor-recorder setup.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import { fileURLToPath } from 'node:url';
import { getErrnoCode, initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../db/index.js';
import { SandboxMounter, type AllowPathsVerificationResult, type WorkspaceBaseline } from '../../sandbox/index.js';
import {
  ProcessSupervisor,
  isDeadProcState,
  readProcStat,
  type ManagedProcessHandle,
  type ManagedSpawnSpec,
} from '../../supervisor/index.js';
import { McpPermissionServer, PermissionBroker } from '../core/index.js';

/** `dist/drivers/_shared/` → `packages/daemon/test-harness`. */
export const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../test-harness');
export const FAKE_CLAUDE = path.join(HARNESS_DIR, 'fake-claude');
export const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');
export const FAKE_OPENCODE = path.join(HARNESS_DIR, 'fake-opencode');
export const FAKE_PI = path.join(HARNESS_DIR, 'fake-pi');
export const FAKE_AGY = path.join(HARNESS_DIR, 'fake-agy');

export const TEST_TIMEOUT_MS = 60_000;
export const WAIT_MS = 8_000;

/**
 * Upper bound for "the supervisor reaped the escaped grandchild" polling. The teardown sequence is
 * `grace` (drivers pass 3000 ms) plus the Tier-2 failsafe window (1500 ms) and, on Tier-1, up to two
 * `systemctl --user` exec timeouts (3000 ms each) — i.e. ~4.5 s best-effort and ~9-10 s worst case.
 * A 15 s budget keeps that comfortably inside `TEST_TIMEOUT_MS` while leaving enough head-room for a
 * machine where several suites run in parallel and the event loop is starved.
 */
export const REAP_WAIT_MS = 15_000;

/**
 * Supervisor backend that makes process-tree reaping deterministic inside tests, or `undefined`
 * when the platform has no explicit choice to make.
 *
 * - Linux: `subreaper` — spawns through the `PR_SET_CHILD_SUBREAPER` wrapper, so there is no
 *   transient systemd unit whose name is derived from the test `runId`. With `auto`, a unit
 *   leaked by an earlier killed run (`agent-delegate-<runId>.service`) — or a CONCURRENT suite
 *   using the same runId — makes the spawn fail with "Unit ... was already loaded", which
 *   surfaces as a load-dependent, non-reproducible failure.
 * - Other POSIX platforms: `process_group` — same "no systemd unit" property, and unlike `subreaper`
 *   it does not depend on a python3 wrapper being installed.
 * - win32: `undefined` (no POSIX backend exists; the harness keeps the platform default).
 */
export const DETERMINISTIC_REAP_BACKEND: 'subreaper' | 'process_group' | undefined =
  process.platform === 'linux' ? 'subreaper' : process.platform === 'win32' ? undefined : 'process_group';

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
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'm5-driver@test.local'], { env, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env, stdio: 'ignore' });
}

/**
 * Liveness for test assertions. `process.kill(pid, 0)` ALSO succeeds for an unreaped zombie, so a
 * naive check reports a SIGKILLed-but-not-yet-`wait()`ed descendant as alive and a reap poll can time
 * out purely because the reaper was starved of CPU. On Linux the `/proc` state is authoritative:
 * `Z`/`X`/`x` mean the process is dead and only awaiting reaping. A `/proc` entry that disappeared
 * between the signal and the read means the process is gone as well.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    // ESRCH ⇒ gone; EPERM ⇒ exists but owned by another uid (still alive).
    return getErrnoCode(err) !== 'ESRCH';
  }
  if (process.platform !== 'linux') {
    return true;
  }
  const stat = readProcStat(pid);
  if (stat === null) {
    // `readProcStat` returns null only when the entry cannot be read/parsed: the process is gone.
    return false;
  }
  return !isDeadProcState(stat.state);
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Always evaluate at least once, even when the budget is already exhausted by scheduling delay.
    if (await predicate()) {
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await new Promise((r) => setTimeout(r, Math.min(remaining, 15)));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

/**
 * Asserts that `pid` stays alive for the WHOLE `windowMs`, polling instead of sleeping once and
 * checking at the end. Strictly stronger than `sleep(windowMs); assert(isPidAlive(pid))`: a process
 * that dies at any point inside the window fails immediately, and the poll never overshoots the
 * window by a scheduling delay.
 */
export async function assertStaysAlive(pid: number, windowMs: number, message: string): Promise<void> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    if (!isPidAlive(pid)) {
      throw new Error(`${message} (pid ${pid} died within the ${windowMs}ms observation window)`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return;
    }
    await new Promise((r) => setTimeout(r, Math.min(remaining, 15)));
  }
}

/** Records every `spawnManaged` spec AND handle so argv/env/cwd/runId/timeoutMs/pid can be asserted. */
export class RecordingSupervisor {
  readonly specs: ManagedSpawnSpec[] = [];
  readonly handles: ManagedProcessHandle[] = [];
  constructor(private readonly inner: ProcessSupervisor) {}

  async spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle> {
    this.specs.push(spec);
    const handle = await this.inner.spawnManaged(spec);
    this.handles.push(handle);
    return handle;
  }

  shutdownAll(graceMs?: number): Promise<void> {
    return this.inner.shutdownAll(graceMs);
  }
}

/** Isolated env: HOME/TMPDIR/FAKE_CLI_STATE_DIR under `tmp`, all four fake bins absolute. */
export function buildIsolatedEnv(tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(process.env as NodeJS.ProcessEnv),
    HOME: path.join(tmp, 'home'),
    TMPDIR: path.join(tmp, 'tmp'),
    FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE,
    AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
    AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE,
    AGENT_DELEGATE_PI_BIN: FAKE_PI,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_AGY,
    // Legacy JSON regression coverage for Pi runs under the explicit daemon-startup compat switch
    // (writable Pi turns otherwise REQUIRE a certified RPC approval hook). RPC tests use their own env.
    AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
  };
  // The drivers must never inherit a stale Pi agent dir or Claude config dir from the host.
  delete env['PI_CODING_AGENT_DIR'];
  delete env['CLAUDE_CONFIG_DIR'];
  return env;
}

export interface Harness {
  readonly tmp: string;
  readonly repoDir: string;
  readonly sandboxDir: string;
  readonly supervisor: RecordingSupervisor;
  readonly broker: PermissionBroker;
  readonly mounter: SandboxMounter;
  readonly daemonToken: string;
  readonly env: NodeJS.ProcessEnv;
  readonly pendingIds: string[];
  /**
   * Collision-free runId for this harness: `<label>_<harnessId>_<n>`. The suffix is random per
   * harness (unique across concurrent suite processes, not just within one) and `n` counts per
   * harness, so two turns in the same test also never share a supervisor runId. Tests must assert
   * against the value this returned, never against a literal runId constant.
   */
  runId(label: string): string;
  /**
   * The backend the supervisor actually selects for this harness (same env the children get).
   * Lets a test assert that an explicit override took effect instead of assuming it.
   */
  detectBackend(): ReturnType<ProcessSupervisor['detectBackend']>;
  startMcpServer(): Promise<{ server: McpPermissionServer; url: string; close(): Promise<void> }>;
  cleanup(): Promise<void>;
}

export interface HarnessOptions {
  /**
   * Force the supervisor backend explicitly through the documented
   * `AGENT_DELEGATE_SUPERVISOR_BACKEND` var (read by `ProcessSupervisor.detectBackend` from its base
   * env). DEFAULTS to `DETERMINISTIC_REAP_BACKEND` (win32: no POSIX choice exists, so the platform
   * default stays): with `auto`, a Linux user bus selects Tier-1 systemd and names the transient
   * unit `agent-delegate-<runId>.service` — two concurrent suites (or one leaked unit) then collide
   * and the second spawn fails instantly. Only the single serial `auto`-detection regression test
   * passes `'auto'`, and it uses a harness-unique runId.
   */
  readonly backend?: 'auto' | 'systemd' | 'subreaper' | 'process_group';
}

export async function createHarness(prefix: string, opts: HarnessOptions = {}): Promise<Harness> {
  const tmp = makeTempDir(prefix);
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'fake-state'), { recursive: true });
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const env = buildIsolatedEnv(tmp);
  // Default to the deterministic backend: `auto` on a Linux user bus selects Tier-1 systemd, whose
  // transient unit name is derived from the runId — two concurrent suites (or a unit leaked by a
  // killed run) then collide and the spawn fails with "Unit ... was already loaded". Explicit
  // backend values (including the single serial `'auto'` detection test) still win.
  const backend = opts.backend ?? DETERMINISTIC_REAP_BACKEND;
  if (backend !== undefined) {
    env['AGENT_DELEGATE_SUPERVISOR_BACKEND'] = backend;
  }
  const inner = new ProcessSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    env,
  });
  const supervisor = new RecordingSupervisor(inner);
  const pendingIds: string[] = [];
  const broker = new PermissionBroker({
    repository: store.repos.permissionRequests,
    onEvent: (ev) => {
      if (ev.type === 'permission_requested') {
        pendingIds.push(ev.requestId);
      }
    },
  });
  const mounter = new SandboxMounter({ statePaths: paths, daemonToken });
  const harnessId = randomBytes(4).toString('hex');
  let runSeq = 0;
  return {
    tmp,
    repoDir,
    sandboxDir: path.join(tmp, 'sandbox', 'sess_driver'),
    supervisor,
    broker,
    mounter,
    daemonToken,
    // The SAME object handed to `ProcessSupervisor`, so a driver spec env is identity-equal to it
    // (`assert.equal(spec.env, h.env)`) and the forced backend is visible to every child.
    env,
    pendingIds,
    runId(label: string): string {
      runSeq += 1;
      // `<label>_<8 hex>_<n>`: unique across harnesses, processes AND turns in the same test.
      return `${label}_${harnessId}_${String(runSeq)}`;
    },
    detectBackend: () => inner.detectBackend(),
    async startMcpServer() {
      const server = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const httpServer = http.createServer((req, res) => {
        void server.handleNodeRequest(req, res);
      });
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;
      return {
        server,
        url: `http://127.0.0.1:${port}/mcp`,
        close: async () => {
          server.close();
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        },
      };
    },
    async cleanup() {
      await inner.shutdownAll();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    },
  };
}

export async function collect(handle: { events: AsyncIterable<CanonicalAgentEvent> }): Promise<CanonicalAgentEvent[]> {
  const out: CanonicalAgentEvent[] = [];
  for await (const ev of handle.events) {
    out.push(ev);
  }
  return out;
}

export function types(events: readonly { type: string }[]): string[] {
  return events.map((e) => e.type);
}

export type ToolFinished = Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }>;
export type TurnFailed = Extract<CanonicalAgentEvent, { type: 'turn_failed' }>;
export type ToolStarted = Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>;
export type ToolUpdated = Extract<CanonicalAgentEvent, { type: 'tool_call_updated' }>;

/** Best-effort SIGKILL of tracked orphan pids in a test `finally`. */
export function killOrphans(orphans: readonly number[]): void {
  for (const pid of orphans) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already reaped.
    }
  }
}

/**
 * Mounter seam that runs `onAfterBaseline` exactly once, AFTER the real baseline capture and BEFORE
 * the real post-turn verification. Both methods delegate to the real `SandboxMounter`, so the
 * verification itself is unchanged — only the moment at which a simulated agent edit lands becomes
 * deterministic (a wall-clock race against a fast fake CLI is not a product behavior).
 */
export function mounterWithEditAfterBaseline(
  real: SandboxMounter,
  onAfterBaseline: () => void,
): Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'> {
  let applied = false;
  return {
    captureWorkspaceBaseline: async (cwd, opts) => {
      const baseline = await real.captureWorkspaceBaseline(cwd, opts);
      if (!applied) {
        applied = true;
        onAfterBaseline();
      }
      return baseline;
    },
    verifyAllowPaths: (cwd, baseline, allowPaths, opts) =>
      real.verifyAllowPaths(cwd, baseline, allowPaths, opts),
  };
}

/**
 * Structural mounter stub (no filesystem access) whose `verifyAllowPaths` always reports the
 * given paths as out-of-scope. Fully typed so it satisfies the drivers' `DriverMounter` seam.
 */
export function outOfScopeMounterStub(cwd: string, outOfScopePaths: readonly string[]): DriverMounterLike {
  const baseline: WorkspaceBaseline = {
    mode: 'git',
    cwd,
    realCwd: cwd,
    gitTopLevel: cwd,
    gitDir: path.join(cwd, '.git'),
    gitCommonDir: path.join(cwd, '.git'),
    headCommit: '0000000000000000000000000000000000000000',
    headRef: 'refs/heads/main',
    refsDigest: null,
    gitStatusClean: true,
    gitEntries: new Map(),
    gitMetadataHashes: new Map(),
    nestedGitEntries: new Map(),
    nestedGitScanTruncated: false,
    nestedGitNonNodeModulesTruncated: false,
    directoryEntries: new Map(),
    capturedAt: '2026-01-01T00:00:00.000Z',
  };
  const verification: AllowPathsVerificationResult = {
    ok: false,
    mode: 'git',
    gitStatusClean: false,
    headChanged: false,
    changedPaths: [...outOfScopePaths],
    outOfScopePaths: [...outOfScopePaths],
    violations: outOfScopePaths.map((p) => ({ path: p, reason: 'outside_allow_paths' as const, message: `outside allow_paths: ${p}` })),
  };
  return {
    captureWorkspaceBaseline: () => Promise.resolve(baseline),
    verifyAllowPaths: () => Promise.resolve(verification),
  };
}

type DriverMounterLike = Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;
