import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DriverRunDetailResponseSchema,
  DEFAULT_DRIVER_CAPABILITIES,
  type CanonicalAgentEvent,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import {
  buildIsolatedEnv,
  DETERMINISTIC_REAP_BACKEND,
  initGitRepo,
  isPidAlive,
  makeTempDir,
  waitForCondition,
} from '@agent-delegate/test-kit';
import { PiDriver } from '../../adapters/drivers/pi/pi-driver.js';
import type { PiRpcCertification } from '../../adapters/drivers/pi/pi-rpc-capability-probe.js';
import { TurnSnapshotService } from '../../adapters/git-overlay/turn-snapshot-service.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../../adapters/supervisor/index.js';
import {
  DriverRunService,
  type AfterWritableTurnContext,
  type BeforeWritableTurnContext,
} from '../../application/runs/index.js';

const T = { timeout: 90_000 };

const CERT_OK: PiRpcCertification = {
  certified: true,
  mcpSupported: true,
  reasons: [],
  key: 'svc-rpc-key',
  flags: { noContextFiles: true, noApprove: true, builtinMcp: true },
  version: 'fake',
  durationMs: 0,
};

interface ServiceRig {
  readonly tmp: string;
  readonly repoDir: string;
  readonly paths: ReturnType<typeof initializeStateRoot>['paths'];
  readonly store: SqliteStore;
  readonly broker: PermissionBroker;
  readonly service: DriverRunService;
  readonly driver: PiDriver;
  readonly registry: DriverRegistry;
  readonly env: NodeJS.ProcessEnv;
  script(s: unknown): void;
  execs(): Array<Record<string, unknown>>;
  spawns(): Array<Record<string, unknown>>;
  cleanup(): Promise<void>;
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function makeServiceRig(
  opts: {
    keepCompletedSessions?: boolean;
    persistentSessionPool?: boolean;
    onVerifyAllowPaths?: () => void;
    onBeforeWritableTurn?: (ctx: BeforeWritableTurnContext) => Promise<void> | void;
    onAfterWritableTurn?: (ctx: AfterWritableTurnContext) => Promise<void> | void;
    extraDrivers?: readonly AgentDriver[];
  } = {},
): Promise<ServiceRig> {
  const tmp = makeTempDir('ad-pi-svc-');
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'fake-state'), { recursive: true });
  const repoDir = path.join(tmp, 'repo');
  initGitRepo(repoDir);
  const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const scriptFile = path.join(tmp, 'rpc-script.json');
  const stdinLog = path.join(tmp, 'stdin.log');
  const execLog = path.join(tmp, 'exec.log');
  const spawnLog = path.join(tmp, 'spawn.log');
  const env: NodeJS.ProcessEnv = {
    ...buildIsolatedEnv(tmp),
    ...(DETERMINISTIC_REAP_BACKEND !== undefined
      ? { AGENT_DELEGATE_SUPERVISOR_BACKEND: DETERMINISTIC_REAP_BACKEND }
      : {}),
    FAKE_PI_RPC: '1',
    FAKE_PI_RPC_SCRIPT: scriptFile,
    FAKE_PI_STDIN_LOG: stdinLog,
    FAKE_PI_EXEC_LOG: execLog,
    FAKE_PI_SPAWN_LOG: spawnLog,
    PI_OFFLINE: '1',
  };
  fs.writeFileSync(scriptFile, JSON.stringify({ options: {}, turns: [{ steps: [] }] }));

  const supervisor = new ProcessSupervisor({
    statePaths: paths,
    processRunsRepo: store.repos.processRuns,
    env,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const baseMounter = new SessionOverlay({ statePaths: paths, daemonToken });
  let mounter = baseMounter;
  if (opts.onVerifyAllowPaths !== undefined) {
    const origVerify = baseMounter.verifyAllowPaths.bind(baseMounter);
    mounter = new Proxy(baseMounter, {
      get(target, prop, receiver) {
        if (prop === 'verifyAllowPaths') {
          return async (...args: Parameters<typeof origVerify>) => {
            const res = await origVerify(...args);
            opts.onVerifyAllowPaths!();
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  const bus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
  const mcp = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  let service!: DriverRunService;
  const driver = new PiDriver({
    supervisor,
    broker,
    mounter,
    env,
    ...(opts.persistentSessionPool !== undefined
      ? { persistentSessionPool: opts.persistentSessionPool }
      : {}),
    onProcessSpawned: (info) => service.handleProcessSpawned(info),
    rpcCertifier: async () => CERT_OK,
    rpcTimeouts: {
      handshakeMs: 5_000,
      commandMs: 5_000,
      abortWaitMs: 300,
      exitWaitMs: 300,
      graceMs: 500,
    },
    assetDir: path.join(tmp, 'assets'),
  });
  const registry = new DriverRegistry();
  registry.register(driver);
  for (const extra of opts.extraDrivers ?? []) {
    registry.register(extra);
  }

  service = new DriverRunService({
    localFs: nodeLocalFs,
    registry,
    mounter,
    permissionBroker: broker,
    mcpServer: mcp,
    eventBus: bus,
    getBaseUrl: () => 'http://127.0.0.1:0',
    daemonToken: 'test-token',
    workspacesRepo: store.repos.workspaces,
    statePaths: paths,
    defaultCwd: repoDir,
    env,
    userHomeDir: path.join(tmp, 'home'),
    keepCompletedSessions: opts.keepCompletedSessions ?? true,
    ...(opts.onBeforeWritableTurn !== undefined
      ? { onBeforeWritableTurn: opts.onBeforeWritableTurn }
      : {}),
    ...(opts.onAfterWritableTurn !== undefined
      ? { onAfterWritableTurn: opts.onAfterWritableTurn }
      : {}),
  });

  return {
    tmp,
    repoDir,
    paths,
    store,
    broker,
    service,
    driver,
    registry,
    env,
    script: (s) => fs.writeFileSync(scriptFile, JSON.stringify(s)),
    execs: () => readJsonl(execLog),
    spawns: () => readJsonl(spawnLog),
    async cleanup() {
      await service.disposeAll();
      mcp.close();
      await bus.close();
      try {
        store.close();
      } catch {
        // May already be closed by closed-DB test.
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function bashStep(id: string, targetFile: string, cmd?: string): Record<string, unknown> {
  return {
    type: 'tool',
    id,
    name: 'bash',
    args: { command: cmd ?? `echo ok > ${targetFile}` },
    effect: { writeFile: { path: targetFile, content: 'ran\n' } },
  };
}

describe('DriverRunService + Pi RPC integration (T13, T21, R4, API passthrough)', () => {
  it(
    'propagates executionMode=rpc-hook to service.get() and DriverRunDetailResponseSchema; policyFailureKind on deny and ungated',
    T,
    async () => {
      const rig = await makeServiceRig();
      try {
        const target = path.join(rig.repoDir, 'denied.txt');
        rig.script({ turns: [{ steps: [bashStep('call_1', target)] }] });
        const started = await rig.service.create({
          adapterId: 'pi',
          prompt: 'go',
          cwd: rig.repoDir,
          trustMode: 'strict',
        });
        await waitForCondition(
          () =>
            rig.service.listPermissions({ runId: started.runId, status: 'pending' }).length === 1,
          15_000,
        );
        const req = rig.service.listPermissions({ runId: started.runId, status: 'pending' })[0]!;
        const resolved = rig.service.resolvePermission(req.requestId, 'deny', 'nope');
        assert.equal(resolved.status, 'resolved');

        const comp = await rig.service.waitForRun(started.runId);
        assert.equal(comp.status, 'failed');
        assert.equal(comp.policyFailureKind, 'permission_denied');
        assert.equal(rig.execs().length, 0);
        assert.equal(fs.existsSync(target), false);

        const detail = rig.service.get(started.runId);
        assert.ok(detail);
        const parsed = DriverRunDetailResponseSchema.parse(detail);
        assert.equal(parsed.executionMode, 'rpc-hook');

        // Ungated tool execution surfaces policyFailureKind = 'ungated_tool_execution'.
        rig.script({
          turns: [
            {
              steps: [
                {
                  type: 'tool',
                  id: 'call_ungated',
                  name: 'bash',
                  args: { command: 'echo bypass' },
                  skipHook: true,
                },
              ],
            },
          ],
        });
        const started2 = await rig.service.create({
          adapterId: 'pi',
          prompt: 'go2',
          cwd: rig.repoDir,
          trustMode: 'strict',
        });
        const comp2 = await rig.service.waitForRun(started2.runId);
        assert.equal(comp2.status, 'failed');
        assert.equal(comp2.policyFailureKind, 'ungated_tool_execution');
        assert.equal(rig.service.get(started2.runId)?.executionMode, 'rpc-hook');
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'T13: two concurrent Pi RPC runs on different sessions stay isolated when run A aborts',
    T,
    async () => {
      const rig = await makeServiceRig();
      try {
        const targetB = path.join(rig.repoDir, 'b.txt');
        rig.script({
          turns: [{ steps: [bashStep('call_1', targetB, 'echo run-b')] }],
        });
        const runA = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_iso_a',
          prompt: 'turn A',
          cwd: rig.repoDir,
          allowPaths: ['b.txt'],
          trustMode: 'strict',
        });
        const runB = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_iso_b',
          prompt: 'turn B',
          cwd: rig.repoDir,
          allowPaths: ['b.txt'],
          trustMode: 'strict',
        });
        await waitForCondition(
          () =>
            rig.service.listPermissions({ runId: runA.runId, status: 'pending' }).length === 1 &&
            rig.service.listPermissions({ runId: runB.runId, status: 'pending' }).length === 1,
          15_000,
        );
        const reqA = rig.service.listPermissions({ runId: runA.runId, status: 'pending' })[0]!;
        const reqB = rig.service.listPermissions({ runId: runB.runId, status: 'pending' })[0]!;
        assert.notEqual(reqA.requestId, reqB.requestId);

        // Abort A: B's pending request must remain live and answerable!
        const abortRes = await rig.service.abort(runA.runId);
        assert.equal(abortRes.aborted, true);
        const compA = await rig.service.waitForRun(runA.runId);
        assert.equal(compA.status, 'aborted');
        assert.equal(rig.broker.hasPending(reqA.requestId), false);
        assert.equal(
          rig.broker.hasPending(reqB.requestId),
          true,
          'run B waiter survived run A abort',
        );
        assert.equal(rig.driver.isPermissionRequestLive(reqB.requestId), true);

        // Resolve B with allow_once → B executes once and completes.
        assert.equal(
          rig.service.resolvePermission(reqB.requestId, 'allow_once').status,
          'resolved',
        );
        const compB = await rig.service.waitForRun(runB.runId);
        assert.equal(compB.status, 'completed');
        assert.equal(rig.execs().length, 1);
        assert.equal(fs.existsSync(targetB), true);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'T21: allow_session cache hit/miss, late non-live rejection (no grant created), and closed-DB bounded resolve',
    T,
    async () => {
      const rig = await makeServiceRig({ keepCompletedSessions: true });
      try {
        const f1 = path.join(rig.repoDir, 'hit.txt');
        const f2 = path.join(rig.repoDir, 'miss.txt');
        rig.script({
          turns: [
            {
              steps: [
                bashStep('call_1', f1, 'echo same-cmd'),
                bashStep('call_2', f1, 'echo same-cmd'),
                bashStep('call_3', f2, 'echo different-cmd'),
              ],
            },
          ],
        });
        const run = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_t21',
          prompt: 'allow_session test',
          cwd: rig.repoDir,
          allowPaths: ['hit.txt', 'miss.txt'],
          trustMode: 'strict',
        });
        // First call prompts → resolve with allow_session.
        await waitForCondition(
          () => rig.service.listPermissions({ runId: run.runId, status: 'pending' }).length === 1,
          15_000,
        );
        const firstReq = rig.service.listPermissions({ runId: run.runId, status: 'pending' })[0]!;
        assert.equal(
          rig.service.resolvePermission(firstReq.requestId, 'allow_session').status,
          'resolved',
        );

        // Second call has identical command → cache hit (no new broker row); third call differs → new prompt.
        await waitForCondition(
          () => rig.service.listPermissions({ runId: run.runId, status: 'pending' }).length === 1,
          15_000,
        );
        const allSoFar = rig.service.listPermissions({ runId: run.runId });
        assert.equal(
          allSoFar.length,
          2,
          'second identical call hit cache without creating a broker row',
        );
        const thirdReq = allSoFar.find((r) => r.status === 'pending')!;
        assert.notEqual(thirdReq.requestId, firstReq.requestId);
        assert.equal(
          rig.service.resolvePermission(thirdReq.requestId, 'allow_once').status,
          'resolved',
        );

        const comp = await rig.service.waitForRun(run.runId);
        assert.equal(comp.status, 'completed');
        assert.equal(rig.execs().length, 3);

        // Late allow_session on a non-live persisted pending row: must expire, return already_resolved,
        // and NOT create a session grant.
        const staleRow = rig.store.repos.permissionRequests.create({
          id: 'perm_stale_late',
          runId: run.runId,
          sessionId: 'sess_late_guard',
          adapterId: 'pi',
          toolName: 'bash',
          category: 'bash',
          description: 'echo danger',
          command: 'echo danger',
          rawInput: { command: 'echo danger' },
          status: 'pending',
        });
        const lateRes = rig.service.resolvePermission(staleRow.id, 'allow_session');
        assert.equal(lateRes.status, 'already_resolved');
        assert.equal(rig.store.repos.permissionRequests.findById(staleRow.id)?.status, 'expired');

        // Verify no session grant was created for sess_late_guard (pre-aborted signal checks cache first).
        const ac = new AbortController();
        ac.abort();
        const probeGrant = await rig.broker.requestApproval({
          runId: run.runId,
          sessionId: 'sess_late_guard',
          adapterId: 'pi',
          toolName: 'bash',
          category: 'bash',
          description: 'echo danger',
          command: 'echo danger',
          rawInput: { command: 'echo danger' },
          signal: ac.signal,
        });
        assert.equal(
          probeGrant.fromSessionCache,
          false,
          'late allow_session must never create a session grant',
        );

        // Closed-DB safety: resolvePermission never throws after SQLite is closed.
        await rig.service.disposeAll();
        rig.store.close();
        const closedRes = rig.service.resolvePermission('perm_nonexistent', 'allow_session');
        assert.equal(closedRes.status, 'not_found');
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'R4: same sessionPath serializes across post-turn audit and re-captures baseline for run 2',
    T,
    async () => {
      const timeline: string[] = [];
      const rig = await makeServiceRig({
        keepCompletedSessions: true,
        onVerifyAllowPaths: () => {
          timeline.push(`verify:spawns=${String(rig.spawns().length)}`);
        },
      });
      try {
        fs.mkdirSync(path.join(rig.repoDir, 'r1'), { recursive: true });
        fs.mkdirSync(path.join(rig.repoDir, 'r2'), { recursive: true });
        const file1 = path.join(rig.repoDir, 'r1', 'one.txt');
        const file2 = path.join(rig.repoDir, 'r2', 'two.txt');

        // Run 1 writes r1/one.txt (only allowed in r1/).
        rig.script({
          turns: [{ steps: [{ type: 'delay', ms: 250 }, bashStep('call_1', file1, 'echo one')] }],
        });
        const run1 = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_r4_serial',
          prompt: 'first',
          cwd: rig.repoDir,
          allowPaths: ['r1'],
          trustMode: 'full_trust',
        });
        await waitForCondition(() => rig.spawns().length >= 1, 15_000);

        // Update script for Run 2 (writes r2/two.txt, ONLY allowed in r2/).
        // If Run 2 captured its baseline before Run 1 wrote r1/one.txt and didn't re-capture after
        // acquiring the session lock, Run 2's allowPaths=['r2'] audit would fail seeing r1/one.txt!
        // And if Run 2 spawned before Run 1's verifyAllowPaths ran, Run 1's allowPaths=['r1'] audit
        // would fail seeing r2/two.txt!
        rig.script({ turns: [{ steps: [bashStep('call_2', file2, 'echo two')] }] });
        const run2 = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_r4_serial',
          prompt: 'second',
          cwd: rig.repoDir,
          allowPaths: ['r2'],
          trustMode: 'full_trust',
        });

        const [comp1, comp2] = await Promise.all([
          rig.service.waitForRun(run1.runId),
          rig.service.waitForRun(run2.runId),
        ]);
        assert.equal(comp1.status, 'completed', `run1 error: ${comp1.error ?? ''}`);
        assert.equal(comp2.status, 'completed', `run2 error: ${comp2.error ?? ''}`);
        assert.equal(fs.existsSync(file1), true);
        assert.equal(fs.existsSync(file2), true);
        assert.equal(timeline.length >= 2, true);
        // Run 1's verifyAllowPaths MUST have completed while only 1 process had been spawned!
        assert.equal(
          timeline[0],
          'verify:spawns=1',
          `expected run 2 spawn after run 1 verify; got ${JSON.stringify(timeline)}`,
        );
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'aligns onBeforeWritableTurn after same-session queue release so Run 2 baseline includes Run 1 edits; non-queued and non-Pi keep single call',
    T,
    async () => {
      const timeline: string[] = [];
      let turnSnapshots!: TurnSnapshotService;
      const beforeSeenFile1: Record<string, boolean> = {};
      const postMetas = new Map<string, { beforeTreeOid: string; afterTreeOid: string }>();

      const nonSlotDriver: AgentDriver = {
        adapterId: 'codex',
        capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.codex },
        async probe() {
          return {
            adapterId: 'codex',
            installed: true,
            executablePath: '/bin/codex',
            version: '1.0.0',
            authStatus: 'authenticated',
            availableModels: [],
            capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.codex },
          };
        },
        startTurn(req: DriverTurnRequest): DriverTurnHandle {
          timeline.push(`codex_start:${req.runId}`);
          const evs: CanonicalAgentEvent[] = [
            createCanonicalEvent({
              type: 'turn_started',
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'codex',
              timestamp: new Date().toISOString(),
            }),
            createCanonicalEvent({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'codex',
              nativeSessionId: 'codex_native_1',
              durationMs: 1,
              timestamp: new Date().toISOString(),
            }),
          ];
          const result: Promise<DriverTurnResult> = Promise.resolve({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'codex',
            status: 'completed',
            nativeSessionId: 'codex_native_1',
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text: 'codex ok',
            durationMs: 1,
            exitCode: 0,
          });
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'codex',
            events: {
              async *[Symbol.asyncIterator]() {
                for (const ev of evs) {
                  yield ev;
                }
              },
            },
            abort: async () => {},
            result,
          };
        },
        async resolvePermission() {},
        async disposeSession() {},
      };

      const rig = await makeServiceRig({
        keepCompletedSessions: true,
        extraDrivers: [nonSlotDriver],
        onBeforeWritableTurn: async (ctx) => {
          timeline.push(`before:${ctx.runId}`);
          beforeSeenFile1[ctx.runId] = fs.existsSync(path.join(ctx.targetDir, 'r1', 'one.txt'));
          await turnSnapshots.captureGitSnapshot({
            workspaceId: ctx.workspaceId,
            channelId: ctx.channelId,
            runId: null,
            roleCode: ctx.roleCode,
            targetDir: ctx.targetDir,
            driverRunId: ctx.runId,
          });
        },
        onAfterWritableTurn: async (ctx) => {
          timeline.push(`after:${ctx.runId}`);
          const snap = await turnSnapshots.captureGitPostTurnSnapshot({
            workspaceId: ctx.workspaceId,
            channelId: ctx.channelId,
            runId: null,
            roleCode: ctx.roleCode,
            targetDir: ctx.targetDir,
            driverRunId: ctx.runId,
            changedFiles: ctx.changedPaths,
          });
          const meta = JSON.parse(snap.baselineManifestJson) as Array<{
            beforeTreeOid: string;
            afterTreeOid: string;
          }>;
          postMetas.set(ctx.runId, {
            beforeTreeOid: meta[0]!.beforeTreeOid,
            afterTreeOid: meta[0]!.afterTreeOid,
          });
        },
      });

      try {
        const wt = new WorktreeManager({ statePaths: rig.paths });
        turnSnapshots = new TurnSnapshotService({
          statePaths: rig.paths,
          turnSnapshotsRepo: rig.store.repos.turnSnapshots,
          worktreeManager: wt,
        });
        const ws = rig.store.repos.workspaces.create({
          id: 'ws_snap_order',
          name: 'Snapshot Order WS',
          kind: 'git',
          repoPath: rig.repoDir,
          defaultBranch: 'main',
        });

        fs.mkdirSync(path.join(rig.repoDir, 'r1'), { recursive: true });
        fs.mkdirSync(path.join(rig.repoDir, 'r2'), { recursive: true });
        const file1 = path.join(rig.repoDir, 'r1', 'one.txt');
        const file2 = path.join(rig.repoDir, 'r2', 'two.txt');

        // 1. Concurrent same-session writable Pi runs: Run 1 writes r1/one.txt, Run 2 writes r2/two.txt.
        rig.script({
          turns: [{ steps: [{ type: 'delay', ms: 250 }, bashStep('call_1', file1, 'echo one')] }],
        });
        const run1 = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_snap_serial',
          workspaceId: ws.id,
          prompt: 'first',
          cwd: rig.repoDir,
          allowPaths: ['r1'],
          trustMode: 'full_trust',
        });
        await waitForCondition(() => rig.spawns().length >= 1, 15_000);

        rig.script({ turns: [{ steps: [bashStep('call_2', file2, 'echo two')] }] });
        const run2 = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_snap_serial',
          workspaceId: ws.id,
          prompt: 'second',
          cwd: rig.repoDir,
          allowPaths: ['r2'],
          trustMode: 'full_trust',
        });

        const [comp1, comp2] = await Promise.all([
          rig.service.waitForRun(run1.runId),
          rig.service.waitForRun(run2.runId),
        ]);
        assert.equal(comp1.status, 'completed', `run1 error: ${comp1.error ?? ''}`);
        assert.equal(comp2.status, 'completed', `run2 error: ${comp2.error ?? ''}`);

        const run1AfterIdx = timeline.indexOf(`after:${run1.runId}`);
        const run2BeforeIdx = timeline.indexOf(`before:${run2.runId}`);
        assert.ok(
          run1AfterIdx >= 0 && run2BeforeIdx > run1AfterIdx,
          `Run 2 before must follow Run 1 after: ${JSON.stringify(timeline)}`,
        );
        assert.deepEqual(
          timeline.filter((e) => e.startsWith('before:') || e.startsWith('after:')),
          [
            `before:${run1.runId}`,
            `after:${run1.runId}`,
            `before:${run2.runId}`,
            `after:${run2.runId}`,
          ],
        );
        assert.equal(beforeSeenFile1[run1.runId], false, 'Run 1 baseline precedes r1/one.txt');
        assert.equal(
          beforeSeenFile1[run2.runId],
          true,
          'Run 2 baseline includes r1/one.txt created by Run 1',
        );

        const m2 = postMetas.get(run2.runId)!;
        assert.ok(m2);
        const diff2 = await turnSnapshots.computeGitDiff({
          targetDir: rig.repoDir,
          beforeTreeOid: m2.beforeTreeOid,
          afterTreeOid: m2.afterTreeOid,
        });
        assert.deepEqual(
          diff2.files.map((f) => f.filePath),
          ['r2/two.txt'],
          'Run 2 diff must include only Run 2 edit and exclude Run 1 edit',
        );

        // 2. Non-queued Pi run still calls onBeforeWritableTurn exactly once.
        timeline.length = 0;
        const file3 = path.join(rig.repoDir, 'r2', 'three.txt');
        rig.script({ turns: [{ steps: [bashStep('call_3', file3, 'echo three')] }] });
        const singlePi = await rig.service.create({
          adapterId: 'pi',
          sessionId: 'sess_snap_single',
          workspaceId: ws.id,
          prompt: 'single',
          cwd: rig.repoDir,
          allowPaths: ['r2'],
          trustMode: 'full_trust',
        });
        const singleComp = await rig.service.waitForRun(singlePi.runId);
        assert.equal(singleComp.status, 'completed');
        assert.equal(timeline.filter((e) => e === `before:${singlePi.runId}`).length, 1);
        assert.equal(timeline.filter((e) => e === `after:${singlePi.runId}`).length, 1);

        // 3. Non-slot driver (codex) keeps pre-startTurn timing and calls onBeforeWritableTurn exactly once.
        timeline.length = 0;
        const nonPi = await rig.service.create({
          adapterId: 'codex',
          sessionId: 'sess_snap_codex',
          workspaceId: ws.id,
          prompt: 'codex turn',
          cwd: rig.repoDir,
          allowPaths: ['r2'],
          trustMode: 'full_trust',
        });
        const nonPiComp = await rig.service.waitForRun(nonPi.runId);
        assert.equal(nonPiComp.status, 'completed');
        assert.equal(timeline.filter((e) => e === `before:${nonPi.runId}`).length, 1);
        assert.equal(timeline.filter((e) => e === `after:${nonPi.runId}`).length, 1);
        assert.ok(
          timeline.indexOf(`before:${nonPi.runId}`) <
            timeline.indexOf(`codex_start:${nonPi.runId}`),
          `non-slot driver must still call onBeforeWritableTurn before startTurn: ${JSON.stringify(timeline)}`,
        );
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'T14: pools persistent Pi RPC across DriverRunService turns with log rotation, readOnly->writable eviction, and disposeSession exit',
    T,
    async () => {
      const rig = await makeServiceRig({
        persistentSessionPool: true,
        keepCompletedSessions: true,
      });
      try {
        const sessionId = 'sess_svc_pool';
        rig.script({
          options: {},
          turns: [
            { steps: [{ type: 'text', text: 'svc-turn-1' }] },
            { steps: [{ type: 'text', text: 'svc-turn-2' }] },
          ],
        });

        const r1 = await rig.service.create({
          adapterId: 'pi',
          sessionId,
          prompt: 'first pooled readOnly turn',
          cwd: rig.repoDir,
          readOnly: true,
          trustMode: 'strict',
        });
        const comp1 = await rig.service.waitForRun(r1.runId);
        assert.equal(comp1.status, 'completed', `r1 error: ${comp1.error ?? ''}`);
        assert.equal(rig.spawns().length, 1);
        const pid1 = Number(rig.spawns()[0]!['pid']);
        assert.equal(isPidAlive(pid1), true);
        const d1 = rig.service.get(r1.runId)!;
        assert.ok(d1.processRunId && d1.logPath);
        const log1Before = fs.readFileSync(d1.logPath, 'utf8');

        // Second identical readOnly turn reuses pid1 and rotates logPath under same processRunId.
        const r2 = await rig.service.create({
          adapterId: 'pi',
          sessionId,
          prompt: 'second pooled readOnly turn',
          cwd: rig.repoDir,
          readOnly: true,
          trustMode: 'strict',
        });
        const comp2 = await rig.service.waitForRun(r2.runId);
        assert.equal(comp2.status, 'completed', `r2 error: ${comp2.error ?? ''}`);
        assert.equal(rig.spawns().length, 1, 'same OS process reused');
        assert.equal(isPidAlive(pid1), true);
        const d2 = rig.service.get(r2.runId)!;
        assert.equal(d2.processRunId, d1.processRunId);
        assert.ok(d2.logPath && d2.logPath !== d1.logPath);
        assert.equal(fs.readFileSync(d1.logPath, 'utf8'), log1Before);
        assert.ok(fs.readFileSync(d2.logPath, 'utf8').includes('svc-turn-2'));
        assert.ok(rig.store.repos.processRuns.findById(d1.processRunId!) !== null);

        // Switching from readOnly=true to writable must evict pid1 and spawn fresh pid2.
        rig.script({
          options: {},
          turns: [{ steps: [{ type: 'text', text: 'svc-turn-3-writable' }] }],
        });
        const r3 = await rig.service.create({
          adapterId: 'pi',
          sessionId,
          prompt: 'writable turn must not borrow readOnly pool',
          cwd: rig.repoDir,
          readOnly: false,
          allowWholeWorkspace: true,
          trustMode: 'full_trust',
        });
        const comp3 = await rig.service.waitForRun(r3.runId);
        assert.equal(comp3.status, 'completed', `r3 error: ${comp3.error ?? ''}`);
        assert.equal(rig.spawns().length, 2);
        const pid2 = Number(rig.spawns()[1]!['pid']);
        assert.notEqual(pid2, pid1);
        await waitForCondition(() => !isPidAlive(pid1), 5_000);
        assert.equal(isPidAlive(pid2), true);

        // disposeSession stops pid2 cleanly.
        await rig.service.disposeSession(sessionId);
        await waitForCondition(() => !isPidAlive(pid2), 5_000);
        assert.equal(isPidAlive(pid2), false);
      } finally {
        await rig.cleanup();
      }
    },
  );
});
