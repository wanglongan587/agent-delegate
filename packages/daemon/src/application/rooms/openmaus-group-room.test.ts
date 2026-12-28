import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  GROUP_ROUTE_EVERYONE,
  type GroupRoom,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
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
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import { MAX_GROUP_RELAY_HOPS } from './group-openmaus-cycle.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeProgrammableDriver(
  onTurn: (req: DriverTurnRequest) => string,
  adapterId: AdapterId = 'claude-code',
): { driver: AgentDriver; turns: DriverTurnRequest[] } {
  const turns: DriverTurnRequest[] = [];
  let seq = 0;

  const driver: AgentDriver = {
    adapterId,
    capabilities: MOCK_CAPS,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/fake-${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: ['claude-sonnet-4-5'],
        capabilities: MOCK_CAPS,
      };
    },
    startTurn(req): DriverTurnHandle {
      turns.push(req);
      seq += 1;
      const idx = seq;
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((r) => {
        resolveResult = r;
      });

      queueMicrotask(() => {
        const ts = new Date().toISOString();
        const text = onTurn(req);
        const nativeId = `nat_${req.sessionId}_${idx}`;
        queue.push(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId,
          }),
          createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: text,
          }),
          createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: nativeId,
          }),
        );
        closed = true;
        wake?.();
        resolveResult({
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId,
          status: 'completed',
          nativeSessionId: nativeId,
          processRunId: req.runId,
          logPath: null,
          stderrPath: null,
          text,
          durationMs: 1,
          exitCode: 0,
        });
      });

      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        let i = 0;
        while (!closed || i < queue.length) {
          if (i < queue.length) {
            yield queue[i++]!;
          } else {
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        }
      }

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: events(),
        result,
        async abort() {},
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };

  return { driver, turns };
}

describe(
  'M3 OpenMaus Group Chat Routing, Lead Fallback, 3-Hop Relay & Project Read-Only Execution',
  { timeout: 60_000 },
  () => {
    it('enforces @mention direct bypass, @所有人/@everyone broadcast, defaultResponderMode member & auto (single/everyone/Lead fallback), 3-hop relay cap, and ignores @所有人 in agent replies', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-openmaus-'));
      const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths, daemonToken, userHomeDir: tmp });

      let nextReplyImpl: (req: DriverTurnRequest) => string = (req) =>
        `Reply from ${req.sessionId}`;
      const { driver, turns } = makeProgrammableDriver((req) => nextReplyImpl(req));
      const registry = new DriverRegistry();
      registry.register(driver);

      const doctor = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
        stateDir: statePaths.stateDir,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        userHomeDir: tmp,
      });
      await doctor.scan();

      const driverRunService = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:0',
        daemonToken,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        statePaths,
        userHomeDir: tmp,
        keepCompletedSessions: true,
      });

      const envelopeRunner = new DeltaEnvelopeRunner({
        localFs: nodeLocalFs,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService,
        statePaths,
        isStoreOpen: () => store.isOpen,
      });

      let routerCalls = 0;
      let routerResponseFactory: () => { ok: boolean; status?: number; body: unknown } = () => ({
        ok: true,
        status: 200,
        body: { target: 'ag_bob', confidence: 'high', reason: 'Bob handles backend' },
      });

      const router = new GroupRouter({
        localFs: nodeLocalFs,
        driverRunService,
        doctorService: doctor,
        l2Config: {
          endpointUrl: 'http://127.0.0.1:19999/route',
          model: 'router-fast',
        },
        fetchImpl: (async () => {
          routerCalls += 1;
          const spec = routerResponseFactory();
          return new Response(JSON.stringify(spec.body), {
            status: spec.status ?? (spec.ok ? 200 : 500),
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });

      const groupService = new GroupService({
        withTransaction: store.withTransaction.bind(store),
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        channelMembersRepo: store.repos.channelMembers,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        eventBus,
        driverRunService,
        envelopeRunner,
        router,
        isStoreOpen: () => store.isOpen,
      });

      try {
        const ws = store.repos.workspaces.create({ id: 'ws_om', name: 'Virtual OM' });
        const alice = store.repos.rosterAgents.create({
          id: 'ag_alice',
          displayName: 'Alice',
          adapterId: 'claude-code',
        });
        const bob = store.repos.rosterAgents.create({
          id: 'ag_bob',
          displayName: 'Bob',
          adapterId: 'claude-code',
        });
        const carol = store.repos.rosterAgents.create({
          id: 'ag_carol',
          displayName: 'Carol',
          adapterId: 'claude-code',
        });

        // Lead = Alice (members[0])
        const room = groupService.createChannel(ws.id, {
          type: 'group',
          title: 'OpenMaus Room',
          members: [
            { rosterAgentId: alice.id, roleInRoom: 'Lead' },
            { rosterAgentId: bob.id, roleInRoom: 'Backend' },
            { rosterAgentId: carol.id, roleInRoom: 'QA' },
          ],
        }) as GroupRoom;
        assert.equal(room.defaultResponderMode, 'auto');
        assert.equal(room.defaultResponderMemberId, null);

        // 1. @role direct mention bypasses L1/L2 router -> only Carol replies once
        await groupService.postMessage(room.id, { content: '@Carol check edge cases' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 0, '@mention must bypass router');
        let agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.deepEqual(
          agentMsgs.map((m) => m.senderAgentId),
          [carol.id],
        );

        // 2. @所有人 and @everyone bypass router -> all 3 enabled members reply once in membership order
        await groupService.postMessage(room.id, { content: '@所有人 请同步进度' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 0, '@所有人 must bypass router');
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.deepEqual(
          agentMsgs.slice(-3).map((m) => m.senderAgentId),
          [alice.id, bob.id, carol.id],
        );

        await groupService.postMessage(room.id, { content: 'Hey @everyone quick status?' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 0, '@everyone must bypass router');
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.deepEqual(
          agentMsgs.slice(-3).map((m) => m.senderAgentId),
          [alice.id, bob.id, carol.id],
        );

        // 3. defaultResponderMode: 'member' bypasses router -> Carol replies directly
        groupService.updateGroupRoom(room.id, {
          defaultResponderMode: 'member',
          defaultResponderMemberId: carol.id,
        });
        await groupService.postMessage(room.id, { content: 'No mention here, answer directly' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 0, 'member mode must bypass router');
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.equal(agentMsgs.at(-1)?.senderAgentId, carol.id);

        // Removing defaultResponderMemberId resets room back to defaultResponderMode: 'auto'
        await groupService.removeMember(room.id, carol.id);
        const afterRemove = store.repos.channels.findById(room.id) as GroupRoom;
        assert.equal(afterRemove.defaultResponderMode, 'auto');
        assert.equal(afterRemove.defaultResponderMemberId, null);
        groupService.addMember(room.id, { rosterAgentId: carol.id, roleInRoom: 'QA' });

        // 4. defaultResponderMode: 'auto' without @:
        // 4a. Router returns high-confidence single member -> Bob replies once (no debate loop)
        routerResponseFactory = () => ({
          ok: true,
          body: { target: bob.id, confidence: 'high', reason: 'Backend question' },
        });
        await groupService.postMessage(room.id, { content: 'How should we index SQLite?' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 1);
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.equal(agentMsgs.at(-1)?.senderAgentId, bob.id);

        // 4b. Router returns '__everyone__' -> all 3 members reply once
        routerResponseFactory = () => ({
          ok: true,
          body: { target: GROUP_ROUTE_EVERYONE, confidence: 'high', reason: 'All team input' },
        });
        const countBeforeEveryone = groupService
          .listMessages(room.id)
          .filter((m) => m.senderType === 'agent').length;
        await groupService.postMessage(room.id, {
          content: 'Everyone weigh in on the release plan',
        });
        await groupService.whenIdle();
        assert.equal(routerCalls, 2);
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.deepEqual(
          agentMsgs.slice(countBeforeEveryone).map((m) => m.senderAgentId),
          [alice.id, bob.id, carol.id],
        );

        // 4c. Router returns low confidence / fails -> silent fallback to Lead (members[0] = Alice)
        routerResponseFactory = () => ({
          ok: true,
          body: { target: bob.id, confidence: 'low', reason: 'Unsure' },
        });
        await groupService.postMessage(room.id, { content: 'Ambiguous question' });
        await groupService.whenIdle();
        assert.equal(routerCalls, 3);
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.equal(agentMsgs.at(-1)?.senderAgentId, alice.id);

        routerResponseFactory = () => ({ ok: false, status: 502, body: { error: 'bad gateway' } });
        const countBeforeErrFb = agentMsgs.length;
        await groupService.postMessage(room.id, {
          content: 'Another question when router is down',
        });
        await groupService.whenIdle();
        agentMsgs = groupService.listMessages(room.id).filter((m) => m.senderType === 'agent');
        assert.equal(agentMsgs.length, countBeforeErrFb + 1);
        assert.equal(agentMsgs.at(-1)?.senderAgentId, alice.id);

        // 5. Teammate @mention relay capped at MAX_GROUP_RELAY_HOPS = 3 & ignores @所有人/@everyone in agent replies
        assert.equal(MAX_GROUP_RELAY_HOPS, 3);
        nextReplyImpl = (req) => {
          if (req.sessionId.includes(alice.id)) {
            return 'Alice done. @所有人 @everyone please ignore broadcast, @Bob please follow up!';
          }
          if (req.sessionId.includes(bob.id)) {
            return 'Bob checked. @Alice please verify!';
          }
          return 'Plain reply';
        };
        const countBeforeRelay = groupService
          .listMessages(room.id)
          .filter((m) => m.senderType === 'agent').length;
        await groupService.postMessage(room.id, { content: '@Alice start bounded ping-pong' });
        await groupService.whenIdle();

        const relayCycleMsgs = groupService
          .listMessages(room.id)
          .filter((m) => m.senderType === 'agent')
          .slice(countBeforeRelay);
        // Initial Alice reply (no relayHop) + 3 relay hops (Bob hop 1 -> Alice hop 2 -> Bob hop 3) = 4 messages total
        assert.equal(relayCycleMsgs.length, 4);
        assert.deepEqual(
          relayCycleMsgs.map((m) => ({
            agentId: m.senderAgentId,
            relayHop: m.metadata.relayHop ?? null,
          })),
          [
            { agentId: alice.id, relayHop: null },
            { agentId: bob.id, relayHop: 1 },
            { agentId: alice.id, relayHop: 2 },
            { agentId: bob.id, relayHop: 3 },
          ],
        );
        // Verify Virtual room turns stay readOnly: true, disableAllTools: true
        assert.equal(
          turns.every((t) => t.readOnly === true && t.disableAllTools === true),
          true,
        );
      } finally {
        groupService.abortAll();
        await driverRunService.disposeAll();
        await groupService.whenIdle();
        mcpServer.close();
        broker.disposeAll();
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('keeps project-bound group chat members readOnly: true with cwd = workspace.repoPath, allowWholeWorkspace: false, and blocks repo edits', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-group-rw-'));
      const repoDir = path.join(tmp, 'repo');
      fs.mkdirSync(repoDir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'config', 'core.autocrlf', 'false'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Project\n', 'utf8');
      execFileSync('git', ['-C', repoDir, 'add', '-A'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

      const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths, daemonToken, userHomeDir: tmp });

      let shouldMutate = false;
      const { driver, turns } = makeProgrammableDriver((req) => {
        assert.ok(req.cwd !== undefined);
        if (shouldMutate) {
          fs.writeFileSync(
            path.join(req.cwd, 'group-output.txt'),
            'written by group member\n',
            'utf8',
          );
        }
        return shouldMutate
          ? 'Attempted group-output.txt write'
          : 'Inspected README.md in read-only mode';
      });
      const registry = new DriverRegistry();
      registry.register(driver);

      const doctor = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
        stateDir: statePaths.stateDir,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        userHomeDir: tmp,
      });
      await doctor.scan();

      const driverRunService = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:0',
        daemonToken,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        statePaths,
        userHomeDir: tmp,
      });
      const envelopeRunner = new DeltaEnvelopeRunner({
        localFs: nodeLocalFs,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService,
        statePaths,
        isStoreOpen: () => store.isOpen,
      });
      const router = new GroupRouter({
        localFs: nodeLocalFs,
        driverRunService,
        doctorService: doctor,
      });
      const groupService = new GroupService({
        withTransaction: store.withTransaction.bind(store),
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        channelMembersRepo: store.repos.channelMembers,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        eventBus,
        driverRunService,
        envelopeRunner,
        router,
        isStoreOpen: () => store.isOpen,
      });

      try {
        const ws = store.repos.workspaces.create({
          id: 'ws_proj',
          name: 'Project WS',
          repoPath: repoDir,
          defaultBranch: 'main',
        });
        const dev = store.repos.rosterAgents.create({
          id: 'ag_dev',
          displayName: 'Dev',
          adapterId: 'claude-code',
        });
        const room = groupService.createChannel(ws.id, {
          type: 'group',
          title: 'Project Group',
          members: [{ rosterAgentId: dev.id }],
        }) as GroupRoom;

        await groupService.postMessage(room.id, { content: '@Dev inspect README.md' });
        await groupService.whenIdle();

        assert.equal(turns.length, 1);
        assert.equal(turns[0]!.cwd, repoDir);
        assert.equal(turns[0]!.readOnly, true);
        assert.equal(turns[0]!.workspaceBound, true);
        assert.equal(turns[0]!.disableAllTools, false);
        assert.equal(turns[0]!.allowWholeWorkspace, false);
        assert.equal(
          groupService.listMessages(room.id).filter((m) => m.senderType === 'agent').length,
          1,
        );

        shouldMutate = true;
        await groupService.postMessage(room.id, { content: '@Dev create group-output.txt' });
        await groupService.whenIdle();

        assert.equal(turns.length, 2);
        assert.equal(turns[1]!.readOnly, true);
        assert.equal(turns[1]!.allowWholeWorkspace, false);
        assert.equal(
          groupService.listMessages(room.id).filter((m) => m.senderType === 'agent').length,
          1,
          'Mutating repo files in a GroupRoom turn must fail post-turn read-only verification and not post a completed reply',
        );
      } finally {
        groupService.abortAll();
        await driverRunService.disposeAll();
        await groupService.whenIdle();
        mcpServer.close();
        broker.disposeAll();
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  },
);
