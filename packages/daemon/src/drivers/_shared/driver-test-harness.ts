/**
 * Shared LIVE test harness for the ClaudeCodeDriver / PiDriver test files (fake CLIs only).
 * NOT part of the `_shared` runtime API (not exported from `index.ts`): it exists so both
 * driver test suites share one isolated-HOME / fake-bin / git-repo / supervisor-recorder setup.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalAgentEvent } from '@agent-delegate/shared';
import { fileURLToPath } from 'node:url';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../db/index.js';
import { SandboxMounter, type AllowPathsVerificationResult, type WorkspaceBaseline } from '../../sandbox/index.js';
import {
  ProcessSupervisor,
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

export const TEST_TIMEOUT_MS = 60_000;
export const WAIT_MS = 8_000;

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

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

/** Records every `spawnManaged` spec so argv/env/cwd/runId/timeoutMs can be asserted exactly. */
export class RecordingSupervisor {
  readonly specs: ManagedSpawnSpec[] = [];
  constructor(private readonly inner: ProcessSupervisor) {}

  spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle> {
    this.specs.push(spec);
    return this.inner.spawnManaged(spec);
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
  startMcpServer(): Promise<{ server: McpPermissionServer; url: string; close(): Promise<void> }>;
  cleanup(): Promise<void>;
}

export async function createHarness(prefix: string): Promise<Harness> {
  const tmp = makeTempDir(prefix);
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'fake-state'), { recursive: true });
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const inner = new ProcessSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    env: buildIsolatedEnv(tmp),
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
  return {
    tmp,
    repoDir,
    sandboxDir: path.join(tmp, 'sandbox', 'sess_driver'),
    supervisor,
    broker,
    mounter,
    daemonToken,
    env: buildIsolatedEnv(tmp),
    pendingIds,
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
      fs.rmSync(tmp, { recursive: true, force: true });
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
