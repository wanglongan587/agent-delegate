import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import { buildIsolatedEnv, initGitRepo, makeTempDir } from './fake-bins.js';

export const TEST_TIMEOUT_MS = 60_000;
export const WAIT_MS = 8_000;
export const REAP_WAIT_MS = 15_000;

export const DETERMINISTIC_REAP_BACKEND: 'subreaper' | 'process_group' | undefined =
  process.platform === 'linux'
    ? 'subreaper'
    : process.platform === 'win32'
      ? undefined
      : 'process_group';

export const LIVE_DETERMINISTIC_REAP_BACKEND = DETERMINISTIC_REAP_BACKEND;

function isLinuxDeadProcState(pid: number): boolean | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return true;
    const after = raw.slice(closeParen + 1).trim();
    const state = after[0] ?? '';
    return state === 'Z' || state === 'X' || state === 'x';
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code =
      err !== null && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : undefined;
    return code !== 'ESRCH';
  }
  if (process.platform !== 'linux') {
    return true;
  }
  const dead = isLinuxDeadProcState(pid);
  if (dead === null) {
    return false;
  }
  return !dead;
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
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

export async function assertStaysAlive(
  pid: number,
  windowMs: number,
  message: string,
): Promise<void> {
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

export class RecordingSupervisor<TSpec = unknown, THandle = unknown> {
  readonly specs: TSpec[] = [];
  readonly handles: THandle[] = [];

  constructor(
    private readonly inner: {
      spawnManaged(spec: TSpec): Promise<THandle>;
      shutdownAll(graceMs?: number): Promise<void>;
    },
  ) {}

  async spawnManaged(spec: TSpec): Promise<THandle> {
    this.specs.push(spec);
    const handle = await this.inner.spawnManaged(spec);
    this.handles.push(handle);
    return handle;
  }

  shutdownAll(graceMs?: number): Promise<void> {
    return this.inner.shutdownAll(graceMs);
  }
}

export async function collect(handle: {
  events: AsyncIterable<CanonicalAgentEvent>;
}): Promise<CanonicalAgentEvent[]> {
  const out: CanonicalAgentEvent[] = [];
  for await (const ev of handle.events) {
    out.push(ev);
  }
  return out;
}

export async function collectEvents<T>(events: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const ev of events) {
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

export function killOrphans(orphans: readonly number[]): void {
  for (const pid of orphans) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already reaped.
    }
  }
}

export interface MounterSeamLike<
  TBaseline = unknown,
  TVerification = unknown,
  TCaptureOpts = unknown,
  TVerifyOpts = unknown,
> {
  captureWorkspaceBaseline(cwd: string, opts?: TCaptureOpts): Promise<TBaseline>;
  verifyAllowPaths(
    cwd: string,
    baseline: TBaseline,
    allowPaths: readonly string[],
    opts?: TVerifyOpts,
  ): Promise<TVerification>;
}

export function mounterWithEditAfterBaseline<
  TMounter extends MounterSeamLike<TBaseline, TVerification, TCaptureOpts, TVerifyOpts>,
  TBaseline = Awaited<ReturnType<TMounter['captureWorkspaceBaseline']>>,
  TVerification = Awaited<ReturnType<TMounter['verifyAllowPaths']>>,
  TCaptureOpts = Parameters<TMounter['captureWorkspaceBaseline']>[1],
  TVerifyOpts = Parameters<TMounter['verifyAllowPaths']>[3],
>(
  real: TMounter,
  onAfterBaseline: () => void,
): Pick<TMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'> {
  let applied = false;
  return {
    captureWorkspaceBaseline: (async (cwd: string, opts?: TCaptureOpts) => {
      const baseline = await real.captureWorkspaceBaseline(cwd, opts);
      if (!applied) {
        applied = true;
        onAfterBaseline();
      }
      return baseline;
    }) as TMounter['captureWorkspaceBaseline'],
    verifyAllowPaths: ((
      cwd: string,
      baseline: TBaseline,
      allowPaths: readonly string[],
      opts?: TVerifyOpts,
    ) => real.verifyAllowPaths(cwd, baseline, allowPaths, opts)) as TMounter['verifyAllowPaths'],
  };
}

export function createVerifyResultMounter<TMounter extends object, TVerification>(
  real: TMounter,
  verification: TVerification,
): TMounter {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'verifyAllowPaths') {
        return () => Promise.resolve(verification);
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

export function outOfScopeMounterStub(cwd: string, outOfScopePaths: readonly string[]) {
  const baseline = {
    mode: 'git' as const,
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
  const verification = {
    ok: false,
    mode: 'git' as const,
    gitStatusClean: false,
    headChanged: false,
    changedPaths: [...outOfScopePaths],
    outOfScopePaths: [...outOfScopePaths],
    violations: outOfScopePaths.map((p) => ({
      path: p,
      reason: 'outside_allow_paths' as const,
      message: `outside allow_paths: ${p}`,
    })),
  };
  return {
    captureWorkspaceBaseline: () => Promise.resolve(baseline),
    verifyAllowPaths: () => Promise.resolve(verification),
  };
}

export interface HarnessOptions {
  readonly backend?: 'auto' | 'systemd' | 'subreaper' | 'process_group';
}

export interface DriverHarness<
  TSpec,
  THandle,
  TBackend,
  TBroker,
  TMounter,
  TMcpServer extends {
    handleNodeRequest(req: http.IncomingMessage, res: http.ServerResponse): unknown;
    close(): void;
  },
> {
  readonly tmp: string;
  readonly repoDir: string;
  readonly sandboxDir: string;
  readonly supervisor: RecordingSupervisor<TSpec, THandle>;
  readonly broker: TBroker;
  readonly mounter: TMounter;
  readonly daemonToken: string;
  readonly env: NodeJS.ProcessEnv;
  readonly pendingIds: string[];
  runId(label: string): string;
  detectBackend(): TBackend;
  startMcpServer(): Promise<{ server: TMcpServer; url: string; close(): Promise<void> }>;
  cleanup(): Promise<void>;
}

export interface DriverHarnessDeps<
  TPaths,
  TStore extends {
    readonly repos: { readonly processRuns: unknown; readonly permissionRequests: unknown };
    close(): void;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TInnerSupervisor extends {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    spawnManaged(spec: any): Promise<any>;
    shutdownAll(graceMs?: number): Promise<void>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    detectBackend(): any;
  },
  TBroker,
  TMounter,
  TMcpServer extends {
    handleNodeRequest(req: http.IncomingMessage, res: http.ServerResponse): unknown;
    close(): void;
  },
> {
  initializeStateRoot(stateDir: string): { paths: TPaths; daemonToken: string };
  createMemoryStore(): TStore;
  createSupervisor(args: {
    statePaths: TPaths;
    processRunsRepo: TStore['repos']['processRuns'];
    env: NodeJS.ProcessEnv;
  }): TInnerSupervisor;
  createBroker(args: {
    repository: TStore['repos']['permissionRequests'];
    onPermissionRequested: (requestId: string) => void;
  }): TBroker;
  createMounter(args: { statePaths: TPaths; daemonToken: string }): TMounter;
  createMcpServer(args: { permissionBroker: TBroker; daemonToken: string }): TMcpServer;
}

export async function createDriverHarnessWith<
  TPaths,
  TStore extends {
    readonly repos: { readonly processRuns: unknown; readonly permissionRequests: unknown };
    close(): void;
  },
  TInnerSupervisor extends {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    spawnManaged(spec: any): Promise<any>;
    shutdownAll(graceMs?: number): Promise<void>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    detectBackend(): any;
  },
  TBroker,
  TMounter,
  TMcpServer extends {
    handleNodeRequest(req: http.IncomingMessage, res: http.ServerResponse): unknown;
    close(): void;
  },
>(
  deps: DriverHarnessDeps<TPaths, TStore, TInnerSupervisor, TBroker, TMounter, TMcpServer>,
  prefix: string,
  opts: HarnessOptions = {},
): Promise<
  DriverHarness<
    Parameters<TInnerSupervisor['spawnManaged']>[0],
    Awaited<ReturnType<TInnerSupervisor['spawnManaged']>>,
    ReturnType<TInnerSupervisor['detectBackend']>,
    TBroker,
    TMounter,
    TMcpServer
  >
> {
  type TSpec = Parameters<TInnerSupervisor['spawnManaged']>[0];
  type THandle = Awaited<ReturnType<TInnerSupervisor['spawnManaged']>>;
  const tmp = makeTempDir(prefix);
  for (const sub of ['home', 'tmp', 'fake-state']) {
    fs.mkdirSync(path.join(tmp, sub), { recursive: true });
  }
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const { paths, daemonToken } = deps.initializeStateRoot(path.join(tmp, 'state'));
  const store = deps.createMemoryStore();
  const env = buildIsolatedEnv(tmp);
  const backend = opts.backend ?? DETERMINISTIC_REAP_BACKEND;
  if (backend !== undefined) {
    env['AGENT_DELEGATE_SUPERVISOR_BACKEND'] = backend;
  }
  const inner = deps.createSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    env,
  });
  const supervisor = new RecordingSupervisor<TSpec, THandle>(inner);
  const pendingIds: string[] = [];
  const broker = deps.createBroker({
    repository: store.repos.permissionRequests,
    onPermissionRequested: (requestId) => {
      pendingIds.push(requestId);
    },
  });
  const mounter = deps.createMounter({ statePaths: paths, daemonToken });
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
    env,
    pendingIds,
    runId(label: string): string {
      runSeq += 1;
      return `${label}_${harnessId}_${String(runSeq)}`;
    },
    detectBackend: () => inner.detectBackend(),
    async startMcpServer() {
      const server = deps.createMcpServer({ permissionBroker: broker, daemonToken });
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

export interface RecordedSpawn<TSpec = unknown> {
  readonly spec: Readonly<TSpec>;
}

export interface LiveHarness<TPaths, TStore, TSupervisor, TMounter, TMounterOpts, TBroker, TSpec> {
  readonly tmp: string;
  readonly repoDir: string;
  readonly home: string;
  readonly codexHome: string;
  readonly opencodeConfigDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly paths: TPaths;
  readonly store: TStore;
  readonly supervisor: TSupervisor;
  readonly mounter: TMounter;
  readonly mounterOptions: TMounterOpts;
  readonly broker: TBroker;
  readonly spawns: RecordedSpawn<TSpec>[];
  readonly orphanPids: number[];
  runId(label: string): string;
  cleanup(): Promise<void>;
}

export interface LiveHarnessDeps<
  TPaths,
  TStore extends {
    readonly repos: { readonly processRuns: unknown; readonly permissionRequests: unknown };
    close(): void;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TSupervisor extends {
    spawnManaged(spec: any): Promise<any>;
    shutdownAll(graceMs?: number): Promise<void>;
  },
  TMounterOpts,
  TMounter,
  TBroker extends { disposeAll(reason: string): void },
> {
  initializeStateRoot(stateDir: string): { paths: TPaths; daemonToken: string };
  createMemoryStore(): TStore;
  createSupervisor(args: {
    statePaths: TPaths;
    processRunsRepo: TStore['repos']['processRuns'];
    backend?: 'auto' | 'systemd' | 'subreaper' | 'process_group';
  }): TSupervisor;
  createMounter(args: { statePaths: TPaths; daemonToken: string; userHomeDir: string }): {
    mounter: TMounter;
    mounterOptions: TMounterOpts;
  };
  createBroker(repository: TStore['repos']['permissionRequests']): TBroker;
}

export function createLiveHarnessWith<
  TPaths,
  TStore extends {
    readonly repos: { readonly processRuns: unknown; readonly permissionRequests: unknown };
    close(): void;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TSupervisor extends {
    spawnManaged(spec: any): Promise<any>;
    shutdownAll(graceMs?: number): Promise<void>;
  },
  TMounterOpts,
  TMounter,
  TBroker extends { disposeAll(reason: string): void },
>(
  deps: LiveHarnessDeps<TPaths, TStore, TSupervisor, TMounterOpts, TMounter, TBroker>,
  prefix: string,
  supervisorOptions: HarnessOptions = {},
): LiveHarness<
  TPaths,
  TStore,
  TSupervisor,
  TMounter,
  TMounterOpts,
  TBroker,
  Parameters<TSupervisor['spawnManaged']>[0]
> {
  type TSpec = Parameters<TSupervisor['spawnManaged']>[0];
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
  const { paths, daemonToken } = deps.initializeStateRoot(path.join(tmp, 'state'));
  const store = deps.createMemoryStore();
  const spawns: RecordedSpawn<TSpec>[] = [];
  const backend = supervisorOptions.backend ?? LIVE_DETERMINISTIC_REAP_BACKEND;
  const realSupervisor = deps.createSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    ...(backend !== undefined ? { backend } : {}),
  });
  const supervisor = new Proxy(realSupervisor, {
    get(target, prop) {
      if (prop === 'spawnManaged') {
        return async (spec: TSpec) => {
          spawns.push({ spec });
          return target.spawnManaged(spec);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as TSupervisor;
  const { mounter, mounterOptions } = deps.createMounter({
    statePaths: paths,
    daemonToken,
    userHomeDir: home,
  });
  const broker = deps.createBroker(store.repos.permissionRequests);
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
      return `${label}_${harnessId}_${String(runSeq)}`;
    },
    async cleanup(): Promise<void> {
      await supervisor.shutdownAll();
      broker.disposeAll('test cleanup');
      store.close();
      killOrphans(orphanPids);
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}
