import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService, mergeOperatorBinaryOverrides } from '../../application/runs/index.js';

/**
 * F20 regression tests (additive):
 *  1. Operator `AGENT_DELEGATE_*_BIN` overrides reach the driver even when the service env
 *     snapshot lacks them — WITHOUT leaking any token/secret into the child env.
 *  2. Run-level deny semantics: a driver that ends its turn gracefully (`completed`, F16) after
 *     a denied permission still finalizes the RUN as `failed`, both when the deny is observed
 *     via a `permission_resolved` event and via `service.resolvePermission()` alone.
 */

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

const BIN_KEYS = [
  'AGENT_DELEGATE_CLAUDE_BIN',
  'AGENT_DELEGATE_CODEX_BIN',
  'AGENT_DELEGATE_OPENCODE_BIN',
  'AGENT_DELEGATE_PI_BIN',
  'AGENT_DELEGATE_ANTIGRAVITY_BIN',
  'AGENT_DELEGATE_AGY_BIN',
] as const;

function ts(): string {
  return new Date().toISOString();
}

interface StubDriver extends AgentDriver {
  readonly startEnvs: Array<NodeJS.ProcessEnv | undefined>;
  readonly startTokens: Array<string | undefined>;
}

/**
 * Stub driver: requests a Bash approval through the REAL broker, awaits the outcome, then ends
 * the turn `completed` regardless of the decision (mirrors the F16 claude driver contract: the
 * CLI turn ends gracefully with a denied tool_result). `emitResolvedEvent` controls whether a
 * `permission_resolved` canonical event is emitted for the deny.
 */
function makeDenyStub(broker: PermissionBroker, emitResolvedEvent: boolean): StubDriver {
  const startEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
  const startTokens: Array<string | undefined> = [];
  return {
    adapterId: 'claude-code',
    capabilities: CAPS,
    startEnvs,
    startTokens,
    async probe() {
      return {
        adapterId: 'claude-code',
        installed: true,
        executablePath: '/bin/x',
        version: '1',
        authStatus: 'unknown',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req): DriverTurnHandle {
      startEnvs.push(req.env);
      startTokens.push(req.sessionMcpToken);
      const queue: CanonicalAgentEvent[] = [];
      const waiters: Array<() => void> = [];
      let closed = false;
      const notify = (): void => {
        while (waiters.length > 0) {
          waiters.shift()!();
        }
      };
      const push = (ev: CanonicalAgentEvent): void => {
        queue.push(ev);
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
      const { runId, sessionId } = req;
      queueMicrotask(() => {
        push(
          createCanonicalEvent({
            type: 'turn_started',
            runId,
            sessionId,
            timestamp: ts(),
            adapterId: 'claude-code',
          }),
        );
        void (async () => {
          const outcomePromise = broker.requestApproval({
            runId,
            sessionId,
            adapterId: 'claude-code',
            toolName: 'Bash',
            category: 'bash',
            description: 'run ls',
            requestId: `perm_deny_${runId}`,
          });
          push(
            createCanonicalEvent({
              type: 'permission_requested',
              runId,
              sessionId,
              timestamp: ts(),
              requestId: `perm_deny_${runId}`,
              toolName: 'Bash',
              category: 'bash',
              description: 'run ls',
            }),
          );
          const outcome = await outcomePromise;
          if (emitResolvedEvent) {
            push(
              createCanonicalEvent({
                type: 'permission_resolved',
                runId,
                sessionId,
                timestamp: ts(),
                requestId: outcome.requestId ?? `perm_deny_${runId}`,
                decision: outcome.decision,
              }),
            );
          }
          closed = true;
          notify();
          resolveResult({
            runId,
            sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: 'native_deny',
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text: 'Tool execution denied',
            durationMs: 1,
            exitCode: 0,
          });
        })();
      });
      return {
        runId,
        sessionId,
        adapterId: 'claude-code',
        events: iterate(),
        result,
        async abort() {
          closed = true;
          notify();
        },
      };
    },
    async resolvePermission() {
      // Resolved through the shared broker by the service.
    },
    async disposeSession() {
      // No-op stub.
    },
  };
}

interface Fixture {
  readonly service: DriverRunService;
  readonly broker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly daemonToken: string;
  readonly tmp: string;
  dispose(): Promise<void>;
}

async function makeFixture(
  makeDriver: (broker: PermissionBroker) => StubDriver,
): Promise<Fixture & { readonly driver: StubDriver }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-f20reg-'));
  const { paths, daemonToken } = initializeStateRoot(tmp);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const registry = new DriverRegistry();
  const driver = makeDriver(broker);
  registry.register(driver);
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
    // Deliberately REDUCED env snapshot: no AGENT_DELEGATE_*_BIN keys at all.
    env: { PATH: process.env['PATH'] ?? '', HOME: tmp },
    userHomeDir: tmp,
  });
  return {
    service,
    broker,
    mcpServer,
    daemonToken,
    tmp,
    driver,
    async dispose() {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

async function waitFor<T>(probe: () => T | null, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== null) {
      return value;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not met within timeout');
}

describe(
  'F20 regressions: operator BIN env passthrough (no secrets) + run-level deny semantics',
  { timeout: 60_000 },
  () => {
    it('mergeOperatorBinaryOverrides: sandbox env wins, only the 4 BIN keys pass, token-bearing values are dropped', () => {
      const sandbox: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        AGENT_DELEGATE_CLAUDE_BIN: '/sandbox/claude',
        CODEX_HOME: '/sandbox/codex-home',
      };
      const proc: NodeJS.ProcessEnv = {
        AGENT_DELEGATE_CLAUDE_BIN: '/operator/claude',
        AGENT_DELEGATE_CODEX_BIN: '/operator/codex',
        AGENT_DELEGATE_OPENCODE_BIN: 'prefix-secret-suffix',
        AGENT_DELEGATE_PI_BIN: '/operator/pi',
        DAEMON_TOKEN: 'secret',
        HOME: '/operator/home',
      };
      const merged = mergeOperatorBinaryOverrides(sandbox, proc, ['secret', 'sess-token']);
      assert.equal(merged['AGENT_DELEGATE_CLAUDE_BIN'], '/sandbox/claude', 'sandbox env must win');
      assert.equal(merged['AGENT_DELEGATE_CODEX_BIN'], '/operator/codex');
      assert.equal(merged['AGENT_DELEGATE_PI_BIN'], '/operator/pi');
      assert.equal(
        merged['AGENT_DELEGATE_OPENCODE_BIN'],
        undefined,
        'secret-bearing override must be dropped',
      );
      assert.equal(merged['DAEMON_TOKEN'], undefined, 'non-BIN keys never pass');
      assert.equal(merged['HOME'], undefined, 'non-BIN keys never pass');
      assert.equal(merged['CODEX_HOME'], '/sandbox/codex-home', 'isolation keys untouched');
      assert.equal(sandbox['AGENT_DELEGATE_CODEX_BIN'], undefined, 'input env never mutated');
    });

    it('driver receives operator AGENT_DELEGATE_*_BIN overrides absent from the service env; no daemon/session token leaks into the child env', async () => {
      // Simulate the measurement environment: the daemon process carries the four overrides.
      const saved = new Map<string, string | undefined>();
      for (const key of BIN_KEYS) {
        saved.set(key, process.env[key]);
        process.env[key] = `/operator/bin/${key}`;
      }
      const savedDaemonTokenEnv = process.env['DAEMON_TOKEN'];
      const operatorDaemonTokenValue = 'operator-env-token-value-9f3c';
      process.env['DAEMON_TOKEN'] = operatorDaemonTokenValue;
      const fx = await makeFixture((broker) => makeDenyStub(broker, true));
      try {
        const created = await fx.service.create({
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] x',
        });
        await waitFor(() =>
          fx.service.get(created.runId)?.status === 'awaiting_permission' ? true : null,
        );
        const pending = fx.service.listPermissions({ status: 'pending' });
        assert.equal(pending.length, 1);
        fx.service.resolvePermission(pending[0]!.requestId, 'allow_once');
        await waitFor(() => {
          const d = fx.service.get(created.runId);
          return d !== null && (d.status === 'completed' || d.status === 'failed') ? d : null;
        });

        assert.equal(fx.driver.startEnvs.length, 1);
        const env = fx.driver.startEnvs[0]!;
        for (const key of BIN_KEYS) {
          assert.equal(
            env[key],
            `/operator/bin/${key}`,
            `${key} operator override must reach the driver`,
          );
        }
        // No secrets: forbidden token keys stay stripped, and no value contains the daemon token
        // or the session MCP token.
        assert.equal(env['DAEMON_TOKEN'], undefined);
        assert.equal(env['AGENT_DELEGATE_DAEMON_TOKEN'], undefined);
        const sessionToken = fx.driver.startTokens[0]!;
        assert.equal(typeof sessionToken, 'string');
        assert.equal(sessionToken.length, 64);
        for (const [key, value] of Object.entries(env)) {
          if (typeof value === 'string') {
            assert.equal(
              value.includes(fx.daemonToken),
              false,
              `${key} must not contain the daemon token`,
            );
            assert.equal(
              value.includes(sessionToken),
              false,
              `${key} must not contain the session MCP token`,
            );
            assert.equal(
              value.includes(operatorDaemonTokenValue),
              false,
              `${key} must not contain the operator DAEMON_TOKEN value`,
            );
          }
        }
      } finally {
        await fx.dispose();
        for (const key of BIN_KEYS) {
          const prev = saved.get(key);
          if (prev === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = prev;
          }
        }
        if (savedDaemonTokenEnv === undefined) {
          delete process.env['DAEMON_TOKEN'];
        } else {
          process.env['DAEMON_TOKEN'] = savedDaemonTokenEnv;
        }
      }
    });

    it('deny via permission_resolved event: driver reports completed but the RUN finalizes failed and the session is revoked', async () => {
      const fx = await makeFixture((broker) => makeDenyStub(broker, true));
      try {
        const created = await fx.service.create({
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] x',
        });
        await waitFor(() =>
          fx.service.get(created.runId)?.status === 'awaiting_permission' ? true : null,
        );
        const pending = fx.service.listPermissions({ status: 'pending' });
        assert.equal(pending.length, 1);
        const resolved = fx.service.resolvePermission(pending[0]!.requestId, 'deny', 'not allowed');
        assert.equal(resolved.status, 'resolved');
        const detail = await waitFor(() => {
          const d = fx.service.get(created.runId);
          return d !== null &&
            (d.status === 'completed' || d.status === 'failed' || d.status === 'aborted')
            ? d
            : null;
        });
        assert.equal(
          detail.status,
          'failed',
          'denied permission must fail the run even when the driver turn completes',
        );
        assert.match(detail.error ?? '', /denied/i);
        assert.equal(
          fx.mcpServer.hasSession(created.sessionId),
          false,
          'failed run revokes the MCP session',
        );
      } finally {
        await fx.dispose();
      }
    });

    it('deny without a permission_resolved event: resolvePermission() alone still fails the run', async () => {
      const fx = await makeFixture((broker) => makeDenyStub(broker, false));
      try {
        const created = await fx.service.create({
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] x',
        });
        await waitFor(() =>
          fx.service.get(created.runId)?.status === 'awaiting_permission' ? true : null,
        );
        const pending = fx.service.listPermissions({ status: 'pending' });
        assert.equal(pending.length, 1);
        fx.service.resolvePermission(pending[0]!.requestId, 'deny');
        const detail = await waitFor(() => {
          const d = fx.service.get(created.runId);
          return d !== null &&
            (d.status === 'completed' || d.status === 'failed' || d.status === 'aborted')
            ? d
            : null;
        });
        assert.equal(detail.status, 'failed');
      } finally {
        await fx.dispose();
      }
    });

    it('allow_once keeps the completed status (deny tracking must not affect approved runs)', async () => {
      const fx = await makeFixture((broker) => makeDenyStub(broker, true));
      try {
        const created = await fx.service.create({
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] x',
        });
        await waitFor(() =>
          fx.service.get(created.runId)?.status === 'awaiting_permission' ? true : null,
        );
        const pending = fx.service.listPermissions({ status: 'pending' });
        fx.service.resolvePermission(pending[0]!.requestId, 'allow_once');
        const detail = await waitFor(() => {
          const d = fx.service.get(created.runId);
          return d !== null &&
            (d.status === 'completed' || d.status === 'failed' || d.status === 'aborted')
            ? d
            : null;
        });
        assert.equal(detail.status, 'completed');
        assert.equal(detail.error, null);
      } finally {
        await fx.dispose();
      }
    });
  },
);
