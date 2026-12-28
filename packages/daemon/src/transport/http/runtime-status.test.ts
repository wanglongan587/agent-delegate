import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  type QuotaSnapshot,
  QuotaSnapshotSchema,
  RuntimeStatusResponseSchema,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DaemonServer } from './daemon-server.js';
import { DriverRunService } from '../../application/runs/index.js';
import { createRunsRoutes } from './runs-routes.js';
import {
  api,
  makeIsolatedEnv,
  rawHttpRequest,
  type IsolatedEnv,
  waitForRunStatus,
} from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

function createControlledStubDriver(
  adapterId: 'claude-code' | 'codex',
  onTurn: (
    req: DriverTurnRequest,
    controls: {
      pushEvent: (ev: CanonicalAgentEvent) => void;
      finish: (result: DriverTurnResult) => void;
    },
  ) => void,
): AgentDriver {
  return {
    adapterId,
    capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
    probe: async () => ({
      adapterId,
      installed: true,
      executablePath: `/fake/${adapterId}`,
      version: '1.0.0',
      authStatus: 'authenticated',
      availableModels: [],
      capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
    }),
    startTurn: (req: DriverTurnRequest): DriverTurnHandle => {
      const queue: CanonicalAgentEvent[] = [];
      let waiter: (() => void) | null = null;
      let closed = false;
      let resolveResult!: (res: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const wake = () => {
        if (waiter !== null) {
          const w = waiter;
          waiter = null;
          w();
        }
      };

      const pushEvent = (ev: CanonicalAgentEvent) => {
        queue.push(ev);
        wake();
      };

      const finish = (res: DriverTurnResult) => {
        closed = true;
        wake();
        resolveResult(res);
      };

      onTurn(req, { pushEvent, finish });

      const events: AsyncIterable<CanonicalAgentEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                waiter = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: queue.shift()!, done: false };
            }
            return { value: undefined, done: true };
          },
        }),
      };

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events,
        result,
        abort: async () => {
          finish({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            status: 'aborted',
            nativeSessionId: null,
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text: '',
            durationMs: 1,
            exitCode: null,
          });
        },
      };
    },
    resolvePermission: async () => {},
    disposeSession: async () => {},
  };
}

function sendJsonGet(
  port: number,
  urlPath: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('W2-M6 Runtime Status Endpoint & Usage/Concurrency Tracking Suite', () => {
  it('enforces auth/query validation, tracks active runs & cumulative usage without double-counting, and caches vs ?refreshQuota=1', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m6-rt-'));
    const homeDir = path.join(tmpDir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const { paths, daemonToken } = initializeStateRoot(path.join(tmpDir, 'state'));
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: homeDir });
    const registry = new DriverRegistry();

    const turnFinishes = new Map<string, () => void>();
    registry.register(
      createControlledStubDriver('claude-code', (req, controls) => {
        controls.pushEvent({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          timestamp: new Date().toISOString(),
        });
        // Emit two usage_updated snapshots within one turn (e.g. intermediate + final)
        controls.pushEvent({
          type: 'usage_updated',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          inputTokens: 50,
          outputTokens: 10,
        });
        controls.pushEvent({
          type: 'usage_updated',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          inputTokens: 120,
          outputTokens: 45,
        });
        turnFinishes.set(req.runId, () => {
          controls.pushEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            nativeSessionId: 'nat_1',
            timestamp: new Date().toISOString(),
          });
          controls.finish({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: 'nat_1',
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text: 'done',
            durationMs: 10,
            exitCode: 0,
            usage: { inputTokens: 120, outputTokens: 45 },
          });
        });
      }),
    );

    let quotaFetchCount = 0;
    const liveQuota: QuotaSnapshot = QuotaSnapshotSchema.parse({
      adapterId: 'codex',
      fetchedAt: '2026-11-29T21:50:00.000Z',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: '2026-11-30T02:50:00.000Z' },
      secondary: {
        usedPercent: 10,
        windowDurationMins: 10080,
        resetsAt: '2026-12-06T21:50:00.000Z',
      },
      recommendedMaxParallel: 4,
      blocked: false,
      blockedReason: null,
      blockPercent: 95,
    });

    const cachedReport: DoctorReport | null = null;
    const doctorStub = {
      getCachedReport: () => cachedReport,
      getOrScan: async () => {
        throw new Error('should not be called by /api/runtime/status');
      },
      scan: async () => {
        throw new Error('should not be called by /api/runtime/status');
      },
    };
    const quotaClientStub = {
      fetchQuota: async () => {
        quotaFetchCount += 1;
        return liveQuota;
      },
    };

    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      statePaths: paths,
      userHomeDir: homeDir,
      globalMaxParallel: 6,
    });

    const server = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend: 'process_group',
      host: '127.0.0.1',
      port: 0,
      statePaths: paths,
      routes: createRunsRoutes({
        doctor: doctorStub,
        runs,
        mcpServer,
        quotaClient: quotaClientStub,
        getLatestSeqId: () => eventBus.getLatestSeqId(),
        getActivePlanRunsCount: () => 2,
      }),
    });

    try {
      const { port } = await server.start();
      const auth = { Authorization: `Bearer ${daemonToken}` };

      // 1. Auth & Host & Query validation
      const unauth = await sendJsonGet(port, '/api/runtime/status');
      assert.equal(unauth.status, 401);

      const badHost = await sendJsonGet(port, '/api/runtime/status', {
        Host: `evil.com:${port}`,
        ...auth,
      });
      assert.equal(badHost.status, 403);

      const badQuery = await sendJsonGet(port, '/api/runtime/status?refreshQuota=invalid', auth);
      assert.equal(badQuery.status, 400);

      const dupQuery = await sendJsonGet(
        port,
        '/api/runtime/status?refreshQuota=1&refreshQuota=0',
        auth,
      );
      assert.equal(dupQuery.status, 400);

      // 2. Initial status: zero active runs, zero quota fetch calls
      const initialRes = await sendJsonGet(port, '/api/runtime/status', auth);
      assert.equal(initialRes.status, 200);
      const initial = RuntimeStatusResponseSchema.parse(initialRes.body);
      assert.equal(initial.activeRuns, 0);
      assert.equal(initial.globalMaxParallel, 6);
      assert.deepEqual(initial.perAdapterActive, {
        'claude-code': 0,
        codex: 0,
        opencode: 0,
        pi: 0,
        antigravity: 0,
      });
      assert.equal(initial.codexQuota, null);
      assert.deepEqual(initial.usage, {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        turns: 0,
      });
      assert.equal(initial.activePlanRuns, 2);
      assert.equal(quotaFetchCount, 0);

      // 3. Start an active run and check live activeRuns + usage before completion
      const created1 = await runs.create({
        adapterId: 'claude-code',
        prompt: 'step 1',
        workspaceBound: false,
      });
      await new Promise((r) => setTimeout(r, 30));

      const activeRes = await sendJsonGet(port, '/api/runtime/status', auth);
      assert.equal(activeRes.status, 200);
      const active = RuntimeStatusResponseSchema.parse(activeRes.body);
      assert.equal(active.activeRuns, 1);
      assert.equal(active.perAdapterActive['claude-code'], 1);
      assert.equal(active.perAdapterActive.codex, 0);
      assert.equal(active.usage.turns, 1);
      assert.equal(active.usage.inputTokens, 120);
      assert.equal(active.usage.outputTokens, 45);
      assert.equal(active.usage.totalTokens, 165);
      assert.ok(active.latestSeqId >= 1);

      // Complete run 1 and verify no double counting from result.usage
      turnFinishes.get(created1.runId)?.();
      await runs.waitForRun(created1.runId);

      const afterRun1 = RuntimeStatusResponseSchema.parse(
        (await sendJsonGet(port, '/api/runtime/status', auth)).body,
      );
      assert.equal(afterRun1.activeRuns, 0);
      assert.equal(afterRun1.perAdapterActive['claude-code'], 0);
      assert.deepEqual(afterRun1.usage, {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165,
        turns: 1,
      });

      // 4. Second run accumulates on top of first run
      const created2 = await runs.create({
        adapterId: 'claude-code',
        prompt: 'step 2',
        workspaceBound: false,
      });
      await new Promise((r) => setTimeout(r, 30));
      turnFinishes.get(created2.runId)?.();
      await runs.waitForRun(created2.runId);

      const afterRun2 = RuntimeStatusResponseSchema.parse(
        (await sendJsonGet(port, '/api/runtime/status', auth)).body,
      );
      assert.equal(afterRun2.activeRuns, 0);
      assert.deepEqual(afterRun2.usage, {
        inputTokens: 240,
        outputTokens: 90,
        totalTokens: 330,
        turns: 2,
      });

      // 5. ?refreshQuota=1 triggers quotaClient.fetchQuota() once and caches it for subsequent calls
      const refreshedRes = await sendJsonGet(port, '/api/runtime/status?refreshQuota=1', auth);
      assert.equal(refreshedRes.status, 200);
      const refreshed = RuntimeStatusResponseSchema.parse(refreshedRes.body);
      assert.deepEqual(refreshed.codexQuota, liveQuota);
      assert.equal(quotaFetchCount, 1);

      const cachedAgainRes = await sendJsonGet(port, '/api/runtime/status', auth);
      assert.equal(cachedAgainRes.status, 200);
      const cachedAgain = RuntimeStatusResponseSchema.parse(cachedAgainRes.body);
      assert.deepEqual(cachedAgain.codexQuota, liveQuota);
      assert.equal(quotaFetchCount, 1);
    } finally {
      await runs.disposeAll().catch(() => {});
      mcpServer.close();
      permissionBroker.disposeAll();
      await server.stop().catch(() => {});
      await eventBus.close().catch(() => {});
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('integrates end-to-end with real startM5Daemon and fake-claude CLI', async () => {
    const iso = makeIsolatedEnv('ad-m6-m5rt-');
    const handle = await startM5Daemon(iso);
    try {
      const initial = await api<unknown>(handle, 'GET', '/api/runtime/status');
      assert.equal(initial.status, 200);
      const parsedInitial = RuntimeStatusResponseSchema.parse(initial.body);
      assert.equal(parsedInitial.activeRuns, 0);
      assert.equal(parsedInitial.usage.turns, 0);

      const createRes = await rawHttpRequest(handle, {
        method: 'POST',
        path: '/api/driver-runs',
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          adapterId: 'claude-code',
          prompt: 'hello runtime status',
          workspaceBound: false,
        }),
      });
      assert.equal(createRes.status, 202);
      const { runId } = JSON.parse(createRes.text) as { runId: string };
      await waitForRunStatus(handle, runId, (s) => s === 'completed' || s === 'failed');

      const afterRes = await api<unknown>(handle, 'GET', '/api/runtime/status');
      assert.equal(afterRes.status, 200);
      const parsedAfter = RuntimeStatusResponseSchema.parse(afterRes.body);
      assert.equal(parsedAfter.activeRuns, 0);
      assert.equal(parsedAfter.usage.turns, 1);
      assert.ok(parsedAfter.usage.totalTokens >= 0);
      assert.ok(parsedAfter.latestSeqId >= parsedInitial.latestSeqId);
    } finally {
      await handle.shutdown();
      fs.rmSync(iso.tmp, { recursive: true, force: true });
    }
  });
});
