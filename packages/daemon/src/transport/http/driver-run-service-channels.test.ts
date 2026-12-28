import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type CanonicalAgentEvent } from '@agent-delegate/contracts';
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
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import {
  type DriverRunCompletion,
  DriverRunService,
  DriverRunServiceError,
} from '../../application/runs/index.js';
import { createTempGitRepo } from '@agent-delegate/test-kit';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

type MockMode =
  | 'completed'
  | 'delta-only-aborted'
  | 'rate-limited'
  | 'sync-throw'
  | 'hang-no-settle-on-abort'
  | 'edit-readme'
  | 'empty-commit'
  | 'deny-permission';

function makeMockDriver(
  getMode: () => MockMode,
  onStartTurn?: (req: DriverTurnRequest) => void,
): AgentDriver {
  return {
    adapterId: 'claude-code',
    capabilities: CAPS,
    async probe() {
      return {
        adapterId: 'claude-code',
        installed: true,
        executablePath: '/bin/fake-claude',
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req: DriverTurnRequest): DriverTurnHandle {
      onStartTurn?.(req);
      const mode = getMode();
      if (mode === 'sync-throw') {
        throw new Error('sync startTurn boom');
      }
      const ts = new Date().toISOString();

      if (mode === 'hang-no-settle-on-abort') {
        async function* hangEvents(): AsyncIterableIterator<CanonicalAgentEvent> {
          yield createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId: 'claude-code',
          });
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: 'partial-before-dispose',
          });
          await new Promise<void>(() => {
            // Never resolves; simulates stuck stream until disposeAll()
          });
        }
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          events: hangEvents(),
          result: new Promise<DriverTurnResult>(() => {
            // Never resolves
          }),
          async abort() {},
        };
      }

      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        yield createCanonicalEvent({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          adapterId: 'claude-code',
        });
        if (mode === 'delta-only-aborted') {
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: 'chunk-one ',
          });
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: 'chunk-two',
          });
          yield createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            reason: 'aborted',
            message: 'aborted by caller',
          });
          return;
        }
        if (mode === 'rate-limited') {
          yield createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            reason: 'rate_limited',
            message: '429 rate limited',
          });
          return;
        }
        if (mode === 'deny-permission') {
          yield createCanonicalEvent({
            type: 'permission_requested',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            requestId: 'req_deny_1',
            toolName: 'Edit',
            category: 'edit',
            description: 'Edit README.md',
          });
          yield createCanonicalEvent({
            type: 'permission_resolved',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            requestId: 'req_deny_1',
            decision: 'deny',
          });
        }
        if (mode === 'edit-readme' && req.cwd) {
          fs.writeFileSync(
            path.join(req.cwd, 'README.md'),
            '# Tampered in readOnly mode\n',
            'utf8',
          );
        } else if (mode === 'empty-commit' && req.cwd) {
          const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
          delete gitEnv['GIT_DIR'];
          delete gitEnv['GIT_WORK_TREE'];
          delete gitEnv['GIT_INDEX_FILE'];
          execFileSync(
            'git',
            ['-C', req.cwd, 'commit', '--allow-empty', '-m', 'sneaky empty commit'],
            {
              env: gitEnv,
              stdio: 'ignore',
            },
          );
        }
        yield createCanonicalEvent({
          type: 'text_delta',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          delta: 'hello ',
        });
        yield createCanonicalEvent({
          type: 'text_delta',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          delta: 'world',
        });
        yield createCanonicalEvent({
          type: 'turn_completed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          nativeSessionId: 'nat_m4_1',
        });
      }

      const result: Promise<DriverTurnResult> = (async () => {
        if (mode === 'delta-only-aborted') {
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'aborted',
            nativeSessionId: null,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: '',
            failureReason: 'aborted',
            errorMessage: 'aborted by caller',
            durationMs: 2,
            exitCode: null,
          };
        }
        if (mode === 'rate-limited') {
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'failed',
            nativeSessionId: 'nat_m4_rl',
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: '',
            failureReason: 'rate_limited',
            errorMessage: '429 rate limited',
            durationMs: 2,
            exitCode: 1,
          };
        }
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          status: 'completed',
          nativeSessionId: 'nat_m4_1',
          processRunId: req.runId,
          logPath: null,
          stderrPath: null,
          text: 'hello world',
          durationMs: 3,
          exitCode: 0,
        };
      })();

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'claude-code',
        events: events(),
        result,
        async abort() {},
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };
}

describe('W2-M4 DriverRunService Extensions', { timeout: 60_000 }, () => {
  it('suppressBusEvents: true writes 0 events_log rows and emits 0 EventBus events while waitForRun still returns full completion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m4-sup-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const receivedBusEvents: string[] = [];
    const unsubscribe = eventBus.addListener((ev) => {
      receivedBusEvents.push(ev.event_type);
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    let mode: MockMode = 'completed';
    registry.register(makeMockDriver(() => mode));

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45125',
      daemonToken,
      userHomeDir: tmp,
      env: {},
    });

    try {
      const created = await service.create(
        {
          adapterId: 'claude-code',
          prompt: 'silent L1 route',
          workspaceBound: false,
          disableAllTools: true,
        },
        { suppressBusEvents: true },
      );

      const completion: DriverRunCompletion = await service.waitForRun(created.runId);
      assert.equal(completion.status, 'completed');
      assert.equal(completion.text, 'hello world');
      assert.equal(completion.nativeSessionId, 'nat_m4_1');
      assert.equal(completion.failureReason, null);
      assert.equal(completion.error, null);
      assert.ok(completion.finishedAt !== null);
      assert.ok(completion.events.length >= 3);

      // Zero events_log rows & zero bus listener notifications
      assert.equal(store.repos.eventsLog.listAfterSeq(0).length, 0);
      assert.equal(receivedBusEvents.length, 0);

      // Default (suppressBusEvents omitted) publishes events normally
      const normalRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'normal run',
        workspaceBound: false,
        disableAllTools: true,
      });
      const normalCompletion = await service.waitForRun(normalRun.runId);
      assert.equal(normalCompletion.status, 'completed');
      assert.ok(store.repos.eventsLog.listAfterSeq(0).length > 0);
      assert.ok(receivedBusEvents.some((t) => t === 'run.completed'));
    } finally {
      unsubscribe();
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('waitForRun handles RUN_NOT_FOUND, post-finalize ordering, delta fallback text, failureReason, sync throws, and disposeAll settlement', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m4-wait-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    let mode: MockMode = 'delta-only-aborted';
    registry.register(makeMockDriver(() => mode));

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45126',
      daemonToken,
      userHomeDir: tmp,
      env: {},
    });

    try {
      await assert.rejects(
        () => service.waitForRun('run_missing'),
        (err: unknown) => err instanceof DriverRunServiceError && err.code === 'RUN_NOT_FOUND',
      );

      // Fallback to concatenated text_delta events when result.text is empty
      mode = 'delta-only-aborted';
      const abortedRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'aborted',
        workspaceBound: false,
      });
      const abortedCompletion = await service.waitForRun(abortedRun.runId);
      assert.equal(abortedCompletion.status, 'aborted');
      assert.equal(abortedCompletion.text, 'chunk-one chunk-two');
      assert.equal(abortedCompletion.failureReason, 'aborted');
      // Already finalized by the time waitForRun resolves
      assert.equal(service.get(abortedRun.runId)?.status, 'aborted');
      assert.ok(service.get(abortedRun.runId)?.finishedAt !== null);

      // Rate-limited failureReason preserved
      mode = 'rate-limited';
      const rlRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'rl',
        workspaceBound: false,
      });
      const rlCompletion = await service.waitForRun(rlRun.runId);
      assert.equal(rlCompletion.status, 'failed');
      assert.equal(rlCompletion.failureReason, 'rate_limited');
      assert.match(rlCompletion.error ?? '', /429 rate limited/);

      // Synchronous startTurn throw still settles waitForRun
      mode = 'sync-throw';
      const syncFailRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'sync fail',
        workspaceBound: false,
      });
      const syncFailCompletion = await service.waitForRun(syncFailRun.runId);
      assert.equal(syncFailCompletion.status, 'failed');
      assert.equal(syncFailCompletion.failureReason, 'error');
      assert.equal(syncFailCompletion.policyFailureKind ?? null, null);
      assert.match(syncFailCompletion.error ?? '', /sync startTurn boom/);

      // disposeAll() cleanly settles pending waitForRun() promises with zero unhandled rejections
      mode = 'hang-no-settle-on-abort';
      const hangRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'hang until disposeAll',
        workspaceBound: false,
      });
      const waitPromise = service.waitForRun(hangRun.runId);
      await new Promise((r) => setTimeout(r, 25));
      await service.disposeAll();
      const disposedCompletion = await waitPromise;
      assert.equal(disposedCompletion.status, 'aborted');
      assert.equal(disposedCompletion.failureReason, 'aborted');
      assert.equal(disposedCompletion.text, 'partial-before-dispose');
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('readOnly: true and disableAllTools: true forward { readOnly: true } to verifyAllowPaths and catch workspace mutations', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m4-ro-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    let mode: MockMode = 'edit-readme';
    registry.register(makeMockDriver(() => mode));

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45127',
      daemonToken,
      userHomeDir: tmp,
      env: {},
    });

    try {
      const repoDir = createTempGitRepo(tmp, 'ro-repo');

      // 1. readOnly: true catches file edit even when allowPaths lists that file
      mode = 'edit-readme';
      const editRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'edit readme',
        cwd: repoDir,
        workspaceBound: true,
        readOnly: true,
        allowPaths: ['README.md'],
      });
      const editCompletion = await service.waitForRun(editRun.runId);
      assert.equal(editCompletion.status, 'failed');
      assert.equal(editCompletion.failureReason, 'error');
      assert.equal(editCompletion.policyFailureKind, 'allow_paths_violation');
      assert.match(editCompletion.error ?? '', /Out-of-scope edits detected: README\.md/);

      // Reset README.md before next check
      execFileSync('git', ['-C', repoDir, 'checkout', '--', 'README.md'], { stdio: 'ignore' });

      // 2. readOnly: true catches empty commit (HEAD mutation with 0 working-tree changes)
      mode = 'empty-commit';
      const commitRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'empty commit',
        cwd: repoDir,
        workspaceBound: true,
        readOnly: true,
      });
      const commitCompletion = await service.waitForRun(commitRun.runId);
      assert.equal(commitCompletion.status, 'failed');
      assert.equal(commitCompletion.failureReason, 'error');
      assert.equal(commitCompletion.policyFailureKind, 'allow_paths_violation');
      assert.match(commitCompletion.error ?? '', /Out-of-scope edits detected:/);

      // 3. disableAllTools: true with workspaceBound: true also enforces { readOnly: true }
      mode = 'edit-readme';
      const toollessRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'toolless edit readme',
        cwd: repoDir,
        workspaceBound: true,
        disableAllTools: true,
        allowPaths: ['README.md'],
      });
      const toollessCompletion = await service.waitForRun(toollessRun.runId);
      assert.equal(toollessCompletion.status, 'failed');
      assert.equal(toollessCompletion.policyFailureKind, 'allow_paths_violation');
      assert.match(toollessCompletion.error ?? '', /Out-of-scope edits detected: README\.md/);

      // 4. Permission denial sets policyFailureKind = 'permission_denied'
      mode = 'deny-permission';
      const permRun = await service.create({
        adapterId: 'claude-code',
        prompt: 'denied permission',
        workspaceBound: false,
        disableAllTools: true,
      });
      const permCompletion = await service.waitForRun(permRun.runId);
      assert.equal(permCompletion.status, 'failed');
      assert.equal(permCompletion.policyFailureKind, 'permission_denied');
      assert.match(permCompletion.error ?? '', /Permission denied/i);
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('locks readonly_review RosterAgent to readOnly: true even when callers pass readOnly: false or omit readOnly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-readonly-role-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const capturedTrustReadOnly: Array<boolean | undefined> = [];
    const origRegisterSession = mcpServer.registerSession.bind(mcpServer);
    mcpServer.registerSession = (config) => {
      capturedTrustReadOnly.push(config.trustContext?.readOnly);
      origRegisterSession(config);
    };
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    const capturedRequests: DriverTurnRequest[] = [];
    let mode: MockMode = 'edit-readme';
    registry.register(
      makeMockDriver(
        () => mode,
        (req) => {
          capturedRequests.push(req);
        },
      ),
    );

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45128',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: {},
    });

    try {
      const repoDir = createTempGitRepo(tmp, 'ro-role-repo');
      const ws = store.repos.workspaces.create({
        id: 'ws_ro_role',
        name: 'RO Role Repo',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const reviewer = store.repos.rosterAgents.create({
        id: 'ag_ro_reviewer',
        displayName: 'Reviewer',
        adapterId: 'codex',
        permissionMode: 'readonly_review',
      });

      // 1. Explicit readOnly: false + allowWholeWorkspace: true + allowPaths + cross-adapter override
      mode = 'edit-readme';
      const explicitRun = await service.create(
        {
          workspaceId: ws.id,
          rosterAgentId: reviewer.id,
          adapterId: 'claude-code',
          prompt: 'attempt write with explicit readOnly false',
          cwd: repoDir,
          workspaceBound: true,
          readOnly: false,
          allowPaths: ['README.md'],
        },
        { allowWholeWorkspace: true },
      );
      const explicitDone = await service.waitForRun(explicitRun.runId);
      assert.equal(capturedRequests[0]?.readOnly, true);
      assert.equal(capturedRequests[0]?.allowWholeWorkspace, false);
      assert.equal(capturedTrustReadOnly[0], true);
      assert.equal(explicitDone.status, 'failed');
      assert.equal(explicitDone.policyFailureKind, 'allow_paths_violation');

      execFileSync('git', ['-C', repoDir, 'checkout', '--', 'README.md'], { stdio: 'ignore' });

      // 2. Omitted readOnly + allowWholeWorkspace: true
      mode = 'edit-readme';
      const omittedRun = await service.create(
        {
          workspaceId: ws.id,
          rosterAgentId: reviewer.id,
          adapterId: 'claude-code',
          prompt: 'attempt write with omitted readOnly',
          cwd: repoDir,
          workspaceBound: true,
          allowPaths: ['README.md'],
        },
        { allowWholeWorkspace: true },
      );
      const omittedDone = await service.waitForRun(omittedRun.runId);
      assert.equal(capturedRequests[1]?.readOnly, true);
      assert.equal(capturedRequests[1]?.allowWholeWorkspace, false);
      assert.equal(capturedTrustReadOnly[1], true);
      assert.equal(omittedDone.status, 'failed');
      assert.equal(omittedDone.policyFailureKind, 'allow_paths_violation');

      execFileSync('git', ['-C', repoDir, 'checkout', '--', 'README.md'], { stdio: 'ignore' });

      // 3. Clean read-only inspection turn succeeds
      mode = 'completed';
      const cleanRun = await service.create({
        workspaceId: ws.id,
        rosterAgentId: reviewer.id,
        adapterId: 'claude-code',
        prompt: 'read-only review',
        cwd: repoDir,
        workspaceBound: true,
        readOnly: false,
      });
      const cleanDone = await service.waitForRun(cleanRun.runId);
      assert.equal(cleanDone.status, 'completed');
      assert.equal(capturedRequests[2]?.readOnly, true);
      assert.equal(capturedTrustReadOnly[2], true);
    } finally {
      await service.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
