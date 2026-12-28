import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  DriverRunDetailResponseSchema,
  type EventEnvelope,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { reconcileInterruptedChannelRunsOnStartup } from '../../composition/startup-run-reconciler.js';
import { initializeStateRoot, type StatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { reconcilePlansOnStartup } from '../../application/plans/startup-reconciler.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import {
  DriverRunService,
  DriverRunServiceError,
  INTERRUPTED_RUN_ERROR_MESSAGE,
} from '../../application/runs/index.js';
import { api, cleanupDir, makeIsolatedEnv } from '@agent-delegate/test-kit';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:00:01.000Z';
const T2 = '2026-12-01T00:00:02.000Z';
const T_RECOVERED = '2026-12-02T00:00:00.000Z';

interface RecoveryFixture {
  readonly tmp: string;
  readonly paths: StatePaths;
  readonly daemonToken: string;
  readonly store: SqliteStore;
  readonly eventBus: EventBus;
  readonly mcpServer: McpPermissionServer;
  readonly broker: PermissionBroker;
  readonly service: DriverRunService;
  /** A fresh service over the same persisted store — simulates a daemon restart. */
  newServiceInstance(now?: () => string): DriverRunService;
  dispose(): Promise<void>;
}

function makeRecoveryFixture(): RecoveryFixture {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-dr-recovery-'));
  const { paths, daemonToken } = initializeStateRoot(tmp);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const mounter = new SessionOverlay({ statePaths: paths, daemonToken });
  const registry = new DriverRegistry();
  const newServiceInstance = (
    now: () => string = () => new Date().toISOString(),
  ): DriverRunService =>
    new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45678',
      daemonToken,
      processRunsRepo: store.repos.processRuns,
      eventsLogRepo: store.repos.eventsLog,
      env: {},
      userHomeDir: tmp,
      now,
    });
  const service = newServiceInstance();
  return {
    tmp,
    paths,
    daemonToken,
    store,
    eventBus,
    mcpServer,
    broker,
    service,
    newServiceInstance,
    async dispose() {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function turnStartedEvent(
  runId: string,
  sessionId: string,
  adapterId: AdapterId,
  timestamp: string,
  nativeSessionId?: string,
): CanonicalAgentEvent {
  return createCanonicalEvent({
    type: 'turn_started',
    runId,
    sessionId,
    timestamp,
    adapterId,
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
  });
}

function publishOpenRun(
  fx: RecoveryFixture,
  input: {
    runId: string;
    sessionId: string;
    adapterId: AdapterId;
  },
): void {
  fx.eventBus.publish({
    event_type: 'run.starting',
    run_id: input.runId,
    created_at: T0,
    payload: {
      runId: input.runId,
      sessionId: input.sessionId,
      adapterId: input.adapterId,
      status: 'starting',
    },
  });
  fx.eventBus.publishCanonicalAgentEvent(
    turnStartedEvent(input.runId, input.sessionId, input.adapterId, T1, 'native_recovered_1'),
    { created_at: T1 },
  );
  fx.eventBus.publish({
    event_type: 'run.running',
    run_id: input.runId,
    created_at: T1,
    payload: {
      runId: input.runId,
      sessionId: input.sessionId,
      adapterId: input.adapterId,
      status: 'running',
    },
  });
}

function eventsForRun(fx: RecoveryFixture, runId: string): EventEnvelope[] {
  return fx.store.repos.eventsLog
    .listAfterSeq(0, { limit: 1000 })
    .filter((e) => e.run_id === runId);
}

function eventsOfType(fx: RecoveryFixture, runId: string, eventType: string): EventEnvelope[] {
  return eventsForRun(fx, runId).filter((e) => e.event_type === eventType);
}

describe(
  'C-14: driver runs stay queryable after daemon crash/restart',
  { timeout: 120_000 },
  () => {
    it('reconstructs an interrupted run from events_log + process_runs as a terminal failed detail (coherent status/error/timestamps/ids/events)', async () => {
      const fx = makeRecoveryFixture();
      try {
        const runId = 'run_c14_crash_1';
        const sessionId = 'sess_c14_crash_1';
        const logPath = path.join(fx.paths.logsDir, runId, 'agent.jsonl');
        const stderrPath = path.join(fx.paths.logsDir, runId, 'stderr.log');
        fx.store.repos.processRuns.create({
          id: runId,
          backend: 'process_group',
          status: 'running',
          pid: null,
          command: ['fake-claude'],
          cwd: fx.tmp,
          logPath,
          stderrPath,
        });
        publishOpenRun(fx, { runId, sessionId, adapterId: 'claude-code' });

        // Startup reconciliation before traffic: the run history is open, so it is normalized to a
        // terminal run.failed + agent.turn_failed carrying the restart reason.
        const reconciled = reconcileInterruptedChannelRunsOnStartup({
          store: fx.store,
          eventBus: fx.eventBus,
          now: () => T_RECOVERED,
        });
        assert.deepEqual(reconciled.reconciledProcessRunIds, [runId]);
        assert.deepEqual(reconciled.reconciledRunIds, [runId]);
        assert.deepEqual(reconciled.reconciledAgentTurnRunIds, [runId]);

        const service = fx.newServiceInstance(() => T_RECOVERED);
        {
          const detail = service.get(runId);
          assert.ok(
            detail !== null,
            'recovered run must be queryable via GET /api/driver-runs/:id',
          );
          // Schema-valid and complete.
          assert.doesNotThrow(() => DriverRunDetailResponseSchema.parse(detail));
          assert.equal(detail.runId, runId);
          assert.equal(detail.sessionId, sessionId);
          assert.equal(detail.adapterId, 'claude-code');
          assert.equal(detail.status, 'failed');
          assert.equal(detail.error, INTERRUPTED_RUN_ERROR_MESSAGE);
          assert.equal(detail.startedAt, T0);
          assert.equal(detail.finishedAt, T_RECOVERED);
          assert.equal(detail.nativeSessionId, 'native_recovered_1');
          assert.equal(detail.processRunId, runId);
          assert.equal(detail.logPath, logPath);
          assert.equal(detail.stderrPath, stderrPath);

          // Linked canonical events stay coherent with the recovered detail.
          assert.deepEqual(
            detail.events.map((e) => e.type),
            ['turn_started', 'turn_failed'],
          );
          for (const event of detail.events) {
            assert.equal(event.runId, runId);
            assert.equal(event.sessionId, sessionId);
          }
          const lastEvent = detail.events[detail.events.length - 1];
          assert.equal(lastEvent?.type, 'turn_failed');
          if (lastEvent?.type === 'turn_failed') {
            assert.equal(lastEvent.message, INTERRUPTED_RUN_ERROR_MESSAGE);
            assert.equal(lastEvent.reason, 'error');
          }

          // Persisted run.failed event matches the detail (status/error/session/adapter).
          const failedEvents = eventsOfType(fx, runId, 'run.failed');
          assert.equal(failedEvents.length, 1);
          const failedPayload = failedEvents[0]!.payload as Record<string, unknown>;
          assert.equal(failedEvents[0]!.created_at, detail.finishedAt);
          assert.equal(failedPayload['runId'], detail.runId);
          assert.equal(failedPayload['sessionId'], detail.sessionId);
          assert.equal(failedPayload['adapterId'], detail.adapterId);
          assert.equal(failedPayload['status'], detail.status);
          assert.equal(failedPayload['error'], detail.error);

          // process_runs row was normalized and history is preserved.
          const processRow = fx.store.repos.processRuns.findById(runId);
          assert.equal(processRow?.status, 'failed');
          assert.equal(processRow?.finishedAt, T_RECOVERED);
          assert.equal(eventsOfType(fx, runId, 'run.starting').length, 1);
          assert.equal(eventsOfType(fx, runId, 'agent.turn_started').length, 1);

          // Unknown ids are never fabricated; hostile/whitespace ids stay 404 instead of throwing.
          assert.equal(service.get('run_never_existed'), null);
          assert.equal(service.get('   '), null);

          // A recovered terminal run is known to abort()/steerRun(): no-op terminal, never RUN_NOT_FOUND.
          assert.deepEqual(await service.abort(runId), { runId, aborted: false, status: 'failed' });
          await assert.rejects(
            () => service.steerRun(runId, 'late steer'),
            (err: unknown) =>
              err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST',
          );
          await assert.rejects(
            () => service.abort('run_never_existed'),
            (err: unknown) => err instanceof DriverRunServiceError && err.code === 'RUN_NOT_FOUND',
          );

          // Idempotent: a repeated startup reconciliation writes nothing, repeated reads are stable,
          // and a brand-new service instance (second daemon restart) returns the same detail.
          const seqBefore = fx.store.repos.eventsLog.getLatestSeqId();
          const secondReconcile = reconcileInterruptedChannelRunsOnStartup({
            store: fx.store,
            eventBus: fx.eventBus,
            now: () => '2026-12-03T00:00:00.000Z',
          });
          assert.deepEqual(secondReconcile, {
            reconciledProcessRunIds: [],
            reconciledRunIds: [],
            reconciledAgentTurnRunIds: [],
            reconciledGroupChannelIds: [],
          });
          assert.equal(fx.store.repos.eventsLog.getLatestSeqId(), seqBefore);
          assert.deepEqual(service.get(runId), detail);
          const afterRestart = fx.newServiceInstance(() => '2026-12-03T00:00:00.000Z');
          assert.deepEqual(afterRestart.get(runId), detail);
          await afterRestart.disposeAll();
          await service.disposeAll();
        }
      } finally {
        await fx.dispose();
      }
    });

    it('normalizes an unreconciled open history to failed with the restart reason and never returns it as active', async () => {
      const fx = makeRecoveryFixture();
      try {
        const runId = 'run_c14_open_2';
        const sessionId = 'sess_c14_open_2';
        fx.store.repos.processRuns.create({
          id: runId,
          backend: 'process_group',
          status: 'running',
          pid: null,
          command: ['fake-claude'],
          cwd: fx.tmp,
          logPath: path.join(fx.paths.logsDir, runId, 'agent.jsonl'),
          stderrPath: path.join(fx.paths.logsDir, runId, 'stderr.log'),
        });
        publishOpenRun(fx, { runId, sessionId, adapterId: 'claude-code' });

        // No reconcile run here — the hydration path itself must never surface an active status.
        const service = fx.newServiceInstance(() => T_RECOVERED);
        {
          const detail = service.get(runId);
          assert.ok(detail !== null);
          assert.equal(detail.status, 'failed');
          assert.equal(detail.error, INTERRUPTED_RUN_ERROR_MESSAGE);
          assert.equal(detail.startedAt, T0);
          assert.equal(detail.finishedAt, T_RECOVERED);
          assert.equal(detail.sessionId, sessionId);
          assert.equal(detail.adapterId, 'claude-code');
          assert.equal(detail.processRunId, runId);
          assert.equal(
            eventsOfType(fx, runId, 'run.failed').length,
            0,
            'GET is a pure read: it must not write events',
          );
          // Still not a live run: active-run views ignore recovered history.
          assert.equal(service.getRuntimeSummary().activeRuns, 0);
          await service.disposeAll();
        }
      } finally {
        await fx.dispose();
      }
    });

    it('keeps codex _appsrv processRunId, subtask_run references, and run/subtask events coherent across startup reconciliation', async () => {
      const fx = makeRecoveryFixture();
      try {
        const runId = 'run_c14_codex_1';
        const processRunId = `${runId}_appsrv`;
        const sessionId = 'sess_c14_codex_1';

        // Real workspace/agent/channel + a paused-after-crash plan/subtask/subtask_run linked to the process run.
        const workspace = fx.store.repos.workspaces.create({
          id: 'ws_c14',
          name: 'C14 WS',
          repoPath: fx.tmp,
        });
        const agent = fx.store.repos.rosterAgents.create({
          id: 'ag_c14',
          displayName: 'C14 Agent',
          adapterId: 'codex',
          personaPrompt: 'Test agent.',
        });
        const channel = fx.store.repos.channels.create({
          id: 'ch_c14',
          workspaceId: workspace.id,
          type: 'planner',
          title: 'C14 Planner',
          plannerAgentId: agent.id,
        });
        const plan = fx.store.repos.executionPlans.create({
          id: 'plan_c14',
          workspaceId: workspace.id,
          plannerChannelId: channel.id,
          plannerAgentId: agent.id,
          title: 'C14 Plan',
          summary: 'Interrupted execution',
          status: 'running',
        });
        fx.store.repos.subtasks.create({
          id: 'st_c14',
          planId: plan.id,
          title: 'C14 Subtask',
          prompt: 'Do work',
          assigneeRosterId: agent.id,
          status: 'running',
        });
        fx.store.repos.processRuns.create({
          id: processRunId,
          backend: 'process_group',
          status: 'stopping',
          stopRequested: true,
          pid: null,
          command: ['fake-codex', 'app-server'],
          cwd: fx.tmp,
          logPath: path.join(fx.paths.logsDir, processRunId, 'agent.jsonl'),
          stderrPath: path.join(fx.paths.logsDir, processRunId, 'stderr.log'),
          startedAt: T2,
        });
        fx.store.repos.subtaskRuns.create({
          id: 'sr_c14',
          subtaskId: 'st_c14',
          processRunId,
          attemptNumber: 1,
          adapterId: 'codex',
          status: 'running',
        });
        publishOpenRun(fx, { runId, sessionId, adapterId: 'codex' });

        // Same order as daemon startup: normalize process_runs + run history first, then the DAG.
        const channelResult = reconcileInterruptedChannelRunsOnStartup({
          store: fx.store,
          eventBus: fx.eventBus,
          now: () => T_RECOVERED,
        });
        assert.deepEqual(channelResult.reconciledProcessRunIds, [processRunId]);
        assert.deepEqual(channelResult.reconciledRunIds, [runId]);
        const planResult = reconcilePlansOnStartup({
          store: fx.store,
          executionPlansRepo: fx.store.repos.executionPlans,
          subtasksRepo: fx.store.repos.subtasks,
          subtaskRunsRepo: fx.store.repos.subtaskRuns,
          processRunsRepo: fx.store.repos.processRuns,
          eventBus: fx.eventBus,
          now: () => T_RECOVERED,
        });
        assert.equal(planResult.reconciledSubtaskRuns.length, 1);

        const service = fx.newServiceInstance(() => T_RECOVERED);
        {
          const detail = service.get(runId);
          assert.ok(detail !== null);
          assert.equal(detail.status, 'aborted');
          assert.equal(detail.error, INTERRUPTED_RUN_ERROR_MESSAGE);
          assert.equal(detail.adapterId, 'codex');
          assert.equal(detail.sessionId, sessionId);
          assert.equal(detail.processRunId, processRunId);
          assert.equal(detail.logPath, path.join(fx.paths.logsDir, processRunId, 'agent.jsonl'));
          assert.equal(detail.stderrPath, path.join(fx.paths.logsDir, processRunId, 'stderr.log'));
          assert.equal(detail.finishedAt, T_RECOVERED);

          // Subtask run reference and recovered detail point at the same process run id.
          const subtaskRun = fx.store.repos.subtaskRuns.findById('sr_c14');
          assert.equal(subtaskRun?.status, 'aborted');
          assert.equal(subtaskRun?.processRunId, detail.processRunId);
          assert.equal(subtaskRun?.finishedAt, T_RECOVERED);
          assert.equal(fx.store.repos.subtasks.findById('st_c14')?.status, 'paused');

          // Linked events reference the run / process run consistently.
          const abortedEvents = eventsOfType(fx, runId, 'run.aborted');
          assert.equal(abortedEvents.length, 1);
          assert.equal(
            (abortedEvents[0]!.payload as Record<string, unknown>)['error'],
            detail.error,
          );
          const agentTurnFailed = eventsOfType(fx, runId, 'agent.turn_failed');
          assert.equal(agentTurnFailed.length, 1);
          const subtaskFinished = eventsOfType(fx, processRunId, 'subtask_run.finished');
          assert.equal(subtaskFinished.length, 1);
          assert.equal(
            (subtaskFinished[0]!.payload as { run?: { processRunId?: string } }).run?.processRunId,
            processRunId,
          );
          for (const event of detail.events) {
            assert.equal(event.runId, runId);
            assert.equal(event.sessionId, sessionId);
          }
          assert.equal(detail.events[detail.events.length - 1]?.type, 'turn_failed');

          // A linked process run is preferred over the bare runId when both ids could exist.
          fx.store.repos.processRuns.create({
            id: runId,
            backend: 'process_group',
            status: 'failed',
            pid: null,
            command: ['fake-codex', 'exec'],
            cwd: fx.tmp,
            logPath: path.join(fx.paths.logsDir, runId, 'agent.jsonl'),
            stderrPath: path.join(fx.paths.logsDir, runId, 'stderr.log'),
            startedAt: T0,
            finishedAt: T1,
          });
          const restarted = fx.newServiceInstance(() => T_RECOVERED);
          assert.equal(
            restarted.get(runId)?.processRunId,
            processRunId,
            'the newest linked process run wins',
          );
          await restarted.disposeAll();
          await service.disposeAll();
        }
      } finally {
        await fx.dispose();
      }
    });

    it('links an opencode _serve process run and reconstructs the terminal run coherently across restart', async () => {
      const fx = makeRecoveryFixture();
      try {
        const runId = 'run_c14_opencode_1';
        const processRunId = `${runId}_serve`;
        const sessionId = 'sess_c14_opencode_1';
        fx.store.repos.processRuns.create({
          id: processRunId,
          backend: 'process_group',
          status: 'stopping',
          stopRequested: true,
          pid: null,
          command: ['fake-opencode', 'serve'],
          cwd: fx.tmp,
          logPath: path.join(fx.paths.logsDir, processRunId, 'agent.jsonl'),
          stderrPath: path.join(fx.paths.logsDir, processRunId, 'stderr.log'),
          startedAt: T2,
        });
        publishOpenRun(fx, { runId, sessionId, adapterId: 'opencode' });

        const reconciled = reconcileInterruptedChannelRunsOnStartup({
          store: fx.store,
          eventBus: fx.eventBus,
          now: () => T_RECOVERED,
        });
        assert.deepEqual(reconciled.reconciledProcessRunIds, [processRunId]);
        assert.deepEqual(reconciled.reconciledRunIds, [runId]);

        const service = fx.newServiceInstance(() => T_RECOVERED);
        {
          const detail = service.get(runId);
          assert.ok(detail !== null, 'opencode _serve run must be queryable after restart');
          assert.doesNotThrow(() => DriverRunDetailResponseSchema.parse(detail));
          assert.equal(detail.runId, runId);
          assert.equal(detail.sessionId, sessionId);
          assert.equal(detail.adapterId, 'opencode');
          // The `_serve` process run is the authoritative link, never a fabricated bare runId.
          assert.equal(detail.processRunId, processRunId);
          assert.equal(detail.logPath, path.join(fx.paths.logsDir, processRunId, 'agent.jsonl'));
          assert.equal(detail.stderrPath, path.join(fx.paths.logsDir, processRunId, 'stderr.log'));
          assert.equal(detail.status, 'aborted');
          assert.equal(detail.error, INTERRUPTED_RUN_ERROR_MESSAGE);
          assert.equal(detail.finishedAt, T_RECOVERED);

          // The persisted terminal run.* + agent.turn_failed events stay coherent with the detail.
          const abortedEvents = eventsOfType(fx, runId, 'run.aborted');
          assert.equal(abortedEvents.length, 1);
          assert.equal(
            (abortedEvents[0]!.payload as Record<string, unknown>)['error'],
            detail.error,
          );
          assert.deepEqual(
            detail.events.map((e) => e.type),
            ['turn_started', 'turn_failed'],
          );
          assert.equal(detail.events[detail.events.length - 1]?.type, 'turn_failed');

          // Recovered abort/steer stay terminal (no-op / INVALID_REQUEST); unknown ids stay 404.
          assert.deepEqual(await service.abort(runId), {
            runId,
            aborted: false,
            status: 'aborted',
          });
          await assert.rejects(
            () => service.steerRun(runId, 'late steer'),
            (err: unknown) =>
              err instanceof DriverRunServiceError && err.code === 'INVALID_REQUEST',
          );
          assert.equal(service.get('run_c14_opencode_unknown'), null);
          await service.disposeAll();
        }
      } finally {
        await fx.dispose();
      }
    });

    it('integration: a SIGKILL-style crash (store closed without shutdown) followed by daemon restart serves the interrupted run as terminal failed, keeps health 200/unknown 404, and survives a second restart idempotently', async () => {
      const iso = makeIsolatedEnv('ad-c14-restart-');
      const stateDir = path.join(iso.tmp, 'state');
      const runId = 'run_c14_sigkill_1';
      const sessionId = 'sess_c14_sigkill_1';
      let first: RunningDaemonHandle | null = null;
      let second: RunningDaemonHandle | null = null;
      try {
        // Phase 1: persist pre-crash state, then close SQLite WITHOUT daemon shutdown (≈ SIGKILL).
        const { paths } = initializeStateRoot(stateDir, iso.env);
        const logPath = path.join(paths.logsDir, runId, 'agent.jsonl');
        const stderrPath = path.join(paths.logsDir, runId, 'stderr.log');
        const preCrashStore = new SqliteStore({ dbPath: paths.dbPath });
        const preCrashBus = new EventBus({
          eventsLog: preCrashStore.repos.eventsLog,
          isStoreOpen: () => preCrashStore.isOpen,
        });
        try {
          preCrashStore.repos.processRuns.create({
            id: runId,
            backend: 'process_group',
            status: 'running',
            pid: null,
            command: ['fake-claude'],
            cwd: iso.tmp,
            logPath,
            stderrPath,
          });
          preCrashBus.publish({
            event_type: 'run.starting',
            run_id: runId,
            created_at: T0,
            payload: { runId, sessionId, adapterId: 'claude-code', status: 'starting' },
          });
          preCrashBus.publishCanonicalAgentEvent(
            turnStartedEvent(runId, sessionId, 'claude-code', T1, 'native_sigkill_1'),
            { created_at: T1 },
          );
          preCrashBus.publish({
            event_type: 'run.running',
            run_id: runId,
            created_at: T1,
            payload: { runId, sessionId, adapterId: 'claude-code', status: 'running' },
          });
        } finally {
          await preCrashBus.close();
          preCrashStore.close();
        }

        // Phase 2: restart the real daemon runtime over the same stateDir.
        first = await startDaemonRuntime({
          stateDir,
          host: '127.0.0.1',
          port: 0,
          env: iso.env,
          configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
        });
        assert.ok(
          first.reconciledRuns.some((r) => r.runId === runId && r.newStatus === 'failed'),
          'supervisor startup reconciliation must terminate the leftover process_run',
        );

        const health = await api<{ ok: boolean }>(first, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);

        const fetched = await api<unknown>(first, 'GET', `/api/driver-runs/${runId}`);
        assert.equal(
          fetched.status,
          200,
          `recovered run must not be 404: ${JSON.stringify(fetched.body)}`,
        );
        const detail = DriverRunDetailResponseSchema.parse(fetched.body);
        assert.equal(detail.runId, runId);
        assert.equal(detail.sessionId, sessionId);
        assert.equal(detail.adapterId, 'claude-code');
        assert.equal(detail.status, 'failed');
        assert.equal(detail.error, INTERRUPTED_RUN_ERROR_MESSAGE);
        assert.equal(detail.startedAt, T0);
        assert.ok(detail.finishedAt !== null);
        assert.ok(Date.parse(detail.finishedAt) >= Date.parse(T0));
        assert.equal(detail.nativeSessionId, 'native_sigkill_1');
        assert.equal(detail.processRunId, runId);
        assert.equal(detail.logPath, logPath);
        assert.equal(detail.stderrPath, stderrPath);
        assert.deepEqual(
          detail.events.map((e) => e.type),
          ['turn_started', 'turn_failed'],
        );
        const failed = first.store.repos.eventsLog
          .listAfterSeq(0, { limit: 500 })
          .filter((e) => e.event_type === 'run.failed' && e.run_id === runId);
        assert.equal(failed.length, 1);
        assert.equal(failed[0]!.created_at, detail.finishedAt);
        assert.equal(first.store.repos.processRuns.findById(runId)?.status, 'failed');

        const unknown = await api<{ code?: string }>(
          first,
          'GET',
          '/api/driver-runs/run_c14_unknown',
        );
        assert.equal(unknown.status, 404);
        assert.equal(unknown.body.code, 'RUN_NOT_FOUND');

        await first.shutdown();
        first = null;

        // Phase 3: second restart over the same stateDir — same terminal detail, no duplicate events.
        second = await startDaemonRuntime({
          stateDir,
          host: '127.0.0.1',
          port: 0,
          env: iso.env,
          configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
        });
        assert.equal(
          second.reconciledRuns.some((r) => r.runId === runId),
          false,
        );
        const refetched = await api<unknown>(second, 'GET', `/api/driver-runs/${runId}`);
        assert.equal(refetched.status, 200);
        assert.deepEqual(DriverRunDetailResponseSchema.parse(refetched.body), detail);
        const failedAfterSecond = second.store.repos.eventsLog
          .listAfterSeq(0, { limit: 500 })
          .filter((e) => e.event_type === 'run.failed' && e.run_id === runId);
        assert.equal(
          failedAfterSecond.length,
          1,
          'restarting again must not append duplicate terminal events',
        );
      } finally {
        if (first !== null) {
          await first.shutdown();
        }
        if (second !== null) {
          await second.shutdown();
        }
        await cleanupDir(iso.tmp);
      }
    });
  },
);
