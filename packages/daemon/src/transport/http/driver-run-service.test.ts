import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
  EventEnvelopeSchema,
} from '@agent-delegate/contracts';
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
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService, DriverRunServiceError } from '../../application/runs/index.js';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

type Script =
  | 'happy'
  | 'hang'
  | 'permission-hang'
  | 'fail-exit0'
  | 'out-of-scope'
  | 'never-settles-after-abort';

interface StubDriver extends AgentDriver {
  readonly startCalls: DriverTurnRequest[];
  readonly abortCalls: string[];
  /** Resolve to release a hanging turn with a given result. */
  release(runId: string, result: DriverTurnResult): void;
}

function ts(): string {
  return new Date().toISOString();
}

function evTurnStarted(runId: string, sessionId: string): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'turn_started',
    runId,
    sessionId,
    timestamp: ts(),
    adapterId: 'claude-code',
  });
}
function evText(runId: string, sessionId: string, delta = 'hello'): CanonicalAgentEvent {
  return createCanonicalEvent({ type: 'text_delta', runId, sessionId, timestamp: ts(), delta });
}
function evTurnCompleted(
  runId: string,
  sessionId: string,
  nativeSessionId: string,
): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'turn_completed',
    runId,
    sessionId,
    timestamp: ts(),
    nativeSessionId,
  });
}
function evPermissionRequested(
  runId: string,
  sessionId: string,
  requestId: string,
): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'permission_requested',
    runId,
    sessionId,
    timestamp: ts(),
    requestId,
    toolName: 'Bash',
    category: 'bash',
    description: 'run ls',
  });
}
function evPermissionResolved(
  runId: string,
  sessionId: string,
  requestId: string,
  decision: 'allow_once' | 'allow_session' | 'deny',
): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'permission_resolved',
    runId,
    sessionId,
    timestamp: ts(),
    requestId,
    decision,
  });
}
function evTurnFailed(runId: string, sessionId: string, message: string): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'turn_failed',
    runId,
    sessionId,
    timestamp: ts(),
    nativeSessionId: 'native_fail',
    reason: 'error',
    message,
  });
}

function makeStubDriver(adapterId: 'claude-code', script: Script): StubDriver {
  const startCalls: DriverTurnRequest[] = [];
  const abortCalls: string[] = [];
  const releases = new Map<string, (result: DriverTurnResult) => void>();

  const driver: StubDriver = {
    adapterId,
    capabilities: CAPS,
    startCalls,
    abortCalls,
    release(runId, result) {
      const fn = releases.get(runId);
      if (fn) {
        fn(result);
      }
    },
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: '/bin/x',
        version: '1',
        authStatus: 'unknown',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req) {
      startCalls.push(req);
      // Push-queue backed async iterable: the service consumes `events`, the stub pushes.
      const queue: CanonicalAgentEvent[] = [];
      const waiters: Array<() => void> = [];
      let closed = false;
      const notify = (): void => {
        while (waiters.length > 0) {
          waiters.shift()!();
        }
      };
      const pushEvent = (ev: CanonicalAgentEvent): void => {
        queue.push(ev);
        notify();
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
      const result = new Promise<DriverTurnResult>((res) => {
        resolveResult = res;
      });
      releases.set(req.runId, resolveResult);

      const handle: DriverTurnHandle = {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: iterate(),
        result,
        async abort() {
          abortCalls.push(req.runId);
          if (script === 'never-settles-after-abort') {
            return;
          }
          closeEvents();
          resolveResult({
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

      const finish = (r: DriverTurnResult, evs: CanonicalAgentEvent[] = []) => {
        for (const ev of evs) {
          pushEvent(ev);
        }
        closeEvents();
        resolveResult(r);
      };

      const { runId, sessionId } = req;

      queueMicrotask(() => {
        switch (script) {
          case 'happy':
            finish(
              {
                runId,
                sessionId,
                adapterId,
                status: 'completed',
                nativeSessionId: 'native_abc',
                processRunId: 'proc_1',
                logPath: '/logs/agent.jsonl',
                stderrPath: '/logs/stderr.log',
                text: 'hello',
                durationMs: 5,
                exitCode: 0,
              },
              [
                evTurnStarted(runId, sessionId),
                evText(runId, sessionId),
                evTurnCompleted(runId, sessionId, 'native_abc'),
              ],
            );
            break;
          case 'permission-hang': {
            pushEvent(evTurnStarted(runId, sessionId));
            // Real broker round-trip (the MCP server's broker) resolved via service.resolvePermission().
            const broker = driverBroker;
            if (broker === null) {
              throw new Error('permission-hang stub requires driverBroker to be set');
            }
            void (async () => {
              const outcomePromise = broker.requestApproval({
                runId,
                sessionId,
                adapterId,
                toolName: 'Bash',
                category: 'bash',
                description: 'run ls',
                requestId: 'perm_hang_1',
              });
              pushEvent(evPermissionRequested(runId, sessionId, 'perm_hang_1'));
              const outcome = await outcomePromise;
              pushEvent(
                evPermissionResolved(
                  runId,
                  sessionId,
                  outcome.requestId ?? 'perm_1',
                  outcome.decision,
                ),
              );
              finish(
                {
                  runId,
                  sessionId,
                  adapterId,
                  status: outcome.decision === 'deny' ? 'failed' : 'completed',
                  nativeSessionId: 'native_perm',
                  processRunId: null,
                  logPath: null,
                  stderrPath: null,
                  text: '',
                  durationMs: 2,
                  exitCode: 0,
                  ...(outcome.decision === 'deny' ? { errorMessage: 'Permission denied.' } : {}),
                },
                [evTurnCompleted(runId, sessionId, 'native_perm')],
              );
            })();
            break;
          }
          case 'fail-exit0':
            finish(
              {
                runId,
                sessionId,
                adapterId,
                status: 'failed',
                nativeSessionId: 'native_fail',
                processRunId: null,
                logPath: null,
                stderrPath: null,
                text: '',
                durationMs: 3,
                exitCode: 0,
                failureReason: 'error',
                errorMessage: 'result.is_error exit-0 failure',
              },
              [
                evTurnStarted(runId, sessionId),
                evTurnFailed(runId, sessionId, 'result.is_error exit-0 failure'),
              ],
            );
            break;
          case 'out-of-scope':
            finish(
              {
                runId,
                sessionId,
                adapterId,
                status: 'completed',
                nativeSessionId: null,
                processRunId: null,
                logPath: null,
                stderrPath: null,
                text: '',
                durationMs: 1,
                exitCode: 0,
                outOfScopePaths: ['../outside.txt'],
              },
              [evTurnStarted(runId, sessionId)],
            );
            break;
          case 'hang':
          case 'never-settles-after-abort':
            pushEvent(evTurnStarted(runId, sessionId));
            break;
          default:
            break;
        }
      });

      return handle;
    },
    async resolvePermission() {
      // Stub driver resolves via the shared broker directly.
    },
    async disposeSession() {
      // No-op.
    },
  };
  return driver;
}

// Shared broker reference injected per test for the permission-hang script.
let driverBroker: PermissionBroker | null = null;

interface Fixture {
  readonly service: DriverRunService;
  readonly store: SqliteStore;
  readonly broker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly eventBus: EventBus;
  readonly registry: DriverRegistry;
  readonly tmp: string;
  readonly events: EventEnvelope[];
  dispose(): Promise<void>;
}

async function makeFixture(driver?: StubDriver): Promise<Fixture> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-'));
  const { paths, daemonToken } = initializeStateRoot(tmp);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const events: EventEnvelope[] = [];
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  eventBus.addListener((ev) => events.push(ev));
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  driverBroker = broker;
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const registry = new DriverRegistry();
  if (driver) {
    registry.register(driver);
  }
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
    now: () => new Date().toISOString(),
  });
  return {
    service,
    store,
    broker,
    mcpServer,
    eventBus,
    registry,
    tmp,
    events,
    async dispose() {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

async function waitForTerminal(
  service: DriverRunService,
  runId: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const d = service.get(runId);
    if (d && ['completed', 'failed', 'aborted', 'timed_out', 'stopped'].includes(d.status)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`run ${runId} did not reach a terminal status in ${timeoutMs}ms`);
}

describe('F20 DriverRunService (stub AgentDriver)', { timeout: 60_000 }, () => {
  it('happy path: mounts sandbox, registers MCP session with the mounted token, streams events to the bus, completes', async () => {
    const driver = makeStubDriver('claude-code', 'happy');
    const fx = await makeFixture(driver);
    try {
      const created = await fx.service.create({
        adapterId: 'claude-code',
        prompt: 'hi',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
      });
      assert.equal(created.status, 'starting');
      assert.equal(created.adapterId, 'claude-code');
      await waitForTerminal(fx.service, created.runId);

      // Driver received the mounted sandbox artifacts + env.
      assert.equal(driver.startCalls.length, 1);
      const req = driver.startCalls[0]!;
      assert.equal(req.runId, created.runId);
      assert.equal(req.sessionId, created.sessionId);
      assert.ok(req.sandboxDir?.includes(created.sessionId));
      assert.ok(req.mcpConfigPath?.endsWith('mcp-config.json'));
      assert.equal(req.mcpEndpointUrl, 'http://127.0.0.1:45678/mcp');
      assert.equal(typeof req.sessionMcpToken, 'string');
      assert.equal((req.sessionMcpToken ?? '').length, 64);
      assert.equal(
        req.env?.['AGENT_DELEGATE_CLAUDE_BIN'],
        process.env['AGENT_DELEGATE_CLAUDE_BIN'],
        'env overrides pass through',
      );
      assert.equal(req.env?.['DAEMON_TOKEN'], undefined);
      assert.equal(req.workspaceId, 'ws_1');
      assert.equal(req.channelId, 'ch_1');

      // The session MCP registration used the SAME token the driver got (no second token).
      assert.equal(
        fx.mcpServer.hasSession(created.sessionId),
        false,
        'session revoked on terminal',
      );
      const mcpConfig = JSON.parse(fs.readFileSync(req.mcpConfigPath!, 'utf8')) as {
        mcpServers: Record<string, { url?: string; headers?: Record<string, string> }>;
      };
      const entry = mcpConfig.mcpServers['agent-delegate'];
      assert.equal(entry?.url, 'http://127.0.0.1:45678/mcp');
      assert.equal(entry?.headers?.['Authorization'], `Bearer ${req.sessionMcpToken}`);

      const detail = DriverRunDetailResponseSchema.parse(fx.service.get(created.runId));
      assert.equal(detail.status, 'completed');
      assert.equal(detail.nativeSessionId, 'native_abc');
      assert.equal(detail.processRunId, 'proc_1');
      assert.equal(detail.logPath, '/logs/agent.jsonl');
      assert.equal(detail.error, null);
      assert.equal(detail.finishedAt !== null, true);
      assert.deepEqual(
        detail.events.map((e) => e.type),
        ['turn_started', 'text_delta', 'turn_completed'],
      );

      // Bus: run.<status> + agent.<type> frames with matching run_id.
      const types = fx.events.map((e) => e.event_type);
      assert.deepEqual(
        types.filter((t) => t.startsWith('run.')),
        ['run.starting', 'run.running', 'run.completed'],
      );
      assert.deepEqual(
        types.filter((t) => t.startsWith('agent.')),
        ['agent.turn_started', 'agent.text_delta', 'agent.turn_completed'],
      );
      for (const ev of fx.events) {
        EventEnvelopeSchema.parse(ev);
        assert.equal(ev.run_id, created.runId);
        assert.equal(ev.workspace_id, 'ws_1');
        assert.equal(ev.channel_id, 'ch_1');
      }
      const completed = fx.events.find((e) => e.event_type === 'run.completed');
      assert.deepEqual(completed?.payload, {
        runId: created.runId,
        sessionId: created.sessionId,
        adapterId: 'claude-code',
        status: 'completed',
      });
    } finally {
      await fx.dispose();
    }
  });

  it('rejects unknown adapters with ADAPTER_UNAVAILABLE and invalid bodies with INVALID_REQUEST before mounting', async () => {
    const fx = await makeFixture();
    try {
      await assert.rejects(
        () => fx.service.create({ adapterId: 'pi', prompt: 'hi' }),
        (err: unknown) =>
          err instanceof DriverRunServiceError && err.code === 'ADAPTER_UNAVAILABLE',
      );
      await assert.rejects(
        () => fx.service.create({ adapterId: 'nope', prompt: '' }),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST',
      );
      await assert.rejects(
        () => fx.service.create('not-an-object'),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST',
      );
      const sandboxEntries = fs.existsSync(path.join(fx.tmp, 'sessions'))
        ? fs.readdirSync(path.join(fx.tmp, 'sessions'))
        : [];
      assert.deepEqual(sandboxEntries, [], 'no session sandbox mounted for rejected requests');
    } finally {
      await fx.dispose();
    }
  });

  it('hang ->abort resolves {aborted:true,status:"aborted"} after handle.abort(); second abort ->{aborted:false}; unknown ->RUN_NOT_FOUND', async () => {
    const driver = makeStubDriver('claude-code', 'hang');
    const fx = await makeFixture(driver);
    try {
      const created = await fx.service.create({
        adapterId: 'claude-code',
        prompt: '[scenario:hang]',
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(fx.service.get(created.runId)?.status, 'running');

      const first = await fx.service.abort(created.runId);
      assert.deepEqual(first, { runId: created.runId, aborted: true, status: 'aborted' });
      assert.deepEqual(driver.abortCalls, [created.runId]);
      const second = await fx.service.abort(created.runId);
      assert.deepEqual(second, { runId: created.runId, aborted: false, status: 'aborted' });
      assert.equal(driver.abortCalls.length, 1, 'abort() is idempotent on terminal runs');
      assert.equal(fx.service.get(created.runId)?.finishedAt !== null, true);

      await assert.rejects(
        () => fx.service.abort('run_missing'),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'RUN_NOT_FOUND',
      );
      assert.equal(fx.service.get('run_missing'), null);
      assert.ok(fx.events.some((e) => e.event_type === 'run.aborted'));
    } finally {
      await fx.dispose();
    }
  });

  it('abort force-finalizes when the driver never settles after abort()', async () => {
    const driver = makeStubDriver('claude-code', 'never-settles-after-abort');
    const fx = await makeFixture(driver);
    try {
      const created = await fx.service.create({ adapterId: 'claude-code', prompt: 'x' });
      await new Promise((r) => setTimeout(r, 30));
      const t0 = Date.now();
      const res = await fx.service.abort(created.runId);
      assert.equal(res.aborted, true);
      assert.equal(res.status, 'aborted');
      assert.ok(Date.now() - t0 < 8000, 'force-finalize within the grace window');
    } finally {
      await fx.dispose();
    }
  });

  it('permission-hang: run ->awaiting_permission, pending row listed, resolve allow_once ->approved ->run completed; resolve again is already_resolved', async () => {
    const driver = makeStubDriver('claude-code', 'permission-hang');
    const fx = await makeFixture(driver);
    try {
      const created = await fx.service.create({
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang]',
      });
      const deadline = Date.now() + 5000;
      while (
        fx.service.get(created.runId)?.status !== 'awaiting_permission' &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(fx.service.get(created.runId)?.status, 'awaiting_permission');

      const pending = fx.service.listPermissions({ status: 'pending' });
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.runId, created.runId);
      assert.equal(pending[0]?.toolName, 'Bash');

      const resolved = fx.service.resolvePermission(pending[0]!.requestId, 'allow_once');
      assert.equal(resolved.status, 'resolved');
      assert.equal(resolved.request.decision, 'allow_once');

      await waitForTerminal(fx.service, created.runId);
      assert.equal(fx.service.get(created.runId)?.status, 'completed');

      const again = fx.service.resolvePermission(pending[0]!.requestId, 'deny');
      assert.equal(again.status, 'already_resolved');
      assert.equal(fx.service.resolvePermission('perm_unknown', 'deny').status, 'not_found');

      const statuses = fx.events.map((e) => e.event_type).filter((t) => t.startsWith('run.'));
      assert.deepEqual(statuses, [
        'run.starting',
        'run.running',
        'run.awaiting_permission',
        'run.running',
        'run.completed',
      ]);
      assert.ok(fx.events.some((e) => e.event_type === 'agent.permission_requested'));
      assert.ok(fx.events.some((e) => e.event_type === 'agent.permission_resolved'));
    } finally {
      await fx.dispose();
    }
  });

  it('exit-0 failure ->status failed with error message; out-of-scope edits force failed', async () => {
    const failing = makeStubDriver('claude-code', 'fail-exit0');
    const fx1 = await makeFixture(failing);
    try {
      const created = await fx1.service.create({
        adapterId: 'claude-code',
        prompt: '[scenario:exit0-error]',
      });
      await waitForTerminal(fx1.service, created.runId);
      const detail = fx1.service.get(created.runId)!;
      assert.equal(detail.status, 'failed');
      assert.equal(detail.error, 'result.is_error exit-0 failure');
      assert.equal(detail.nativeSessionId, 'native_fail');
    } finally {
      await fx1.dispose();
    }

    const oos = makeStubDriver('claude-code', 'out-of-scope');
    const fx2 = await makeFixture(oos);
    try {
      const created = await fx2.service.create({
        adapterId: 'claude-code',
        prompt: 'x',
        allowPaths: ['src/'],
      });
      await waitForTerminal(fx2.service, created.runId);
      const detail = fx2.service.get(created.runId)!;
      assert.equal(detail.status, 'failed');
      assert.match(detail.error ?? '', /Out-of-scope edits detected: \.\.\/outside\.txt/);
    } finally {
      await fx2.dispose();
    }
  });

  it('timeoutMs -> timed_out (authoritative over driver-reported aborted); disposeAll aborts active runs', async () => {
    const driver = makeStubDriver('claude-code', 'hang');
    const fx = await makeFixture(driver);
    try {
      const created = await fx.service.create({
        adapterId: 'claude-code',
        prompt: 'x',
        timeoutMs: 150,
      });
      await waitForTerminal(fx.service, created.runId);
      const detail = DriverRunDetailResponseSchema.parse(fx.service.get(created.runId));
      assert.equal(detail.status, 'timed_out');
      assert.match(detail.error ?? '', /timed out after 150ms/);
      assert.deepEqual(driver.abortCalls, [created.runId], 'timeout aborts the driver handle');
      assert.ok(fx.events.some((e) => e.event_type === 'run.timed_out'));
      // Aborting an already timed_out run reports aborted:false with the terminal status.
      assert.deepEqual(await fx.service.abort(created.runId), {
        runId: created.runId,
        aborted: false,
        status: 'timed_out',
      });
    } finally {
      await fx.dispose();
    }

    const driver2 = makeStubDriver('claude-code', 'never-settles-after-abort');
    const fx2 = await makeFixture(driver2);
    const created = await fx2.service.create({ adapterId: 'claude-code', prompt: 'y' });
    await new Promise((r) => setTimeout(r, 20));
    await fx2.service.disposeAll();
    assert.deepEqual(driver2.abortCalls, [created.runId]);
    assert.equal(fx2.service.get(created.runId), null);
    await assert.rejects(
      () => fx2.service.create({ adapterId: 'claude-code', prompt: 'z' }),
      (err: unknown) => err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST',
    );
    fx2.mcpServer.close();
    await fx2.eventBus.close();
    fx2.store.close();
    fs.rmSync(fx2.tmp, { recursive: true, force: true });
  });

  it('deterministic ids via idGenerator and tokens never equal the daemon token', async () => {
    const driver = makeStubDriver('claude-code', 'happy');
    const fx = await makeFixture(driver);
    try {
      let n = 0;
      const { paths, daemonToken } = initializeStateRoot(fx.tmp);
      const svc = new DriverRunService({
        localFs: nodeLocalFs,
        registry: fx.registry,
        mounter: new SessionOverlay({ statePaths: paths, daemonToken }),
        permissionBroker: fx.broker,
        mcpServer: fx.mcpServer,
        eventBus: fx.eventBus,
        getBaseUrl: () => '',
        daemonToken,
        idGenerator: () => `id_${++n}_${crypto.randomBytes(4).toString('hex')}`,
        env: {},
      });
      const created = await svc.create({ adapterId: 'claude-code', prompt: 'x' });
      assert.match(created.runId, /^id_1_[0-9a-f]{8}$/);
      assert.match(created.sessionId, /^sess_id_2_[0-9a-f]{8}$/);
      assert.notEqual(driver.startCalls[0]?.sessionMcpToken, daemonToken);
      await waitForTerminal(svc, created.runId);
    } finally {
      await fx.dispose();
    }
  });

  it('AUD-P0-03 & AUD-P0-05: forwards readOnly, trustMode, and workspaceBound to SessionOverlay configs', async () => {
    const driver = makeStubDriver('claude-code', 'happy');
    const fx = await makeFixture(driver);
    try {
      const roRun = await fx.service.create({
        adapterId: 'claude-code',
        prompt: 'read only',
        readOnly: true,
        trustMode: 'full_trust',
        workspaceBound: true,
      });
      await waitForTerminal(fx.service, roRun.runId);
      const roReq = driver.startCalls[0]!;
      const roSandboxDir = roReq.sandboxDir!;
      const codexToml = fs.readFileSync(
        path.join(roSandboxDir, 'codex-home', 'config.toml'),
        'utf8',
      );
      assert.ok(codexToml.includes('approval_policy = "on-request"'));
      assert.ok(codexToml.includes('sandbox_mode = "read-only"'));
      const ocConfig = JSON.parse(
        fs.readFileSync(path.join(roSandboxDir, 'opencode-config', 'opencode.json'), 'utf8'),
      ) as { permission: Record<string, string> };
      assert.equal(ocConfig.permission['edit'], 'deny');
      assert.equal(ocConfig.permission['bash'], 'deny');
      assert.equal(ocConfig.permission['read'], 'allow');

      const repolessRun = await fx.service.create({
        adapterId: 'claude-code',
        prompt: 'chat only',
        workspaceBound: false,
      });
      await waitForTerminal(fx.service, repolessRun.runId);
      const repolessSandboxDir = driver.startCalls[1]!.sandboxDir!;
      const repolessToml = fs.readFileSync(
        path.join(repolessSandboxDir, 'codex-home', 'config.toml'),
        'utf8',
      );
      assert.ok(repolessToml.includes('approval_policy = "on-request"'));
      assert.ok(repolessToml.includes('sandbox_mode = "read-only"'));
      const repolessOc = JSON.parse(
        fs.readFileSync(path.join(repolessSandboxDir, 'opencode-config', 'opencode.json'), 'utf8'),
      ) as { permission: Record<string, string> };
      assert.equal(repolessOc.permission['read'], 'deny');
      assert.equal(repolessOc.permission['edit'], 'deny');
    } finally {
      await fx.dispose();
    }
  });
});
