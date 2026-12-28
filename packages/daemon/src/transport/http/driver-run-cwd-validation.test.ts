import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AdapterId } from '@agent-delegate/contracts';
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
import { createLoopbackSecurityPolicy } from '../../security/headers.js';
import { DriverRunService, DriverRunServiceError } from '../../application/runs/index.js';
import { HttpRequestError } from './http-utils.js';
import { createRunsRoutes, type RunsRouteDeps } from './runs-routes.js';
import type { DaemonRequestContext, DaemonRouteDefinition, ReadJsonBodyOptions } from './types.js';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface RecordingDriver extends AgentDriver {
  readonly startCalls: DriverTurnRequest[];
}

function makeRecordingDriver(adapterId: AdapterId = 'codex'): RecordingDriver {
  const startCalls: DriverTurnRequest[] = [];
  return {
    adapterId,
    capabilities: CAPS,
    startCalls,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: '/bin/fake-cli',
        version: '1.0.0',
        authStatus: 'unknown' as const,
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req): DriverTurnHandle {
      startCalls.push(req);
      const result: Promise<DriverTurnResult> = Promise.resolve({
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        status: 'completed',
        nativeSessionId: 'native_cwd_ok',
        processRunId: null,
        logPath: null,
        stderrPath: null,
        text: 'ok',
        durationMs: 1,
        exitCode: 0,
      });
      async function* noEvents(): AsyncIterableIterator<never> {
        // No canonical events needed for the cwd validation tests.
      }
      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: noEvents(),
        result,
        async abort() {
          // Already completed.
        },
      };
    },
    async resolvePermission() {
      // No permissions in this stub.
    },
    async disposeSession() {
      // No persistent session state.
    },
  };
}

/** Every unused dependency member throws so an unexpected call fails loudly. */
function unusedMember(name: string): never {
  throw new Error(`${name} must not be called by this harness`);
}

const unusedDoctor: RunsRouteDeps['doctor'] = {
  getCachedReport: () => unusedMember('doctor.getCachedReport'),
  getOrScan: () => unusedMember('doctor.getOrScan'),
  scan: () => unusedMember('doctor.scan'),
};

const unusedMcpServer: RunsRouteDeps['mcpServer'] = {
  handleNodeRequest: () => unusedMember('mcpServer.handleNodeRequest'),
};

function findRoute(
  routes: readonly DaemonRouteDefinition[],
  method: string,
  p: string,
): DaemonRouteDefinition {
  const route = routes.find(
    (r) => r.path === p && (r.method === method || r.method.includes(method as never)),
  );
  assert.ok(route, `route ${method} ${p} must exist`);
  return route;
}

function buildCreateRequestContext(
  body: unknown,
  onSendJson: (statusCode: number, payload: unknown) => void,
): DaemonRequestContext {
  const req = new IncomingMessage(new net.Socket());
  req.method = 'POST';
  req.url = '/api/driver-runs';
  const res = new ServerResponse(req);
  return {
    req,
    res,
    method: 'POST',
    pathname: '/api/driver-runs',
    searchParams: new URLSearchParams(),
    params: {},
    securityPolicy: createLoopbackSecurityPolicy({
      boundPort: 1,
      daemonToken: 'test-daemon-token',
    }),
    readJsonBody: async <T = unknown>(_options?: ReadJsonBodyOptions) => body as T,
    sendJson: (statusCode: number, payload: unknown) => {
      onSendJson(statusCode, payload);
    },
    sendError: () => {
      assert.fail('route must not call sendError directly');
    },
  };
}

interface CwdFixture {
  readonly tmp: string;
  readonly paths: ReturnType<typeof initializeStateRoot>['paths'];
  readonly daemonToken: string;
  readonly store: SqliteStore;
  readonly eventBus: EventBus;
  readonly mcpServer: McpPermissionServer;
  readonly driver: RecordingDriver;
  readonly service: DriverRunService;
  readonly idCalls: { count: number };
  readonly createRoute: (body: unknown) => Promise<{
    thrown: unknown;
    sentStatus: number | null;
    sentBody: unknown;
  }>;
  dispose(): Promise<void>;
}

function makeCwdFixture(): CwdFixture {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-dr-cwd-'));
  const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
  const registry = new DriverRegistry();
  const driver = makeRecordingDriver('codex');
  registry.register(driver);
  const idCalls = { count: 0 };
  const service = new DriverRunService({
    localFs: nodeLocalFs,
    registry,
    mounter,
    permissionBroker: broker,
    mcpServer,
    eventBus,
    getBaseUrl: () => 'http://127.0.0.1:45678',
    daemonToken,
    workspacesRepo: store.repos.workspaces,
    processRunsRepo: store.repos.processRuns,
    statePaths: paths,
    env: {},
    userHomeDir: tmp,
    idGenerator: () => `id_${++idCalls.count}`,
  });
  const route = findRoute(
    createRunsRoutes({
      doctor: unusedDoctor,
      runs: service,
      mcpServer: unusedMcpServer,
    }),
    'POST',
    '/api/driver-runs',
  );
  return {
    tmp,
    paths,
    daemonToken,
    store,
    eventBus,
    mcpServer,
    driver,
    service,
    idCalls,
    async createRoute(body: unknown) {
      let thrown: unknown = null;
      let sentStatus: number | null = null;
      let sentBody: unknown = null;
      const ctx = buildCreateRequestContext(body, (statusCode, payload) => {
        sentStatus = statusCode;
        sentBody = payload;
      });
      try {
        await route.handler(ctx);
      } catch (err) {
        thrown = err;
      }
      return { thrown, sentStatus, sentBody };
    },
    async dispose() {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function assertInvalidCwdError(thrown: unknown, messageFragment: string): HttpRequestError {
  assert.ok(
    thrown instanceof HttpRequestError,
    `expected HttpRequestError(400 INVALID_CWD), got: ${String(thrown)}`,
  );
  assert.equal(thrown.statusCode, 400);
  assert.equal(thrown.code, 'INVALID_CWD');
  assert.ok(
    thrown.message.includes(messageFragment),
    `message must include ${JSON.stringify(messageFragment)}: ${thrown.message}`,
  );
  return thrown;
}

describe('A-07: run --cwd input validation (400 INVALID_CWD)', { timeout: 60_000 }, () => {
  it('nonexistent cwd → 400 INVALID_CWD with readable message, no run started / id consumed / sandbox mounted', async () => {
    const fx = makeCwdFixture();
    try {
      const missing = path.join(fx.tmp, 'definitely-missing-dir');
      assert.equal(fs.existsSync(missing), false);

      const res = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: missing });
      const err = assertInvalidCwdError(res.thrown, 'Workspace cwd does not exist');
      assert.ok(err.message.includes(missing), `message must name the cwd: ${err.message}`);
      assert.equal(res.sentStatus, null, 'rejected request must not send 202');
      assert.equal(
        fx.driver.startCalls.length,
        0,
        'invalid cwd must be rejected before the driver turn starts',
      );
      assert.equal(
        fx.idCalls.count,
        0,
        'invalid cwd must be rejected before consuming a run/session id',
      );
      assert.deepEqual(
        fs.existsSync(fx.paths.sessionsDir) ? fs.readdirSync(fx.paths.sessionsDir) : [],
        [],
        'no session sandbox may be mounted for a rejected cwd',
      );

      // Direct service callers see the same typed error.
      await assert.rejects(
        () => fx.service.create({ adapterId: 'codex', prompt: 'hi', cwd: missing }),
        (thrown: unknown) =>
          thrown instanceof DriverRunServiceError && thrown.code === 'INVALID_CWD',
      );
      assert.equal(fx.service.getRuntimeSummary().activeRuns, 0);
    } finally {
      await fx.dispose();
    }
  });

  it('file-as-cwd and a path whose ancestor is a file → 400 INVALID_CWD "not a directory"', async () => {
    const fx = makeCwdFixture();
    try {
      const file = path.join(fx.tmp, 'not-a-dir.txt');
      fs.writeFileSync(file, 'regular file\n', 'utf8');

      const fileRes = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: file });
      const fileErr = assertInvalidCwdError(fileRes.thrown, 'Workspace cwd is not a directory');
      assert.ok(fileErr.message.includes(file));

      // <file>/<child> is ENOTDIR on POSIX and ENOENT/ENOTDIR on Windows; both are INVALID_CWD.
      const nested = path.join(file, 'child');
      const nestedRes = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: nested });
      assertInvalidCwdError(nestedRes.thrown, 'Workspace cwd');

      assert.equal(fx.driver.startCalls.length, 0);
      assert.equal(fx.idCalls.count, 0);
    } finally {
      await fx.dispose();
    }
  });

  it('over-long / syntactically invalid path → 400 INVALID_CWD (Windows + POSIX)', async () => {
    const fx = makeCwdFixture();
    try {
      const tooLong = path.join(fx.tmp, 'x'.repeat(300));
      const res = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: tooLong });
      assertInvalidCwdError(res.thrown, 'Workspace cwd');

      // A NUL byte cannot be passed to stat(): reject it as client input before any fs call.
      const withNul = `${fx.tmp}\0evil`;
      const nulRes = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: withNul });
      assertInvalidCwdError(nulRes.thrown, 'not a valid path');

      assert.equal(fx.driver.startCalls.length, 0);
    } finally {
      await fx.dispose();
    }
  });

  it(
    'inaccessible cwd (POSIX chmod 000) → 400 INVALID_CWD "not accessible"',
    {
      skip:
        process.platform === 'win32' ||
        (typeof process.getuid === 'function' && process.getuid() === 0),
    },
    async () => {
      const fx = makeCwdFixture();
      const denied = path.join(fx.tmp, 'denied-dir');
      fs.mkdirSync(denied, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(denied, 0o000);
        const res = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: denied });
        assertInvalidCwdError(res.thrown, 'Workspace cwd is not accessible');
        assert.equal(fx.driver.startCalls.length, 0);
      } finally {
        try {
          fs.chmodSync(denied, 0o700);
        } catch {
          // Best-effort restore so cleanup can remove the directory.
        }
        await fx.dispose();
      }
    },
  );

  it('bound workspace repoPath that vanished from disk → 400 INVALID_CWD (not 500)', async () => {
    const fx = makeCwdFixture();
    try {
      const missingRepo = path.join(fx.tmp, 'vanished-repo');
      const ws = fx.store.repos.workspaces.create({
        id: 'ws_vanished',
        name: 'Vanished WS',
        repoPath: missingRepo,
      });
      const res = await fx.createRoute({
        adapterId: 'codex',
        prompt: 'hi',
        workspaceId: ws.id,
      });
      assertInvalidCwdError(res.thrown, 'Workspace cwd does not exist');
      assert.equal(res.sentStatus, null);
    } finally {
      await fx.dispose();
    }
  });

  it('valid directory cwd still starts the run (202) and relative-path cwd resolves against process.cwd()', async () => {
    const fx = makeCwdFixture();
    try {
      const validDir = path.join(fx.tmp, 'valid-repo');
      fs.mkdirSync(validDir, { recursive: true });
      const res = await fx.createRoute({ adapterId: 'codex', prompt: 'hi', cwd: validDir });
      assert.equal(res.thrown, null, `valid cwd must not throw: ${String(res.thrown)}`);
      assert.equal(res.sentStatus, 202);
      const accepted = res.sentBody as { runId: string; sessionId: string; status: string };
      assert.equal(accepted.status, 'starting');
      assert.equal(fx.driver.startCalls.length, 1);
      assert.equal(fx.driver.startCalls[0]?.cwd, validDir);
      await fx.service.waitForRun(accepted.runId);
      assert.equal(fx.service.get(accepted.runId)?.status, 'completed');

      // A relative cwd is resolved in the daemon process cwd (existing sandbox/baseline behavior):
      // a relative path that resolves to a missing directory must be INVALID_CWD.
      const missingRelative = `ad-a07-missing-${process.pid}-${Date.now()}`;
      assert.equal(fs.existsSync(path.resolve(missingRelative)), false);
      const relRes = await fx.createRoute({
        adapterId: 'codex',
        prompt: 'hi',
        cwd: missingRelative,
      });
      assertInvalidCwdError(relRes.thrown, 'Workspace cwd does not exist');
    } finally {
      await fx.dispose();
    }
  });

  it('--no-workspace (workspaceBound=false) skips cwd validation and never binds the repo-less cwd', async () => {
    const fx = makeCwdFixture();
    try {
      const missing = path.join(fx.tmp, 'no-workspace-missing-dir');
      assert.equal(fs.existsSync(missing), false);

      // A repo-less run must not validate an (ignored) explicit cwd as a workspace binding.
      const res = await fx.createRoute({
        adapterId: 'codex',
        prompt: 'hi',
        cwd: missing,
        workspaceBound: false,
      });
      assert.equal(
        res.thrown,
        null,
        `no-workspace must not reject a repo-less cwd: ${String(res.thrown)}`,
      );
      assert.equal(res.sentStatus, 202);
      const accepted = res.sentBody as { runId: string; sessionId: string; status: string };
      assert.equal(accepted.status, 'starting');
      assert.equal(fx.driver.startCalls.length, 1);
      // The repo-less cwd is intentionally not passed to the driver turn / mounter.
      assert.equal(fx.driver.startCalls[0]?.cwd, undefined);
      await fx.service.waitForRun(accepted.runId);
      assert.equal(fx.service.get(accepted.runId)?.status, 'completed');
    } finally {
      await fx.dispose();
    }
  });
});
