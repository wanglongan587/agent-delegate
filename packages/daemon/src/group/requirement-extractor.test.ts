import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type AdapterId,
  type GroupRoom,
  type PlannerChannel,
  RequirementCardSchema,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/claude-code-driver.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type { DriverTurnHandle } from '../drivers/core/types.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import { RequirementExtractor } from './requirement-extractor.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, '../../test-harness');
const FAKE_CLAUDE_BIN = path.join(HARNESS_DIR, 'fake-claude');

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeDoctorWithAdapter(id: AdapterId): DoctorService {
  const registry = new DriverRegistry();
  registry.register({
    adapterId: id,
    capabilities: MOCK_CAPS,
    async probe() {
      return {
        adapterId: id,
        installed: true,
        executablePath: `/bin/fake-${id}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: MOCK_CAPS,
      };
    },
    startTurn(): DriverTurnHandle {
      throw new Error('unused');
    },
    async resolvePermission() {},
    async disposeSession() {},
  });
  return new DoctorService({
    registry,
    quotaClient: new CodexQuotaClient(),
    stateDir: os.tmpdir(),
    supervisorBackend: 'process_group',
    sqliteWal: true,
  });
}

describe('W2-M4 RequirementExtractor', { timeout: 60_000 }, () => {
  it('extracts via deterministic fallback, filters unsafe relatedCodePaths, updates, and hands off atomically', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });

    const ws1 = store.repos.workspaces.create({ id: 'ws_req_1', name: 'Req WS 1' });
    const ws2 = store.repos.workspaces.create({ id: 'ws_req_2', name: 'Req WS 2' });
    const ag1 = store.repos.rosterAgents.create({
      id: 'ag_arch',
      displayName: 'Architect',
      adapterId: 'claude-code',
    });
    const room = store.repos.channels.create({
      id: 'room_req_1',
      workspaceId: ws1.id,
      type: 'group',
      title: 'Auth Design Room',
      scenarioPrompt: 'Design JWT authentication middleware.',
    }) as GroupRoom;
    const emptyRoom = store.repos.channels.create({
      id: 'room_empty',
      workspaceId: ws1.id,
      type: 'group',
      title: 'Empty Room',
    }) as GroupRoom;
    const planner1 = store.repos.channels.create({
      id: 'plan_ch_1',
      workspaceId: ws1.id,
      type: 'planner',
      title: '# Main Planner',
    }) as PlannerChannel;
    const plannerOtherWs = store.repos.channels.create({
      id: 'plan_ch_ws2',
      workspaceId: ws2.id,
      type: 'planner',
      title: '# WS2 Planner',
    }) as PlannerChannel;

    const extractor = new RequirementExtractor({
      store,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      requirementCardsRepo: store.repos.requirementCards,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus,
    });

    try {
      // Guards on missing / wrong type / empty messages
      await assert.rejects(
        () => extractor.extract('missing_room'),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 404 && e.code === 'CHANNEL_NOT_FOUND',
      );
      await assert.rejects(
        () => extractor.extract(planner1.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      await assert.rejects(
        () => extractor.extract(emptyRoom.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'NO_MESSAGES_TO_EXTRACT',
      );

      // Populate messages including inspectedFiles and unsafe path tokens (.git, .., absolute)
      const m1 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Add JWT middleware in packages/daemon/src/server/auth.ts and ignore .git/config or ../secret.txt or /etc/passwd.',
      });
      const m2 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: ag1.id,
        content: [
          '- Decision: Use HS256 with daemon_token validation.',
          '- Out of scope: OAuth2 external providers.',
        ].join('\n'),
        metadata: { inspectedFiles: ['packages/shared/src/api/channels.ts', '.git/HEAD'] },
      });

      const card = await extractor.extract(room.id, { title: 'Custom Auth Card' });
      RequirementCardSchema.parse(card);
      assert.equal(card.title, 'Custom Auth Card');
      assert.equal(card.status, 'draft');
      assert.deepEqual(card.sourceMessageIds, [m1.id, m2.id]);
      assert.match(card.backgroundGoal, /JWT/);
      assert.ok(card.agreedDecisions.some((d) => /HS256/.test(d)));
      assert.ok(card.excludedScope.some((s) => /OAuth2/.test(s)));
      assert.deepEqual(card.relatedCodePaths, [
        'packages/shared/src/api/channels.ts',
        'packages/daemon/src/server/auth.ts',
      ]);

      // Update card
      const updated = extractor.update(card.id, {
        status: 'confirmed',
        agreedDecisions: ['Use HS256 with daemon_token validation', 'Rotate keys monthly'],
      });
      assert.equal(updated.status, 'confirmed');
      assert.equal(updated.agreedDecisions.length, 2);

      // Handoff guards: wrong channel type, workspace mismatch
      assert.throws(
        () => extractor.handoff(card.id, { targetPlannerChannelId: room.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      assert.throws(
        () => extractor.handoff(card.id, { targetPlannerChannelId: plannerOtherWs.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'WORKSPACE_MISMATCH',
      );

      // Transactional handoff auto-resolving unique planner channel in workspace
      const handoffRes = extractor.handoff(card.id);
      assert.equal(handoffRes.card.status, 'handed_off');
      assert.equal(handoffRes.card.targetPlannerChannelId, planner1.id);
      assert.equal(handoffRes.plannerChannel.id, planner1.id);
      assert.equal(handoffRes.handoffMessage.channelId, planner1.id);
      assert.equal(handoffRes.handoffMessage.senderType, 'system');
      assert.equal(handoffRes.handoffMessage.metadata.requirementCardId, card.id);
      assert.match(handoffRes.handoffMessage.content, /Custom Auth Card/);
      assert.match(handoffRes.handoffMessage.content, new RegExp(room.id));

      const roomMsgs = store.repos.messages.listByChannel(room.id);
      const linkMsg = roomMsgs[roomMsgs.length - 1]!;
      assert.equal(linkMsg.senderType, 'system');
      assert.equal(linkMsg.metadata.requirementCardId, card.id);
      assert.match(linkMsg.content, new RegExp(planner1.id));

      // Duplicate handoff and update after handoff must return 409 CARD_ALREADY_HANDED_OFF
      assert.throws(
        () => extractor.handoff(card.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'CARD_ALREADY_HANDED_OFF',
      );
      assert.throws(
        () => extractor.update(card.id, { title: 'Too late' }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'CARD_ALREADY_HANDED_OFF',
      );

      // Verify events emitted
      const events = store.repos.eventsLog.listAfterSeq(0).map((e) => e.event_type);
      assert.deepEqual(events, [
        'requirement_card.created',
        'requirement_card.updated',
        'message.created',
        'message.created',
        'requirement_card.handed_off',
      ]);

      // Archived card cannot be handed off
      const card2 = await extractor.extract(room.id);
      extractor.update(card2.id, { status: 'archived' });
      assert.throws(
        () => extractor.handoff(card2.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'CARD_ARCHIVED',
      );

      // get, listByWorkspace, listBySourceRoom queries & 404 guards
      assert.equal(extractor.get(card.id).id, card.id);
      assert.equal(extractor.listByWorkspace(ws1.id).length, 2);
      assert.equal(extractor.listBySourceRoom(room.id).length, 2);
      assert.throws(
        () => extractor.get('missing_card'),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 404 && e.code === 'REQUIREMENT_CARD_NOT_FOUND',
      );
      assert.throws(
        () => extractor.listByWorkspace('missing_ws'),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 404 && e.code === 'WORKSPACE_NOT_FOUND',
      );
      assert.throws(
        () => extractor.listBySourceRoom(planner1.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );

      // Multiple planner channels in workspace -> PLANNER_CHANNEL_REQUIRED when omitted (even with autoCreatePlannerChannel: true)
      store.repos.channels.create({
        id: 'plan_ch_2',
        workspaceId: ws1.id,
        type: 'planner',
        title: '# Secondary Planner',
      });
      const card3 = await extractor.extract(room.id);
      assert.throws(
        () => extractor.handoff(card3.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'PLANNER_CHANNEL_REQUIRED',
      );
      assert.throws(
        () => extractor.handoff(card3.id, { autoCreatePlannerChannel: true }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'PLANNER_CHANNEL_REQUIRED',
      );

      // AUD-P1-15: 0 planner channels -> throws without flag, atomically creates PlannerChannel when autoCreatePlannerChannel: true
      const wsZero = store.repos.workspaces.create({ id: 'ws_zero_pln', name: 'Zero Planner WS' });
      const roomZero = store.repos.channels.create({
        id: 'room_zero_pln',
        workspaceId: wsZero.id,
        type: 'group',
        title: 'Zero Planner Room',
      }) as GroupRoom;
      store.repos.messages.create({
        channelId: roomZero.id,
        senderType: 'user',
        content: 'Decision: add autoCreatePlannerChannel support.',
      });
      const cardZero = await extractor.extract(roomZero.id);
      assert.throws(
        () => extractor.handoff(cardZero.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'PLANNER_CHANNEL_REQUIRED',
      );
      assert.equal(store.repos.channels.listByWorkspace(wsZero.id, 'planner').length, 0);

      const autoHandoff = extractor.handoff(cardZero.id, { autoCreatePlannerChannel: true });
      assert.equal(autoHandoff.card.status, 'handed_off');
      assert.equal(autoHandoff.plannerChannel.type, 'planner');
      assert.equal(autoHandoff.plannerChannel.workspaceId, wsZero.id);
      assert.equal(autoHandoff.card.targetPlannerChannelId, autoHandoff.plannerChannel.id);
      assert.equal(store.repos.channels.listByWorkspace(wsZero.id, 'planner').length, 1);
      const zeroEvents = store.repos.eventsLog
        .listAfterSeq(0)
        .filter((e) => e.workspace_id === wsZero.id)
        .map((e) => e.event_type);
      assert.ok(zeroEvents.includes('channel.created'));
      assert.ok(zeroEvents.includes('requirement_card.handed_off'));
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('extracts via CLI [scenario:extract-requirement-card] silently and via L2 HTTP loopback with fallback', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-req-cli-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
    };
    const registry = new DriverRegistry();
    registry.register(
      new ClaudeCodeDriver({ supervisor, mounter, mcpServer, broker, userHomeDir: tmp, env: baseEnv }),
    );
    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45203',
      daemonToken,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });

    const doctor = makeDoctorWithAdapter('claude-code');
    await doctor.scan();

    const ws = store.repos.workspaces.create({ id: 'ws_cli_req', name: 'CLI Req WS' });
    const room = store.repos.channels.create({
      id: 'room_cli_req',
      workspaceId: ws.id,
      type: 'group',
      title: 'CLI Extraction Room',
    }) as GroupRoom;

    const l2Server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'L2 Extracted Title',
                  backgroundGoal: 'L2 background goal',
                  agreedDecisions: ['L2 decision 1'],
                  excludedScope: ['L2 excluded 1'],
                  relatedCodePaths: ['packages/daemon/src/group/group-router.ts', '.git/index'],
                }),
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => l2Server.listen(0, '127.0.0.1', () => resolve()));
    const addr = l2Server.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: '[scenario:extract-requirement-card] Build auth middleware',
      });

      const cliExtractor = new RequirementExtractor({
        store,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        requirementCardsRepo: store.repos.requirementCards,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        driverRunService,
        doctorService: doctor,
      });

      const cliCard = await cliExtractor.extract(room.id);
      assert.ok(cliCard.agreedDecisions.includes('Proceed with agreed architecture and tests'));
      assert.deepEqual(cliCard.relatedCodePaths, ['packages/daemon/src/index.ts']);

      // Ensure CLI extraction suppressed agent.*/run.* events on EventBus (only requirement_card.created emitted)
      const busTypes = store.repos.eventsLog.listAfterSeq(0).map((e) => e.event_type);
      assert.deepEqual(busTypes, ['requirement_card.created']);

      const l2Extractor = new RequirementExtractor({
        store,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        requirementCardsRepo: store.repos.requirementCards,
        eventBus,
        l2Config: {
          endpointUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
          model: 'gpt-4o-mini',
        },
      });
      const l2Card = await l2Extractor.extract(room.id);
      assert.equal(l2Card.title, 'L2 Extracted Title');
      assert.deepEqual(l2Card.relatedCodePaths, ['packages/daemon/src/group/group-router.ts']);
    } finally {
      l2Server.close();
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Bug 2 regression: rejects prompt-echo "..." placeholders and preserves inspectedFiles when LLM relatedCodePaths are invalid', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-bug2-req-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
    };
    const registry = new DriverRegistry();
    registry.register(
      new ClaudeCodeDriver({ supervisor, mounter, mcpServer, broker, userHomeDir: tmp, env: baseEnv }),
    );
    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45204',
      daemonToken,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });
    const doctor = makeDoctorWithAdapter('claude-code');
    await doctor.scan();

    const ws = store.repos.workspaces.create({ id: 'ws_bug2', name: 'Bug2 WS' });
    const ag = store.repos.rosterAgents.create({
      id: 'ag_bug2',
      displayName: 'Architect',
      adapterId: 'claude-code',
    });
    const room = store.repos.channels.create({
      id: 'room_bug2',
      workspaceId: ws.id,
      type: 'group',
      title: 'Router Hardening Spec',
      scenarioPrompt: 'Harden group router fallback behavior.',
    }) as GroupRoom;

    let l2Mode: 'echo-ellipsis' | 'invalid-paths' = 'echo-ellipsis';
    const l2Server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (l2Mode === 'echo-ellipsis') {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    'Echo: {"title":"...","backgroundGoal":"...","agreedDecisions":["..."],"excludedScope":["..."],"relatedCodePaths":["..."]}',
                },
              },
            ],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: 'Valid Extracted Title',
                  backgroundGoal: 'Valid extracted goal from discussion.',
                  agreedDecisions: ['Keep fallback paths intact'],
                  excludedScope: ['Out of scope'],
                  relatedCodePaths: ['...', '../etc/passwd', '.git/HEAD'],
                }),
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => l2Server.listen(0, '127.0.0.1', () => resolve()));
    const addr = l2Server.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Please review group routing fallback logic.',
      });
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: ag.id,
        content: '- Decision: Preserve inspected code paths cleanly.',
        metadata: { inspectedFiles: ['packages/daemon/src/group/group-router.ts'] },
      });

      // 1. Default fake-claude happy-chat mode (no [scenario:extract-requirement-card]) MUST fall back cleanly
      const cliExtractor = new RequirementExtractor({
        store,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        requirementCardsRepo: store.repos.requirementCards,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        driverRunService,
        doctorService: doctor,
      });
      const cliCard = await cliExtractor.extract(room.id);
      assert.notEqual(cliCard.title, '...');
      assert.notEqual(cliCard.backgroundGoal, '...');
      assert.equal(cliCard.title, 'Router Hardening Spec');
      assert.deepEqual(cliCard.relatedCodePaths, ['packages/daemon/src/group/group-router.ts']);

      // 2. Explicit echoed "..." JSON in prose MUST be rejected and fall back to deterministic extraction
      l2Mode = 'echo-ellipsis';
      const l2EchoExtractor = new RequirementExtractor({
        store,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        requirementCardsRepo: store.repos.requirementCards,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        l2Config: {
          endpointUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
          model: 'gpt-4o-mini',
        },
      });
      const echoCard = await l2EchoExtractor.extract(room.id);
      assert.notEqual(echoCard.title, '...');
      assert.notEqual(echoCard.backgroundGoal, '...');
      assert.equal(echoCard.title, 'Router Hardening Spec');
      assert.deepEqual(echoCard.relatedCodePaths, ['packages/daemon/src/group/group-router.ts']);

      // 3. Valid LLM fields with invalid/placeholder relatedCodePaths MUST preserve inspectedFiles
      l2Mode = 'invalid-paths';
      const invalidPathsCard = await l2EchoExtractor.extract(room.id);
      assert.equal(invalidPathsCard.title, 'Valid Extracted Title');
      assert.deepEqual(invalidPathsCard.relatedCodePaths, [
        'packages/daemon/src/group/group-router.ts',
      ]);
    } finally {
      l2Server.close();
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
