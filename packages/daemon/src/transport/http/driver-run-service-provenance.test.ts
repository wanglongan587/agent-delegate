import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AdapterId, CanonicalAgentEvent } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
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
import type {
  DriverProcessSpawnInfo,
  DriverProcessSpawnListener,
} from '../../adapters/drivers/_shared/driver-process-info.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';

/**
 * M6 regression: GET /api/driver-runs/:runId must expose the LIVE process identity
 * (`processRunId` / `logPath` / `stderrPath`) while a run is still `running` — not only after the
 * turn terminates. Production wiring: driver constructor `onProcessSpawned` listener →
 * `DriverRunService.handleProcessSpawned(info)` → verbatim lookup in the service's registered-id
 * Map. These stubs reproduce exactly that chain (the listener the service hands the composition
 * root IS `handleProcessSpawned`), with the spawn report fired mid-turn and the result held open.
 */

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function ts(): string {
  return new Date().toISOString();
}

function evTurnStarted(
  runId: string,
  sessionId: string,
  adapterId: AdapterId,
): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'turn_started',
    runId,
    sessionId,
    timestamp: ts(),
    adapterId,
  });
}

interface M6StubDriver extends AgentDriver {
  readonly startCalls: DriverTurnRequest[];
  /** Resolve the held-open turn with a caller-chosen terminal result. */
  release(runId: string, result: DriverTurnResult): void;
}

interface M6StubOptions {
  readonly adapterId: AdapterId;
  /** Process id the stub reports at "spawn"; `null` = spawn failure (listener never fires). */
  readonly spawnIdFor: (req: DriverTurnRequest) => string | null;
  /** Fired after the spawn report (or spawn failure), before the result is held open. */
  readonly listener: DriverProcessSpawnListener | null;
  /**
   * When true, `turn_started` is emitted only AFTER the spawn report — the production driver
   * contract (claude/pi push it post-spawn; codex/opencode after their transport is up).
   * Default false keeps the legacy stub shape (turn_started first) for the other regressions.
   */
  readonly turnStartedAfterSpawn?: boolean;
}

function makeM6Stub(opts: M6StubOptions): M6StubDriver {
  const startCalls: DriverTurnRequest[] = [];
  const releases = new Map<string, (result: DriverTurnResult) => void>();

  return {
    adapterId: opts.adapterId,
    capabilities: CAPS,
    startCalls,
    release(runId, result) {
      const fn = releases.get(runId);
      if (fn === undefined) {
        throw new Error(`No held-open turn for run ${runId}`);
      }
      fn(result);
    },
    async probe() {
      return {
        adapterId: opts.adapterId,
        installed: true,
        executablePath: '/bin/fake',
        version: '1',
        authStatus: 'unknown',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req) {
      startCalls.push(req);
      const { runId, sessionId } = req;
      const queue: CanonicalAgentEvent[] = [];
      const waiters: Array<() => void> = [];
      let closed = false;
      const notify = (): void => {
        while (waiters.length > 0) {
          waiters.shift()!();
        }
      };
      const closeEvents = (): void => {
        closed = true;
        notify();
      };
      async function* iterate(): AsyncIterableIterator<CanonicalAgentEvent> {
        while (true) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (closed) {
            return;
          }
          await new Promise<void>((resolveWait) => waiters.push(resolveWait));
        }
      }

      let resolveResult!: (r: DriverTurnResult) => void;
      let rejectResult!: (e: Error) => void;
      const result = new Promise<DriverTurnResult>((res, rej) => {
        resolveResult = res;
        rejectResult = rej;
      });
      releases.set(runId, resolveResult);

      const spawnId = opts.spawnIdFor(req);
      queueMicrotask(() => {
        const pushStarted = (): void => {
          queue.push(evTurnStarted(runId, sessionId, opts.adapterId));
          notify();
        };
        if (opts.turnStartedAfterSpawn !== true) {
          pushStarted();
        }
        if (spawnId === null) {
          // Spawn failure: NO listener call (contract), turn fails.
          if (opts.turnStartedAfterSpawn === true) {
            pushStarted();
          }
          closeEvents();
          rejectResult(new Error('spawn failed: simulated ENOENT'));
          return;
        }
        // The durable process exists: report its live identity, then keep the turn OPEN.
        opts.listener?.({
          processRunId: spawnId,
          logPath: `/logs/${spawnId}/agent.jsonl`,
          stderrPath: `/logs/${spawnId}/stderr.log`,
        });
        if (opts.turnStartedAfterSpawn === true) {
          pushStarted();
        }
      });

      const handle: DriverTurnHandle = {
        runId,
        sessionId,
        adapterId: opts.adapterId,
        events: iterate(),
        result,
        async abort() {
          closeEvents();
          resolveResult({
            runId,
            sessionId,
            adapterId: opts.adapterId,
            status: 'aborted',
            nativeSessionId: null,
            processRunId: spawnId,
            logPath: spawnId !== null ? `/logs/${spawnId}/agent.jsonl` : null,
            stderrPath: spawnId !== null ? `/logs/${spawnId}/stderr.log` : null,
            text: '',
            durationMs: 1,
            exitCode: null,
          });
        },
      };
      return handle;
    },
    async resolvePermission() {
      throw new Error('M6 stub does not resolve permissions');
    },
    async disposeSession() {
      // No driver-side session state in this stub.
    },
  };
}

interface M6Fixture {
  readonly service: DriverRunService;
  readonly mcpServer: McpPermissionServer;
  readonly store: SqliteStore;
  readonly observations: Array<{ runId: string; info: DriverProcessSpawnInfo }>;
  dispose(): Promise<void>;
}

function makeFixture(driver: AgentDriver): M6Fixture {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m6w1-drs-'));
  const { paths, daemonToken } = initializeStateRoot(tmp);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const registry = new DriverRegistry();
  registry.register(driver);
  const mounter = new SessionOverlay({ statePaths: paths, daemonToken });
  const observations: Array<{ runId: string; info: DriverProcessSpawnInfo }> = [];
  const service = new DriverRunService({
    localFs: nodeLocalFs,
    registry,
    mounter,
    permissionBroker: broker,
    mcpServer,
    eventBus,
    getBaseUrl: () => 'http://127.0.0.1:45678',
    daemonToken,
    env: { PATH: process.env['PATH'] ?? '', HOME: tmp },
    userHomeDir: tmp,
    onDriverProcessSpawned: (runId, info) => observations.push({ runId, info }),
  });
  return {
    service,
    mcpServer,
    store,
    observations,
    async dispose() {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

async function waitForStatus(
  service: DriverRunService,
  runId: string,
  status: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (service.get(runId)?.status === status) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`run ${runId} did not reach status "${status}" in ${timeoutMs}ms`);
}

function terminalResult(
  req: { runId: string; sessionId: string; adapterId: AdapterId },
  overrides: Partial<DriverTurnResult>,
): DriverTurnResult {
  return {
    runId: req.runId,
    sessionId: req.sessionId,
    adapterId: req.adapterId,
    status: 'completed',
    nativeSessionId: 'native_m6',
    processRunId: req.runId,
    logPath: `/logs/${req.runId}/agent.jsonl`,
    stderrPath: `/logs/${req.runId}/stderr.log`,
    text: 'done',
    durationMs: 5,
    exitCode: 0,
    ...overrides,
  };
}

describe('M6 DriverRunService — live processRunId for active runs', { timeout: 60_000 }, () => {
  it('KEY REGRESSION: processRunId/logPath/stderrPath are reported while the run is still running (turn held open)', async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'claude-code',
      spawnIdFor: (req) => req.runId,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      const created = await fx.service.create({ adapterId: 'claude-code', prompt: 'hi' });
      await waitForStatus(fx.service, created.runId, 'running');

      // Still ACTIVE — this is the defect: before the fix these were null until termination.
      const live = fx.service.get(created.runId);
      assert.ok(live);
      assert.equal(live.status, 'running');
      assert.equal(live.finishedAt, null);
      assert.equal(live.processRunId, created.runId);
      assert.equal(live.logPath, `/logs/${created.runId}/agent.jsonl`);
      assert.equal(live.stderrPath, `/logs/${created.runId}/stderr.log`);
      assert.equal(fx.service.liveProcessRegistrationCount(), 1);
      assert.deepEqual(fx.observations, [
        {
          runId: created.runId,
          info: {
            processRunId: created.runId,
            logPath: `/logs/${created.runId}/agent.jsonl`,
            stderrPath: `/logs/${created.runId}/stderr.log`,
          },
        },
      ]);

      driver.release(
        created.runId,
        terminalResult(
          { runId: created.runId, sessionId: created.sessionId, adapterId: 'claude-code' },
          {},
        ),
      );
      await waitForStatus(fx.service, created.runId, 'completed');
      assert.equal(
        fx.service.liveProcessRegistrationCount(),
        0,
        'live-id map must be empty after a completed run',
      );
    } finally {
      await fx.dispose();
    }
  });

  it('codex app-server style: live processRunId is the _appsrv id, not the bare runId; MCP session retargeted', async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'codex',
      spawnIdFor: (req) => `${req.runId}_appsrv`,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      const created = await fx.service.create({
        adapterId: 'codex',
        prompt: 'hi',
        sessionId: 'sess_m6_appsrv',
      });
      await waitForStatus(fx.service, created.runId, 'running');

      const live = fx.service.get(created.runId);
      assert.ok(live);
      assert.equal(live.status, 'running');
      assert.equal(live.processRunId, `${created.runId}_appsrv`);
      assert.notEqual(live.processRunId, created.runId);
      assert.equal(live.logPath, `/logs/${created.runId}_appsrv/agent.jsonl`);
      assert.equal(live.stderrPath, `/logs/${created.runId}_appsrv/stderr.log`);
      assert.equal(
        fx.service.liveProcessRegistrationCount(),
        2,
        'codex registers runId + runId_appsrv while active',
      );

      // The MCP session of THIS run now carries the real process id for permission rows.
      // (registerSession stored the bare runId; handleProcessSpawned retargets it.)
      driver.release(
        created.runId,
        terminalResult(
          { runId: created.runId, sessionId: created.sessionId, adapterId: 'codex' },
          {
            processRunId: `${created.runId}_appsrv`,
            logPath: `/logs/${created.runId}_appsrv/agent.jsonl`,
            stderrPath: `/logs/${created.runId}_appsrv/stderr.log`,
          },
        ),
      );
      await waitForStatus(fx.service, created.runId, 'completed');
      const final = fx.service.get(created.runId);
      assert.equal(final?.processRunId, `${created.runId}_appsrv`);
      assert.equal(fx.service.liveProcessRegistrationCount(), 0);
    } finally {
      await fx.dispose();
    }
  });

  it('spawn failure: listener never fires, processRunId/logPath/stderrPath stay null, run fails, map drained', async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'claude-code',
      spawnIdFor: () => null,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      const created = await fx.service.create({ adapterId: 'claude-code', prompt: 'hi' });
      await waitForStatus(fx.service, created.runId, 'failed');
      const detail = fx.service.get(created.runId);
      assert.ok(detail);
      assert.equal(detail.processRunId, null);
      assert.equal(detail.logPath, null);
      assert.equal(detail.stderrPath, null);
      assert.match(detail.error ?? '', /spawn failed/);
      assert.deepEqual(fx.observations, []);
      assert.equal(fx.service.liveProcessRegistrationCount(), 0);
    } finally {
      await fx.dispose();
    }
  });

  it('terminal precedence: result.processRunId overwrites the live value when the turn ends', async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'opencode',
      spawnIdFor: (req) => `${req.runId}_serve`,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      const created = await fx.service.create({ adapterId: 'opencode', prompt: 'hi' });
      await waitForStatus(fx.service, created.runId, 'running');
      assert.equal(fx.service.get(created.runId)?.processRunId, `${created.runId}_serve`);

      // Simulates the serve→run fallback: the terminal result names the DURABLE exec process.
      driver.release(
        created.runId,
        terminalResult(
          { runId: created.runId, sessionId: created.sessionId, adapterId: 'opencode' },
          {
            processRunId: created.runId,
            logPath: `/logs/${created.runId}/agent.jsonl`,
            stderrPath: `/logs/${created.runId}/stderr.log`,
          },
        ),
      );
      await waitForStatus(fx.service, created.runId, 'completed');
      const final = fx.service.get(created.runId);
      assert.equal(
        final?.processRunId,
        created.runId,
        'terminal result wins over the live _serve id',
      );
      assert.equal(final?.logPath, `/logs/${created.runId}/agent.jsonl`);
      assert.equal(fx.service.liveProcessRegistrationCount(), 0);
    } finally {
      await fx.dispose();
    }
  });

  it('CONCURRENCY: two simultaneous runs of one adapter keep their OWN ids (no swap), live and after abort', async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'codex',
      spawnIdFor: (req) => `${req.runId}_appsrv`,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      const a = await fx.service.create({
        adapterId: 'codex',
        prompt: 'A',
        sessionId: 'sess_m6_conc_a',
      });
      const b = await fx.service.create({
        adapterId: 'codex',
        prompt: 'B',
        sessionId: 'sess_m6_conc_b',
      });
      assert.notEqual(a.runId, b.runId);
      await waitForStatus(fx.service, a.runId, 'running');
      await waitForStatus(fx.service, b.runId, 'running');

      const liveA = fx.service.get(a.runId);
      const liveB = fx.service.get(b.runId);
      assert.equal(liveA?.status, 'running');
      assert.equal(liveB?.status, 'running');
      assert.equal(
        liveA?.processRunId,
        `${a.runId}_appsrv`,
        'run A must report its OWN _appsrv id',
      );
      assert.equal(
        liveB?.processRunId,
        `${b.runId}_appsrv`,
        'run B must report its OWN _appsrv id',
      );
      assert.equal(liveA?.logPath, `/logs/${a.runId}_appsrv/agent.jsonl`);
      assert.equal(liveB?.logPath, `/logs/${b.runId}_appsrv/agent.jsonl`);
      assert.equal(fx.service.liveProcessRegistrationCount(), 4);

      // Unknown id (e.g. a doctor quota probe) must be ignored — no record may change.
      fx.service.handleProcessSpawned({
        processRunId: 'probe_codex_deadbeef',
        logPath: '/logs/probe/agent.jsonl',
        stderrPath: '/logs/probe/stderr.log',
      });
      assert.equal(fx.service.get(a.runId)?.processRunId, `${a.runId}_appsrv`);
      assert.equal(fx.service.get(b.runId)?.processRunId, `${b.runId}_appsrv`);

      // Abort A only; B stays live with its own identity; map drains exactly A's two entries.
      const abortRes = await fx.service.abort(a.runId);
      assert.equal(abortRes.aborted, true);
      assert.equal(fx.service.get(a.runId)?.status, 'aborted');
      assert.equal(fx.service.get(b.runId)?.status, 'running');
      assert.equal(fx.service.get(b.runId)?.processRunId, `${b.runId}_appsrv`);
      assert.equal(fx.service.liveProcessRegistrationCount(), 2);

      // A late report for the aborted run's id must be ignored (terminal guard).
      fx.service.handleProcessSpawned({
        processRunId: `${a.runId}_appsrv`,
        logPath: '/logs/late/agent.jsonl',
        stderrPath: '/logs/late/stderr.log',
      });
      assert.equal(fx.service.get(a.runId)?.logPath, `/logs/${a.runId}_appsrv/agent.jsonl`);

      driver.release(
        b.runId,
        terminalResult(
          { runId: b.runId, sessionId: b.sessionId, adapterId: 'codex' },
          { processRunId: `${b.runId}_appsrv` },
        ),
      );
      await waitForStatus(fx.service, b.runId, 'completed');
      assert.equal(
        fx.service.liveProcessRegistrationCount(),
        0,
        'map empty after completed + aborted runs',
      );
    } finally {
      await fx.dispose();
    }
  });

  it('RUNNING ⇒ PROCESS EXISTS: at the moment status first becomes running, detail.processRunId is non-null', async () => {
    let fx!: M6Fixture;
    // Production driver contract: turn_started is emitted only AFTER the spawn observer fired.
    const driver = makeM6Stub({
      adapterId: 'claude-code',
      spawnIdFor: (req) => req.runId,
      listener: (info) => fx.service.handleProcessSpawned(info),
      turnStartedAfterSpawn: true,
    });
    fx = makeFixture(driver);
    try {
      const created = await fx.service.create({ adapterId: 'claude-code', prompt: 'hi' });
      // Poll tightly from BEFORE any event processing: capture the FIRST observable running DTO.
      let firstRunning: ReturnType<DriverRunService['get']> = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const d = fx.service.get(created.runId);
        if (d?.status === 'running') {
          firstRunning = d;
          break;
        }
        if (d !== null && d.finishedAt !== null) {
          break;
        }
        await new Promise((r) => setImmediate(r));
      }
      assert.ok(firstRunning, 'run must become running while the turn is held open');
      assert.equal(
        firstRunning.processRunId,
        created.runId,
        'running must imply a live process identity',
      );
      assert.equal(firstRunning.logPath, `/logs/${created.runId}/agent.jsonl`);
      assert.equal(firstRunning.stderrPath, `/logs/${created.runId}/stderr.log`);
      await fx.service.abort(created.runId);
      assert.equal(fx.service.liveProcessRegistrationCount(), 0);
    } finally {
      await fx.dispose();
    }
  });

  it("MCP retarget cannot cross-talk: approve_tool permission rows carry each run's OWN processRunId", async () => {
    let fx!: M6Fixture;
    const driver = makeM6Stub({
      adapterId: 'codex',
      spawnIdFor: (req) => `${req.runId}_appsrv`,
      listener: (info) => fx.service.handleProcessSpawned(info),
    });
    fx = makeFixture(driver);
    try {
      // permission_requests.process_run_id REFERENCES process_runs(id): mirror what the real
      // ProcessSupervisor does at spawn by inserting the row for each stub's durable process.
      const seedProcessRow = (id: string): void => {
        fx.store.repos.processRuns.create({
          id,
          backend: 'process_group',
          status: 'running',
          pid: 4242,
          command: ['fake-codex', 'app-server'],
          cwd: '/tmp',
          logPath: `/logs/${id}/agent.jsonl`,
          stderrPath: `/logs/${id}/stderr.log`,
        });
      };
      const a = await fx.service.create({
        adapterId: 'codex',
        prompt: 'A',
        sessionId: 'sess_m6_mcp_a',
        trustMode: 'strict',
      });
      const b = await fx.service.create({
        adapterId: 'codex',
        prompt: 'B',
        sessionId: 'sess_m6_mcp_b',
        trustMode: 'strict',
      });
      await waitForStatus(fx.service, a.runId, 'running');
      await waitForStatus(fx.service, b.runId, 'running');
      seedProcessRow(`${a.runId}_appsrv`);
      seedProcessRow(`${b.runId}_appsrv`);
      const tokenA = driver.startCalls.find((r) => r.runId === a.runId)?.sessionMcpToken;
      const tokenB = driver.startCalls.find((r) => r.runId === b.runId)?.sessionMcpToken;
      assert.ok(tokenA);
      assert.ok(tokenB);

      // Real authenticated /mcp approve_tool round-trip per session (same path the CLIs use).
      // strict trustMode ⇒ interactive approval ⇒ a pending permission row whose process_run_id
      // comes from the SESSION the token authenticates — proving the retarget hit the right
      // session and no cross-talk occurred.
      const callApprove = async (token: string): Promise<void> => {
        const res = await fx.mcpServer.handleWebRequest(
          new Request('http://127.0.0.1:45678/mcp', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'approve_tool',
                arguments: { tool_name: 'Bash', input: { command: 'npm publish' } },
              },
            }),
          }),
        );
        assert.equal(res.status, 200);
        await res.json();
      };
      // Fire both approve_tool round-trips; each blocks until its permission is resolved, so
      // resolve them from the test while the calls are pending (real broker round-trip).
      const callA = callApprove(tokenA);
      const callB = callApprove(tokenB);
      const deadline = Date.now() + 5000;
      for (;;) {
        const pendingA = fx.store.repos.permissionRequests.list({ runId: a.runId });
        const pendingB = fx.store.repos.permissionRequests.list({ runId: b.runId });
        if (pendingA.length === 1 && pendingB.length === 1) {
          break;
        }
        if (Date.now() > deadline) {
          throw new Error('approve_tool calls did not create pending permission rows in 5000ms');
        }
        await new Promise((r) => setTimeout(r, 10));
      }

      const permsA = fx.store.repos.permissionRequests.list({ runId: a.runId });
      const permsB = fx.store.repos.permissionRequests.list({ runId: b.runId });
      assert.equal(permsA.length, 1);
      assert.equal(permsB.length, 1);
      assert.equal(
        permsA[0]?.processRunId,
        `${a.runId}_appsrv`,
        "run A permission row must reference A's own process",
      );
      assert.equal(
        permsB[0]?.processRunId,
        `${b.runId}_appsrv`,
        "run B permission row must reference B's own process",
      );

      for (const perm of [...permsA, ...permsB]) {
        fx.service.resolvePermission(perm.id, 'deny', 'm6 cross-talk test cleanup');
      }
      await Promise.all([callA, callB]);
      await fx.service.abort(a.runId);
      await fx.service.abort(b.runId);
      assert.equal(fx.service.liveProcessRegistrationCount(), 0, 'map empty after aborted runs');
    } finally {
      await fx.dispose();
    }
  });
});

describe(
  'M6 DriverRunService — no phantom processRunId when the CLI never spawned (real drivers)',
  { timeout: 60_000 },
  () => {
    /**
     * Tier-5 defect: claude/pi `failWithError` fabricated `processRunId = runId` on ENOENT even
     * though no process ever existed; `finalize` then overwrote the observer's correct null with
     * the phantom. This test drives the REAL ClaudeCodeDriver/PiDriver through the service with a
     * nonexistent binary and asserts the SERVICE record (not just the driver result) reports all
     * three process fields null after the run finalizes.
     */
    for (const adapterId of ['claude-code', 'pi'] as const) {
      it(`${adapterId}: missing binary ⇒ failed run with processRunId/logPath/stderrPath null on service.get()`, async () => {
        const { ClaudeCodeDriver } =
          await import('../../adapters/drivers/claude-code/claude-code-driver.js');
        const { PiDriver } = await import('../../adapters/drivers/pi/pi-driver.js');
        const { ProcessSupervisor } =
          await import('../../adapters/supervisor/process-supervisor.js');
        const { FAKE_CLAUDE, FAKE_PI } = await import('@agent-delegate/test-kit');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m6w1-phantom-'));
        const { paths, daemonToken } = initializeStateRoot(tmp);
        const store = new SqliteStore({ dbPath: ':memory:' });
        const eventBus = new EventBus({
          eventsLog: store.repos.eventsLog,
          isStoreOpen: () => store.isOpen,
        });
        const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
        const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
        const realSupervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });
        // True spawn failure on every backend: spawnManaged REJECTS (ENOENT) ⇒ the driver's
        // failWithError runs with NO handle. (A real missing-binary spawn on Linux subreaper
        // would create a wrapper process row — a real process, not the phantom path.)
        const supervisor = new Proxy(realSupervisor, {
          get(target, prop, receiver): unknown {
            if (prop === 'spawnManaged') {
              return () => Promise.reject(new Error('spawn ENOENT (simulated missing binary)'));
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const registry = new DriverRegistry();
        const mounter = new SessionOverlay({ statePaths: paths, daemonToken });
        const service = new DriverRunService({
          localFs: nodeLocalFs,
          registry,
          mounter,
          permissionBroker: broker,
          mcpServer,
          eventBus,
          getBaseUrl: () => 'http://127.0.0.1:45678',
          daemonToken,
          env: { PATH: process.env['PATH'] ?? '', HOME: tmp },
          userHomeDir: tmp,
        });
        const onProcessSpawned = (info: DriverProcessSpawnInfo): void =>
          service.handleProcessSpawned(info);
        // The missing binary is selected via the documented AGENT_DELEGATE_*_BIN override in the
        // driver/sandbox env (the create schema has no binaryPath field). The service was
        // constructed WITHOUT an env snapshot, so the mounter's sanitized env carries this
        // override through to the driver untouched.
        const missing = path.join(tmp, `definitely-missing-${adapterId}-bin`);
        const env: NodeJS.ProcessEnv = {
          PATH: process.env['PATH'] ?? '',
          HOME: tmp,
          TMPDIR: tmp,
          AGENT_DELEGATE_CLAUDE_BIN: adapterId === 'claude-code' ? missing : FAKE_CLAUDE,
          AGENT_DELEGATE_PI_BIN: adapterId === 'pi' ? missing : FAKE_PI,
        };
        if (adapterId === 'claude-code') {
          registry.register(new ClaudeCodeDriver({ supervisor, broker, env, onProcessSpawned }));
        } else {
          registry.register(new PiDriver({ supervisor, broker, env, onProcessSpawned }));
        }
        try {
          const created = await service.create({ adapterId, prompt: 'hi' });
          await waitForStatus(service, created.runId, 'failed');
          const detail = service.get(created.runId);
          assert.ok(detail);
          assert.equal(detail.status, 'failed');
          assert.equal(
            detail.processRunId,
            null,
            'no process was spawned ⇒ service must not report a phantom id',
          );
          assert.equal(detail.logPath, null);
          assert.equal(detail.stderrPath, null);
          assert.equal(service.liveProcessRegistrationCount(), 0);
        } finally {
          await service.disposeAll();
          await supervisor.shutdownAll();
          mcpServer.close();
          await eventBus.close();
          store.close();
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  },
);
