import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type CanonicalAgentEvent, SteerChannelResponseSchema } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import {
  type AgentDriver,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  SteerFallbackError,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';
import type { DaemonRequestContext } from './types.js';
import { createV4RuntimeRoutes } from './runtime-routes.js';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function ts(): string {
  return new Date().toISOString();
}

interface ControlledTurn {
  readonly runId: string;
  readonly sessionId: string;
  readonly req: DriverTurnRequest;
  aborted: boolean;
  release(result: DriverTurnResult): void;
  pushText(delta: string): void;
  close(): void;
}

interface RaceDriver extends AgentDriver {
  readonly turns: ControlledTurn[];
  readonly disposeSessionCalls: string[];
  readonly startOrder: string[];
}

function makeRaceDriver(opts?: {
  readonly disposeDelayMs?: number;
  readonly delayAbortSettlement?: boolean;
  readonly emitNativeSessionOnTurnStart?: boolean;
  readonly onDisposeSession?: (sessionId: string) => void;
}): RaceDriver {
  const turns: ControlledTurn[] = [];
  const disposeSessionCalls: string[] = [];
  const startOrder: string[] = [];
  const inFlight = new Map<string, ControlledTurn>();

  const driver: RaceDriver = {
    adapterId: 'codex',
    capabilities: CAPS,
    turns,
    disposeSessionCalls,
    startOrder,
    async probe() {
      return {
        adapterId: 'codex',
        installed: true,
        executablePath: '/bin/fake-codex',
        version: '0.174.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req: DriverTurnRequest): DriverTurnHandle {
      startOrder.push(`start:${req.runId}`);
      const queue: CanonicalAgentEvent[] = [];
      const waiters: Array<() => void> = [];
      let closed = false;
      let settled = false;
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

      const turn: ControlledTurn = {
        runId: req.runId,
        sessionId: req.sessionId,
        req,
        aborted: false,
        pushText(delta: string) {
          pushEvent(
            createCanonicalEvent({
              type: 'text_delta',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts(),
              delta,
            }),
          );
        },
        close() {
          closeEvents();
        },
        release(r: DriverTurnResult) {
          if (settled) {
            return;
          }
          settled = true;
          inFlight.delete(req.runId);
          closeEvents();
          resolveResult(r);
        },
      };
      turns.push(turn);
      inFlight.set(req.runId, turn);

      queueMicrotask(() => {
        pushEvent(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts(),
            adapterId: 'codex',
            ...(opts?.emitNativeSessionOnTurnStart ? { nativeSessionId: `thr_${req.runId}` } : {}),
          }),
        );
      });

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'codex',
        events: iterate(),
        result,
        async steer() {
          throw new SteerFallbackError('exec fallback requires abort_resume');
        },
        async abort() {
          turn.aborted = true;
          if (!opts?.delayAbortSettlement) {
            turn.release({
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'codex',
              status: 'aborted',
              nativeSessionId: opts?.emitNativeSessionOnTurnStart ? `thr_${req.runId}` : null,
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text: '',
              durationMs: 1,
              exitCode: null,
              failureReason: 'aborted',
              errorMessage: 'Aborted.',
            });
          }
        },
      };
    },
    async resolvePermission() {},
    async disposeSession(sessionId: string) {
      disposeSessionCalls.push(sessionId);
      opts?.onDisposeSession?.(sessionId);
      if (opts?.disposeDelayMs && opts.disposeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.disposeDelayMs));
      }
      startOrder.push(`disposeSession:${sessionId}`);
      // Mirror real Codex/OpenCode/Pi drivers: disposeSession aborts any in-flight turn for sessionId!
      for (const active of [...inFlight.values()]) {
        if (active.sessionId === sessionId) {
          active.aborted = true;
          active.release({
            runId: active.runId,
            sessionId: active.sessionId,
            adapterId: 'codex',
            status: 'aborted',
            nativeSessionId: null,
            processRunId: active.runId,
            logPath: null,
            stderrPath: null,
            text: '',
            durationMs: 1,
            exitCode: null,
            failureReason: 'aborted',
            errorMessage: 'Killed by disposeSession.',
          });
        }
      }
    },
  };

  return driver;
}

function makeMockMcpHub() {
  const issuedByToken = new Map<string, { runId: string; sessionId: string }>();
  const revokedTokens: string[] = [];
  const reapedSessions: string[] = [];
  let seq = 0;

  return {
    issuedByToken,
    revokedTokens,
    reapedSessions,
    hub: {
      issueRunToken(input: { runId: string; sessionId: string }) {
        const token = `hub_tok_${++seq}_${input.runId}`;
        issuedByToken.set(token, { runId: input.runId, sessionId: input.sessionId });
        return token;
      },
      async revokeRunToken(token: string) {
        revokedTokens.push(token);
        issuedByToken.delete(token);
        return true;
      },
      async revokeRunTokensByRunId(runId: string) {
        let count = 0;
        for (const [tok, binding] of [...issuedByToken.entries()]) {
          if (binding.runId === runId) {
            issuedByToken.delete(tok);
            revokedTokens.push(tok);
            count += 1;
          }
        }
        return count;
      },
      async reapSession(sessionId: string) {
        reapedSessions.push(sessionId);
        for (const [tok, binding] of [...issuedByToken.entries()]) {
          if (binding.sessionId === sessionId) {
            issuedByToken.delete(tok);
          }
        }
      },
      async reapWorktree() {},
    },
  };
}

async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('AD-16 abort_resume steer race regressions', { timeout: 60_000 }, () => {
  it('delayed awaitResult/finalizeWithCleanup after ABORT_GRACE_MS NEVER disposes or reaps newRunId sharing sessionId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-16-race-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const driver = makeRaceDriver({
      delayAbortSettlement: true,
      emitNativeSessionOnTurnStart: true,
    });
    const registry = new DriverRegistry();
    registry.register(driver);
    const mockHub = makeMockMcpHub();

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      rosterAgentsRepo: store.repos.rosterAgents,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      keepCompletedSessions: true,
      abortGraceMs: 60,
      sessionTeardownGraceMs: 20,
    });

    try {
      const sessionId = 'sess_steer_race_1';

      // 1. Start oldRunId and wait until it is running.
      const oldRun = await service.create({
        adapterId: 'codex',
        sessionId,
        prompt: 'QA-A-START',
      });
      await waitUntil(() => service.get(oldRun.runId)?.status === 'running');
      const oldTurn = driver.turns[0]!;
      const oldHubTok = mockHub.hub.issueRunToken({ runId: oldRun.runId, sessionId });
      assert.ok(oldHubTok);

      // 2. Abort oldRunId: handle.result stays pending past ABORT_GRACE_MS (60ms), so abort() force-finalizes.
      const abortRes = await service.abort(oldRun.runId);
      assert.equal(abortRes.aborted, true);
      assert.equal(abortRes.status, 'aborted');
      // Native session id emitted in turn_started is preserved even when force-finalized!
      assert.equal(service.get(oldRun.runId)?.nativeSessionId, `thr_${oldRun.runId}`);

      // 3. Immediately start newRunId on the SAME sessionId (abort_resume).
      const newRun = await service.create({
        adapterId: 'codex',
        sessionId,
        prompt: 'QA-B-FINAL',
      });
      await waitUntil(() => service.get(newRun.runId)?.status === 'running');
      const newTurn = driver.turns[1]!;
      const newHubTok = mockHub.hub.issueRunToken({ runId: newRun.runId, sessionId });
      assert.equal(mcpServer.hasSession(sessionId), true);
      assert.equal(mcpServer.getSession(sessionId)?.runId, newRun.runId);

      // 4. Now release oldTurn's delayed handle.result WHILE newRunId is mid-turn!
      oldTurn.release({
        runId: oldRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'aborted',
        nativeSessionId: `thr_${oldRun.runId}`,
        processRunId: oldRun.runId,
        logPath: null,
        stderrPath: null,
        text: '',
        durationMs: 120,
        exitCode: null,
        failureReason: 'aborted',
        errorMessage: 'Delayed exit after ABORT_GRACE_MS',
      });
      // Allow awaitResult() -> finalizeWithCleanup() microtasks to run.
      await new Promise((r) => setTimeout(r, 60));

      // 5. Verify newRunId was NOT killed, NOT disposed, and NOT reaped!
      assert.equal(
        driver.disposeSessionCalls.length,
        0,
        'oldRun delayed cleanup MUST NOT call driver.disposeSession',
      );
      assert.equal(
        mockHub.reapedSessions.length,
        0,
        'oldRun delayed cleanup MUST NOT call mcpHub.reapSession',
      );
      assert.equal(mockHub.issuedByToken.has(newHubTok), true, 'newRun hub token must stay active');
      assert.equal(
        mcpServer.hasSession(sessionId),
        true,
        'newRun MCP session must stay registered',
      );
      assert.equal(mcpServer.getSession(sessionId)?.runId, newRun.runId);
      assert.equal(newTurn.aborted, false, 'newRun turn must NOT be aborted');
      assert.equal(service.get(newRun.runId)?.status, 'running');

      // 6. Complete newRunId cleanly and verify steered output.
      newTurn.pushText('QA-B-FINAL');
      newTurn.release({
        runId: newRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'completed',
        nativeSessionId: `thr_${oldRun.runId}`,
        processRunId: newRun.runId,
        logPath: null,
        stderrPath: null,
        text: 'QA-B-FINAL',
        durationMs: 10,
        exitCode: 0,
      });
      const newCompletion = await service.waitForRun(newRun.runId);
      assert.equal(newCompletion.status, 'completed');
      assert.equal(newCompletion.text, 'QA-B-FINAL');
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('POST /api/channels/:id/steer abort_resume survives ABORT_GRACE_MS delayed exit without killing newRunId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-16-route-race-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const driver = makeRaceDriver({
      delayAbortSettlement: true,
      emitNativeSessionOnTurnStart: true,
    });
    const registry = new DriverRegistry();
    registry.register(driver);
    const mockHub = makeMockMcpHub();

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      rosterAgentsRepo: store.repos.rosterAgents,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      keepCompletedSessions: true,
      abortGraceMs: 60,
      sessionTeardownGraceMs: 20,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: `ws_${crypto.randomBytes(4).toString('hex')}`,
        name: 'Steer Race WS',
        repoPath: null,
        kind: 'virtual',
        createdAt: ts(),
        updatedAt: ts(),
      });
      const agent = store.repos.rosterAgents.create({
        id: `ag_${crypto.randomBytes(4).toString('hex')}`,
        displayName: 'Codex Exec Specialist',
        adapterId: 'codex',
        canDelegate: false,
        enabled: true,
        createdAt: ts(),
        updatedAt: ts(),
      });
      const channel = store.repos.channels.create({
        id: `ch_${crypto.randomBytes(4).toString('hex')}`,
        workspaceId: ws.id,
        type: 'group',
        title: 'Steer Race Group',
        createdAt: ts(),
        updatedAt: ts(),
      });

      const sharedSessionId = `grp_${channel.id}_${agent.id}`;
      const oldRun = await service.create({
        adapterId: 'codex',
        workspaceId: ws.id,
        channelId: channel.id,
        rosterAgentId: agent.id,
        sessionId: sharedSessionId,
        prompt: 'QA-A-START',
      });
      await waitUntil(() => service.get(oldRun.runId)?.status === 'running');
      const oldTurn = driver.turns[0]!;

      let resumedRunId: string | null = null;
      const routes = createV4RuntimeRoutes({
        modelProbe: {
          async getModels() {
            throw new Error('unused');
          },
        },
        driverRunService: service,
        channelQueue: {
          enqueue() {
            throw new Error('unused');
          },
          clear() {
            return 0;
          },
          beginSteer() {},
          async endSteer() {
            return false;
          },
          async drainNextIfIdle() {
            return false;
          },
        },
        groups: {
          updateChannel() {
            throw new Error('unused');
          },
          async postMessage() {
            throw new Error('unused');
          },
          async abortChannelTurn() {
            await service.abort(oldRun.runId);
            return { channel: channel as never, abortedRunIds: [oldRun.runId] };
          },
          validateMessageAttachments() {},
          resumeGroupFromSteer(_chId, prompt) {
            void service
              .create({
                adapterId: 'codex',
                workspaceId: ws.id,
                channelId: channel.id,
                rosterAgentId: agent.id,
                sessionId: sharedSessionId,
                prompt,
              })
              .then((created) => {
                resumedRunId = created.runId;
              });
            return {
              message: store.repos.messages.create({
                channelId: channel.id,
                senderType: 'user',
                senderAgentId: null,
                content: prompt,
                metadata: { steered: true },
                createdAt: ts(),
              }),
              triggeredTurnLoop: true,
              mentionedAgentIds: [],
            };
          },
        },
        dagOrchestrator: {
          async abortPlannerChannel() {
            return [];
          },
        },
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        steerResumeWaitMs: 2000,
        steerTeardownWaitMs: 20,
      });

      const steerRoute = routes.find((r) => r.path === '/api/channels/:id/steer');
      assert.ok(steerRoute);

      let responseStatus = 0;
      let responseBody: unknown = null;
      const ctx: DaemonRequestContext = {
        req: {} as never,
        res: {} as never,
        method: 'POST',
        pathname: `/api/channels/${channel.id}/steer`,
        params: { id: channel.id },
        searchParams: new URLSearchParams(),
        securityPolicy: {} as never,
        async readJsonBody<T>() {
          return { prompt: 'QA-B-FINAL' } as T;
        },
        sendJson(status: number, body: unknown) {
          responseStatus = status;
          responseBody = body;
        },
        sendError() {},
      };

      await steerRoute.handler(ctx);
      assert.equal(responseStatus, 200);
      const parsed = SteerChannelResponseSchema.parse(responseBody);
      assert.equal(parsed.mode, 'abort_resume');
      assert.equal(parsed.runId, oldRun.runId);
      assert.ok(parsed.newRunId !== null && parsed.newRunId !== oldRun.runId);
      assert.equal(parsed.newRunId, resumedRunId);

      const newRunId = parsed.newRunId!;
      await waitUntil(() => service.get(newRunId)?.status === 'running');
      const newTurn = driver.turns[1]!;

      // Release oldTurn's delayed exit AFTER newRunId is running!
      oldTurn.release({
        runId: oldRun.runId,
        sessionId: sharedSessionId,
        adapterId: 'codex',
        status: 'aborted',
        nativeSessionId: `thr_${oldRun.runId}`,
        processRunId: oldRun.runId,
        logPath: null,
        stderrPath: null,
        text: '',
        durationMs: 120,
        exitCode: null,
        failureReason: 'aborted',
        errorMessage: 'Delayed exit',
      });
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(driver.disposeSessionCalls.length, 0);
      assert.equal(mockHub.reapedSessions.length, 0);
      assert.equal(newTurn.aborted, false);
      assert.equal(service.get(newRunId)?.status, 'running');

      newTurn.pushText('QA-B-FINAL');
      newTurn.release({
        runId: newRunId,
        sessionId: sharedSessionId,
        adapterId: 'codex',
        status: 'completed',
        nativeSessionId: `thr_${oldRun.runId}`,
        processRunId: newRunId,
        logPath: null,
        stderrPath: null,
        text: 'QA-B-FINAL',
        durationMs: 10,
        exitCode: 0,
      });
      const completion = await service.waitForRun(newRunId);
      assert.equal(completion.status, 'completed');
      assert.equal(completion.text, 'QA-B-FINAL');
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('abort() waits for full finalizeWithCleanup (async driver.disposeSession) so newRunId never races oldRunId teardown', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-16-async-dispose-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    // Even though handle.result resolves immediately in abort(), driver.disposeSession takes 50ms!
    const driver = makeRaceDriver({ disposeDelayMs: 50, delayAbortSettlement: false });
    const registry = new DriverRegistry();
    registry.register(driver);

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      keepCompletedSessions: true,
    });

    try {
      const sessionId = 'sess_async_dispose';
      const oldRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'A' });
      await waitUntil(() => service.get(oldRun.runId)?.status === 'running');

      await service.abort(oldRun.runId);
      await service.waitForRun(oldRun.runId);

      // Immediately start newRunId on the same sessionId.
      const newRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'B' });
      await waitUntil(() => service.get(newRun.runId)?.status === 'running');
      const newTurn = driver.turns[1]!;

      assert.deepEqual(driver.startOrder, [
        `start:${oldRun.runId}`,
        `disposeSession:${sessionId}`,
        `start:${newRun.runId}`,
      ]);
      assert.equal(newTurn.aborted, false);

      newTurn.pushText('QA-B-FINAL');
      newTurn.release({
        runId: newRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'completed',
        nativeSessionId: 'thr_b',
        processRunId: newRun.runId,
        logPath: null,
        stderrPath: null,
        text: 'QA-B-FINAL',
        durationMs: 5,
        exitCode: 0,
      });
      const completion = await service.waitForRun(newRun.runId);
      assert.equal(completion.status, 'completed');
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serializes per-sessionId spawn and waits boundedly for an exiting child teardown before starting newRunId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-16-bounded-wait-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const driver = makeRaceDriver({ delayAbortSettlement: true });
    const registry = new DriverRegistry();
    registry.register(driver);

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      abortGraceMs: 40,
      sessionTeardownGraceMs: 400,
    });

    try {
      const sessionId = 'sess_bounded_wait';
      const oldRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'A' });
      await waitUntil(() => service.get(oldRun.runId)?.status === 'running');
      const oldTurn = driver.turns[0]!;

      await service.abort(oldRun.runId);
      assert.equal(driver.disposeSessionCalls.length, 0);

      // Schedule oldTurn's delayed exit 80ms after abort() returned (inside sessionTeardownGraceMs: 400).
      setTimeout(() => {
        oldTurn.release({
          runId: oldRun.runId,
          sessionId,
          adapterId: 'codex',
          status: 'aborted',
          nativeSessionId: null,
          processRunId: oldRun.runId,
          logPath: null,
          stderrPath: null,
          text: '',
          durationMs: 120,
          exitCode: null,
          failureReason: 'aborted',
          errorMessage: 'Settled just after abortGraceMs',
        });
      }, 80);

      // create() must wait boundedly for oldRun's teardown to finish BEFORE starting newRunId!
      const newRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'B' });
      assert.deepEqual(driver.startOrder, [
        `start:${oldRun.runId}`,
        `disposeSession:${sessionId}`,
        `start:${newRun.runId}`,
      ]);

      const newTurn = driver.turns[1]!;
      newTurn.release({
        runId: newRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'completed',
        nativeSessionId: 'thr_b',
        processRunId: newRun.runId,
        logPath: null,
        stderrPath: null,
        text: 'OK',
        durationMs: 5,
        exitCode: 0,
      });
      assert.equal((await service.waitForRun(newRun.runId)).status, 'completed');
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('delayed oldRun teardown settling AFTER newRunId already completed does not dispose retained session', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-16-retained-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const driver = makeRaceDriver({ delayAbortSettlement: true });
    const registry = new DriverRegistry();
    registry.register(driver);
    const mockHub = makeMockMcpHub();

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      rosterAgentsRepo: store.repos.rosterAgents,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      keepCompletedSessions: true,
      abortGraceMs: 40,
      sessionTeardownGraceMs: 10,
    });

    try {
      const sessionId = 'sess_retained_after_race';
      const oldRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'A' });
      await waitUntil(() => service.get(oldRun.runId)?.status === 'running');
      const oldTurn = driver.turns[0]!;

      await service.abort(oldRun.runId);
      const newRun = await service.create({ adapterId: 'codex', sessionId, prompt: 'B' });
      await waitUntil(() => service.get(newRun.runId)?.status === 'running');
      const newTurn = driver.turns[1]!;

      // Complete newRunId BEFORE oldTurn settles!
      newTurn.release({
        runId: newRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'completed',
        nativeSessionId: 'thr_b',
        processRunId: newRun.runId,
        logPath: null,
        stderrPath: null,
        text: 'DONE',
        durationMs: 5,
        exitCode: 0,
      });
      assert.equal((await service.waitForRun(newRun.runId)).status, 'completed');
      assert.equal(mcpServer.hasSession(sessionId), true);
      const reapedBeforeOldRelease = mockHub.reapedSessions.length;

      // Now release oldTurn late.
      oldTurn.release({
        runId: oldRun.runId,
        sessionId,
        adapterId: 'codex',
        status: 'aborted',
        nativeSessionId: null,
        processRunId: oldRun.runId,
        logPath: null,
        stderrPath: null,
        text: '',
        durationMs: 120,
        exitCode: null,
        failureReason: 'aborted',
        errorMessage: 'Very late exit',
      });
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(driver.disposeSessionCalls.length, 0);
      assert.equal(mockHub.reapedSessions.length, reapedBeforeOldRelease);
      assert.equal(
        mcpServer.hasSession(sessionId),
        true,
        'retained completed session must remain registered',
      );
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
