import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  type GroupRoom,
  type Message,
  type RosterAgent,
  SafeSessionIdSchema,
  type Workspace,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot, isPosixPlatform, resolveSandboxDir } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/claude-code-driver.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type { AgentDriver, DriverTurnHandle, DriverTurnRequest, DriverTurnResult } from '../drivers/core/types.js';
import { PiDriver } from '../drivers/pi/pi-driver.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import {
  buildDeltaTranscript,
  buildGroupSessionId,
  buildRoomSystemInstructions,
  DeltaEnvelopeRunner,
  extractInspectedFiles,
  parseAgentMentions,
  parseSkillMentions,
} from './delta-envelope.js';
import { buildL1RouterSessionId, GroupRouter } from './group-router.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, '../../test-harness');
const FAKE_CLAUDE_BIN = path.join(HARNESS_DIR, 'fake-claude');
const FAKE_PI_BIN = path.join(HARNESS_DIR, 'fake-pi');

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeRosterAgent(overrides: Partial<RosterAgent> & { id: string; displayName: string }): RosterAgent {
  const now = '2026-11-29T16:00:00.000Z';
  return {
    id: overrides.id,
    displayName: overrides.displayName,
    avatar: overrides.avatar ?? null,
    monogram: overrides.monogram ?? null,
    domain: overrides.domain ?? 'engineering',
    canDelegate: overrides.canDelegate ?? false,
    specialtySummary: overrides.specialtySummary ?? '',
    adapterId: overrides.adapterId ?? 'claude-code',
    model: overrides.model ?? null,
    reasoningEffort: overrides.reasoningEffort ?? null,
    personaPrompt: overrides.personaPrompt ?? `You are ${overrides.displayName}.`,
    skillIds: overrides.skillIds ?? [],
    mcpRefs: overrides.mcpRefs ?? [],
    defaultTrustMode: overrides.defaultTrustMode ?? 'sandbox_smart',
    memoPath: overrides.memoPath ?? null,
    isBuiltinPreset: overrides.isBuiltinPreset ?? false,
    enabled: overrides.enabled ?? true,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeRoom(overrides?: Partial<GroupRoom>): GroupRoom {
  const now = '2026-11-29T16:00:00.000Z';
  return {
    id: overrides?.id ?? 'room_1',
    workspaceId: overrides?.workspaceId ?? 'ws_1',
    type: 'group',
    title: overrides?.title ?? 'Architecture Review',
    pinned: overrides?.pinned ?? false,
    activeScenarioId: overrides?.activeScenarioId ?? null,
    isolationMode: overrides?.isolationMode ?? 'worktree',
    rfcRule: overrides?.rfcRule ?? 'debate',
    defaultRoleId: overrides?.defaultRoleId ?? null,
    sessionModelOverride: overrides?.sessionModelOverride ?? null,
    sessionEffortOverride: overrides?.sessionEffortOverride ?? null,
    autoApprovePlans: overrides?.autoApprovePlans ?? false,
    roomMode: overrides?.roomMode ?? 'consensus',
    scenarioPrompt: overrides?.scenarioPrompt ?? 'Review the API design carefully.',
    maxAutoTurns: overrides?.maxAutoTurns ?? 5,
    autoTurnsRemaining: overrides?.autoTurnsRemaining ?? 5,
    isPausedForUser: overrides?.isPausedForUser ?? false,
    templateId: overrides?.templateId ?? null,
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
  };
}

function makeWorkspace(overrides?: Partial<Workspace>): Workspace {
  const now = '2026-11-29T16:00:00.000Z';
  return {
    id: overrides?.id ?? 'ws_1',
    name: overrides?.name ?? 'Main Workspace',
    kind: overrides?.kind ?? 'git',
    repoPath: overrides?.repoPath ?? null,
    defaultBranch: overrides?.defaultBranch ?? null,
    defaultTrustMode: overrides?.defaultTrustMode ?? 'sandbox_smart',
    worktreeInitHook: overrides?.worktreeInitHook ?? null,
    worktreeInclude: overrides?.worktreeInclude ?? [],
    memoryPath: overrides?.memoryPath ?? null,
    linkedRepoDocPaths: overrides?.linkedRepoDocPaths ?? [],
    createdAt: overrides?.createdAt ?? now,
    updatedAt: overrides?.updatedAt ?? now,
  };
}

function makeFakeDoctor(installedAdapters: ReadonlyArray<{ id: AdapterId; auth?: 'authenticated' | 'unauthenticated' }>): DoctorService {
  const registry = new DriverRegistry();
  for (const { id, auth } of installedAdapters) {
    registry.register({
      adapterId: id,
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: id,
          installed: true,
          executablePath: `/bin/fake-${id}`,
          version: '1.0.0',
          authStatus: auth ?? 'authenticated',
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
  }
  const quotaClient = new CodexQuotaClient();

  const doctor = new DoctorService({
    registry,
    quotaClient,
    stateDir: os.tmpdir(),
    supervisorBackend: 'process_group',
    sqliteWal: true,
  });
  return doctor;
}

describe('W2-M4 Delta Envelope & Group Router', { timeout: 60_000 }, () => {
  it('parseAgentMentions handles @id, @"displayName", @displayName longest-first, boundaries, enabled filter, and deduplication', () => {
    const members = [
      makeRosterAgent({ id: 'ag_dev', displayName: 'Dev', enabled: true }),
      makeRosterAgent({ id: 'ag_dev2', displayName: 'Dev2', enabled: true }),
      makeRosterAgent({ id: 'ag_main', displayName: 'Main', enabled: true }),
      makeRosterAgent({ id: 'ag_main_planner', displayName: 'Main Planner', enabled: true }),
      makeRosterAgent({ id: 'ag_disabled', displayName: 'Disabled Bot', enabled: false }),
    ];

    // Boundary check: @Dev must NOT match @Dev2 or @Developer; @Main Planner beats @Main
    assert.deepEqual(
      parseAgentMentions('Ignore user@Dev.com and @Developer, ask @Dev2 and @Main Planner', members),
      ['ag_dev2', 'ag_main_planner'],
    );

    // Sentence punctuation boundary and case-insensitivity
    assert.deepEqual(
      parseAgentMentions('Check with @dev, @"main planner", @AG_MAIN, and @dev.', members),
      ['ag_dev', 'ag_main_planner', 'ag_main'],
    );

    // Explicit mentionedAgentIds merged first, filtered by enabled active members, deduplicated
    assert.deepEqual(
      parseAgentMentions('And also @dev', members, ['ag_disabled', 'nonexistent', 'ag_main', 'ag_dev']),
      ['ag_main', 'ag_dev'],
    );
  });

  it('buildGroupSessionId returns deterministic SafeSessionId and hashes over-256-char combinations', () => {
    const shortId = buildGroupSessionId('room_abc', 'agent_xyz');
    assert.equal(shortId, 'grp_room_abc_agent_xyz');
    SafeSessionIdSchema.parse(shortId);

    const longChannel = 'c'.repeat(128);
    const longAgent = 'a'.repeat(128);
    const hashed1 = buildGroupSessionId(longChannel, longAgent);
    const hashed2 = buildGroupSessionId(longChannel, longAgent);
    assert.equal(hashed1, hashed2);
    assert.ok(hashed1.length <= 256);
    SafeSessionIdSchema.parse(hashed1);
  });

  it('buildRoomSystemInstructions includes mode directives, scenario, roster, director rule, anti-impersonation, and repo boundary', () => {
    const alice = makeRosterAgent({ id: 'ag_a', displayName: 'Architect', specialtySummary: 'System design' });
    const bob = makeRosterAgent({ id: 'ag_b', displayName: 'Reviewer', specialtySummary: 'Security' });
    const participants = [
      { agent: alice, roleInRoom: 'Lead Architect' },
      { agent: bob, roleInRoom: 'Red Team' },
    ];

    for (const roomMode of ['consensus', 'debate', 'roleplay'] as const) {
      const repoInstructions = buildRoomSystemInstructions({
        room: makeRoom({ title: 'Design Room', roomMode, scenarioPrompt: 'Focus on auth.' }),
        workspace: makeWorkspace({ repoPath: '/tmp/my-repo', defaultBranch: 'main' }),
        agent: alice,
        roleInRoom: 'Lead Architect',
        participants,
      });
      const joined = repoInstructions.join('\n');
      assert.match(joined, /Design Room/);
      assert.match(joined, new RegExp(roomMode));
      assert.match(joined, /Focus on auth\./);
      assert.match(joined, /Lead Architect/);
      assert.match(joined, /Reviewer/);
      assert.match(joined, /\[🎬 Director\]/);
      assert.match(joined, /NEVER.*address|never.*reply/i);
      assert.match(joined, /Architect/);
      assert.match(joined, /NEVER.*impersonate|only.*your own/i);
      assert.match(joined, /read-only|read\/search/i);
    }

    const toolless = buildRoomSystemInstructions({
      room: makeRoom({ roomMode: 'roleplay' }),
      workspace: makeWorkspace({ repoPath: null }),
      agent: bob,
      roleInRoom: 'Red Team',
      participants,
    }).join('\n');
    assert.match(toolless, /toolless|tools disabled|no filesystem/i);
  });

  it('buildDeltaTranscript formats all sender types and extractInspectedFiles collapses read/search paths normalized to repoPath', () => {
    const names = new Map<string, string>([['ag_1', 'Architect']]);
    const msgs: Message[] = [
      {
        id: 1,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Let us inspect auth',
        metadata: {},
        createdAt: '2026-11-29T16:00:00.000Z',
      },
      {
        id: 2,
        channelId: 'room_1',
        senderType: 'agent',
        senderAgentId: 'ag_1',
        content: 'Checking files now.',
        metadata: {},
        createdAt: '2026-11-29T16:00:01.000Z',
      },
      {
        id: 3,
        channelId: 'room_1',
        senderType: 'director',
        senderAgentId: null,
        content: 'Introduce tight latency constraint.',
        metadata: {},
        createdAt: '2026-11-29T16:00:02.000Z',
      },
      {
        id: 4,
        channelId: 'room_1',
        senderType: 'system',
        senderAgentId: null,
        content: 'Auto-turn limit reached.',
        metadata: {},
        createdAt: '2026-11-29T16:00:03.000Z',
      },
    ];

    const transcript = buildDeltaTranscript(msgs, names);
    assert.equal(
      transcript,
      [
        '[User]: Let us inspect auth',
        '[Architect]: Checking files now.',
        '[🎬 Director]: Introduce tight latency constraint.',
        '[System]: Auto-turn limit reached.',
      ].join('\n\n'),
    );

    const repoPath = path.resolve('/tmp/sample-repo');
    const events: CanonicalAgentEvent[] = [
      {
        type: 'tool_call_started',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-11-29T16:00:00.000Z',
        toolCallId: 'c1',
        toolName: 'Read',
        category: 'read',
        input: { file_path: path.join(repoPath, 'src/auth.ts') },
        rawPointer: { filePath: 'agent.jsonl', byteOffset: 0, byteLength: 10 },
      },
      {
        type: 'tool_call_started',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-11-29T16:00:01.000Z',
        toolCallId: 'c2',
        toolName: 'Grep',
        category: 'search',
        input: { path: './src/auth.ts' },
        rawPointer: { filePath: 'agent.jsonl', byteOffset: 10, byteLength: 10 },
      },
      {
        type: 'tool_call_finished',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-11-29T16:00:02.000Z',
        toolCallId: 'c3',
        toolName: 'Glob',
        category: 'search',
        output: { targetPath: path.join(repoPath, 'packages/shared/index.ts') },
        isError: false,
        rawPointer: { filePath: 'agent.jsonl', byteOffset: 20, byteLength: 10 },
      },
      {
        type: 'tool_call_started',
        runId: 'r1',
        sessionId: 's1',
        timestamp: '2026-11-29T16:00:03.000Z',
        toolCallId: 'c4',
        toolName: 'Edit',
        category: 'edit',
        input: { file_path: 'ignored-edit.ts' },
        rawPointer: { filePath: 'agent.jsonl', byteOffset: 30, byteLength: 10 },
      },
    ];

    assert.deepEqual(extractInspectedFiles(events, repoPath), [
      'src/auth.ts',
      'packages/shared/index.ts',
    ]);
  });

  it('DeltaEnvelopeRunner delivers strictly incremental deltas after last_seen_msg_id and persists metadata', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-delta-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const capturedTurns: Array<{ agentId: string | null; prompt: string; resumeId: string | undefined; readOnly: boolean | undefined; role: string | undefined }> = [];
    const registry = new DriverRegistry();
    let seq = 0;
    registry.register({
      adapterId: 'claude-code',
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/bin/fake-claude',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: MOCK_CAPS,
        };
      },
      startTurn(req: DriverTurnRequest): DriverTurnHandle {
        seq += 1;
        capturedTurns.push({
          agentId: req.agentId ?? null,
          prompt: req.prompt,
          resumeId: req.resumeNativeSessionId,
          readOnly: req.readOnly,
          role: req.mcpSessionRole,
        });
        const nativeId = `nat_turn_${seq}`;
        const reply = `Reply from ${req.agentId ?? 'agent'} #${seq}`;
        const ts = new Date().toISOString();
        async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
          yield createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId: 'claude-code',
          });
          yield createCanonicalEvent({
            type: 'tool_call_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            toolCallId: `tc_${seq}`,
            toolName: 'Read',
            category: 'read',
            input: { file_path: path.join(tmp, 'repo/README.md') },
            rawPointer: { filePath: 'agent.jsonl', byteOffset: 0, byteLength: 5 },
          });
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: reply,
          });
          yield createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: nativeId,
          });
        }
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          events: events(),
          result: Promise.resolve<DriverTurnResult>({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: nativeId,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: reply,
            durationMs: 2,
            exitCode: 0,
          }),
          async abort() {},
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    });

    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const ws = store.repos.workspaces.create({
      id: 'ws_delta',
      name: 'Delta Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });
    const agentA = store.repos.rosterAgents.create({
      id: 'ag_alpha',
      displayName: 'Alpha',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
    });
    const agentB = store.repos.rosterAgents.create({
      id: 'ag_beta',
      displayName: 'Beta',
      adapterId: 'claude-code',
    });
    const room = store.repos.channels.create({
      id: 'room_delta',
      workspaceId: ws.id,
      type: 'group',
      title: 'Delta Room',
    }) as GroupRoom;
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: agentA.id, roleInRoom: 'Lead' });
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: agentB.id, roleInRoom: 'Critic' });

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45200',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: {},
    });

    const runner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });

    const participants = [
      { agent: agentA, roleInRoom: 'Lead' },
      { agent: agentB, roleInRoom: 'Critic' },
    ];
    const names = new Map<string, string>([
      [agentA.id, agentA.displayName],
      [agentB.id, agentB.displayName],
    ]);

    try {
      const m1 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'MSG_ONE initial question',
      });

      const startedIds: string[] = [];
      // Turn 1: Alpha speaks (sees m1)
      const resA1 = await runner.runTurn({
        room,
        workspace: ws,
        agent: agentA,
        roleInRoom: 'Lead',
        participants,
        agentNamesById: names,
        onRunStarted: (id) => startedIds.push(id),
      });
      assert.equal(resA1.status, 'completed');
      assert.equal(startedIds.length, 1);
      assert.deepEqual(resA1.inspectedFiles, ['README.md']);
      assert.equal(resA1.message?.metadata.model, 'claude-sonnet-4-5');
      assert.equal(capturedTurns[0]?.readOnly, true);
      assert.equal(capturedTurns[0]?.role, 'group_member');

      const m3 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'director',
        content: 'MSG_THREE director cue',
      });

      // Turn 2: Beta speaks (sees m1, m2(Alpha), m3(Director))
      const resB1 = await runner.runTurn({
        room,
        workspace: ws,
        agent: agentB,
        roleInRoom: 'Critic',
        participants,
        agentNamesById: names,
      });
      assert.equal(resB1.status, 'completed');
      assert.match(capturedTurns[1]!.prompt, /MSG_ONE initial question/);
      assert.match(capturedTurns[1]!.prompt, /\[Alpha\]: Reply from ag_alpha #1/);
      assert.match(capturedTurns[1]!.prompt, /\[🎬 Director\]: MSG_THREE director cue/);

      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'MSG_FIVE follow-up',
      });

      // Turn 3: Alpha speaks again -> MUST receive ONLY messages after resA1.message.id (m3, m4(Beta), m5) and NOT m1 or its own m2!
      const resA2 = await runner.runTurn({
        room,
        workspace: ws,
        agent: agentA,
        roleInRoom: 'Lead',
        participants,
        agentNamesById: names,
      });
      assert.equal(resA2.status, 'completed');
      assert.equal(capturedTurns[2]!.resumeId, 'nat_turn_1');
      assert.doesNotMatch(capturedTurns[2]!.prompt, /MSG_ONE initial question/);
      assert.doesNotMatch(capturedTurns[2]!.prompt, /Reply from ag_alpha #1/);
      assert.match(capturedTurns[2]!.prompt, /\[🎬 Director\]: MSG_THREE director cue/);
      assert.match(capturedTurns[2]!.prompt, /\[Beta\]: Reply from ag_beta #2/);
      assert.match(capturedTurns[2]!.prompt, /MSG_FIVE follow-up/);

      const sessionA = store.repos.roomAgentSessions.find(room.id, agentA.id);
      assert.equal(sessionA?.cliSessionId, 'nat_turn_3');
      assert.equal(sessionA?.lastSeenMsgId, resA2.message?.id);
      assert.ok(m1.id < m3.id);
    } finally {
      await driverRunService.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('DeltaEnvelopeRunner recovers once from stale cli_session_id and Pi session.jsonl via fake CLIs, rebuilding full transcript', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-stale-'));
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
      AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
    };

    const registry = new DriverRegistry();
    registry.register(
      new ClaudeCodeDriver({ supervisor, mounter, mcpServer, broker, userHomeDir: tmp, env: baseEnv }),
    );
    registry.register(
      new PiDriver({ supervisor, mounter, broker, userHomeDir: tmp, env: baseEnv }),
    );

    const ws = store.repos.workspaces.create({
      id: 'ws_stale',
      name: 'Free Chat',
      repoPath: null,
    });
    const claudeAgent = store.repos.rosterAgents.create({
      id: 'ag_claude_stale',
      displayName: 'ClaudeStale',
      adapterId: 'claude-code',
    });
    const piAgent = store.repos.rosterAgents.create({
      id: 'ag_pi_stale',
      displayName: 'PiStale',
      adapterId: 'pi',
    });
    const room = store.repos.channels.create({
      id: 'room_stale',
      workspaceId: ws.id,
      type: 'group',
      title: 'Stale Recovery Room',
    }) as GroupRoom;
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: claudeAgent.id });
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: piAgent.id });

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45201',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });

    const runner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });

    try {
      const msg1 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Initial context message',
      });
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: '[scenario:stale-session] Please answer',
      });

      // Seed stale cliSessionId with lastSeenMsgId = msg1.id
      const claudeSessionId = buildGroupSessionId(room.id, claudeAgent.id);
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: claudeAgent.id,
        cliSessionId: 'stale_claude_404',
        sandboxPath: resolveSandboxDir(paths, claudeSessionId),
        lastSeenMsgId: msg1.id,
      });

      const claudeRuns: string[] = [];
      const claudeRes = await runner.runTurn({
        room,
        workspace: ws,
        agent: claudeAgent,
        roleInRoom: null,
        participants: [
          { agent: claudeAgent, roleInRoom: null },
          { agent: piAgent, roleInRoom: null },
        ],
        agentNamesById: new Map([
          [claudeAgent.id, claudeAgent.displayName],
          [piAgent.id, piAgent.displayName],
        ]),
        onRunStarted: (id) => claudeRuns.push(id),
      });

      assert.equal(claudeRes.status, 'completed');
      assert.equal(claudeRes.recoveredFromStaleSession, true);
      assert.equal(claudeRuns.length, 2, 'Expected initial failed run + 1 fresh retry run');
      assert.ok(claudeRes.message !== null);
      const savedClaudeSess = store.repos.roomAgentSessions.find(room.id, claudeAgent.id);
      assert.ok(savedClaudeSess?.cliSessionId && savedClaudeSess.cliSessionId !== 'stale_claude_404');
      assert.equal(savedClaudeSess?.lastSeenMsgId, claudeRes.message?.id);

      // Verify Pi stale session.jsonl unlink + recovery
      const piSessionId = buildGroupSessionId(room.id, piAgent.id);
      const piSb = await mounter.mountSession({
        sessionId: piSessionId,
        adapterId: 'pi',
        disableAllTools: true,
        daemonToken,
      });
      fs.writeFileSync(
        piSb.piSessionPath,
        `${JSON.stringify({ type: 'session', version: 3, id: 'stale_pi_01', timestamp: new Date().toISOString(), cwd: piSb.sandboxDir })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: piAgent.id,
        cliSessionId: 'stale_pi_01',
        sandboxPath: piSb.sandboxDir,
        lastSeenMsgId: msg1.id,
      });

      const piRuns: string[] = [];
      const piRes = await runner.runTurn({
        room,
        workspace: ws,
        agent: piAgent,
        roleInRoom: null,
        participants: [
          { agent: claudeAgent, roleInRoom: null },
          { agent: piAgent, roleInRoom: null },
        ],
        agentNamesById: new Map([
          [claudeAgent.id, claudeAgent.displayName],
          [piAgent.id, piAgent.displayName],
        ]),
        onRunStarted: (id) => piRuns.push(id),
      });
      assert.equal(piRes.status, 'completed');
      assert.equal(piRes.recoveredFromStaleSession, true);
      assert.equal(piRuns.length, 2);

      if (isPosixPlatform()) {
        // Symlinked session.jsonl must NOT be unlinked by recovery
        const symTarget = path.join(tmp, 'do-not-delete.txt');
        fs.writeFileSync(symTarget, 'keep-me', 'utf8');
        const piAgentDir = path.dirname(piSb.piSessionPath);
        fs.rmSync(piSb.piSessionPath, { force: true });
        fs.symlinkSync(symTarget, piSb.piSessionPath);
        store.repos.roomAgentSessions.upsert({
          channelId: room.id,
          rosterAgentId: piAgent.id,
          cliSessionId: 'stale_pi_sym',
          sandboxPath: piSb.sandboxDir,
          lastSeenMsgId: msg1.id,
        });
        await runner.runTurn({
          room,
          workspace: ws,
          agent: piAgent,
          roleInRoom: null,
          participants: [
            { agent: claudeAgent, roleInRoom: null },
            { agent: piAgent, roleInRoom: null },
          ],
          agentNamesById: new Map([
            [claudeAgent.id, claudeAgent.displayName],
            [piAgent.id, piAgent.displayName],
          ]),
        });
        assert.equal(fs.readFileSync(symTarget, 'utf8'), 'keep-me');
        assert.equal(fs.lstatSync(piSb.piSessionPath).isSymbolicLink(), true);
        assert.ok(fs.existsSync(piAgentDir));
      }

      // Non-retryable rate_limited failure must NOT retry
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: '[scenario:rate-limit] Hit rate limit',
      });
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: claudeAgent.id,
        cliSessionId: 'valid_claude_rl',
        sandboxPath: resolveSandboxDir(paths, claudeSessionId),
        lastSeenMsgId: claudeRes.message!.id,
      });
      const rlRuns: string[] = [];
      const rlRes = await runner.runTurn({
        room,
        workspace: ws,
        agent: claudeAgent,
        roleInRoom: null,
        participants: [
          { agent: claudeAgent, roleInRoom: null },
          { agent: piAgent, roleInRoom: null },
        ],
        agentNamesById: new Map([
          [claudeAgent.id, claudeAgent.displayName],
          [piAgent.id, piAgent.displayName],
        ]),
        onRunStarted: (id) => rlRuns.push(id),
      });
      assert.equal(rlRes.status, 'failed');
      assert.equal(rlRes.recoveredFromStaleSession, false);
      assert.equal(rlRuns.length, 1);

      // Disabled roster agent returns structured 'failed' without throwing
      const disabledAgent = store.repos.rosterAgents.create({
        id: 'ag_disabled_runner',
        displayName: 'Disabled',
        adapterId: 'claude-code',
        enabled: false,
      });
      const disabledRes = await runner.runTurn({
        room,
        workspace: ws,
        agent: disabledAgent,
        roleInRoom: null,
        participants: [{ agent: disabledAgent, roleInRoom: null }],
        agentNamesById: new Map([[disabledAgent.id, disabledAgent.displayName]]),
      });
      assert.equal(disabledRes.status, 'failed');
      assert.match(disabledRes.error ?? '', /disabled/i);
    } finally {
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GroupRouter executes L0 -> L2 (loopback HTTP) -> L1 (lazy warm CLI) -> round-robin fallback cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-router-'));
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
      getBaseUrl: () => 'http://127.0.0.1:45202',
      daemonToken,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });

    const agA = makeRosterAgent({ id: 'ag_a', displayName: 'Alice' });
    const agB = makeRosterAgent({ id: 'ag_b', displayName: 'Bob' });
    const agC = makeRosterAgent({ id: 'ag_c', displayName: 'Carol' });

    const doctorWithClaude = makeFakeDoctor([{ id: 'claude-code', auth: 'authenticated' }]);
    await doctorWithClaude.scan();

    // Loopback HTTP stub for L2
    let l2Mode: 'ok' | 'error' | 'bad-json' = 'ok';
    let l2AuthHeader: string | undefined;
    const server = http.createServer((req, res) => {
      l2AuthHeader = req.headers.authorization;
      if (l2Mode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (l2Mode === 'bad-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n{"nextSpeakerIds":["ag_b","unknown_x","ag_c","ag_a"],"shouldPauseForUser":false,"reason":"L2 selected Bob and Carol"}\n```',
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const l2Url = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

    try {
      const router = new GroupRouter({
        driverRunService,
        doctorService: doctorWithClaude,
        l2Config: {
          endpointUrl: l2Url,
          apiKey: 'secret-l2-key-never-log',
          model: 'gpt-4o-mini',
          timeoutMs: 2000,
        },
      });

      // Zero events on construction (lazy L1)
      assert.equal(store.repos.eventsLog.listAfterSeq(0).length, 0);

      // L0: Paused or autoTurnsRemaining <= 0
      const pausedRes = await router.route({
        room: makeRoom({ isPausedForUser: true, autoTurnsRemaining: 3 }),
        enabledMembers: [agA, agB],
        recentMessages: [],
        mentionedAgentIds: ['ag_a'],
        isFirstTurnAfterTrigger: true,
      });
      assert.equal(pausedRes.tier, 'L0');
      assert.equal(pausedRes.decision.shouldPauseForUser, true);
      assert.deepEqual(pausedRes.decision.nextSpeakerIds, []);

      // L0: Explicit @mentions on first turn capped at 2
      const mentionRes = await router.route({
        room: makeRoom({ autoTurnsRemaining: 5 }),
        enabledMembers: [agA, agB, agC],
        recentMessages: [],
        mentionedAgentIds: ['ag_c', 'ag_a', 'ag_b'],
        isFirstTurnAfterTrigger: true,
      });
      assert.equal(mentionRes.tier, 'L0');
      assert.deepEqual(mentionRes.decision.nextSpeakerIds, ['ag_c', 'ag_a']);
      assert.equal(mentionRes.decision.shouldPauseForUser, false);

      // L0: Single-member room -> speaks on user msg, pauses after own turn
      const userMsg: Message = {
        id: 10,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Hello solo',
        metadata: {},
        createdAt: '2026-11-29T16:00:00.000Z',
      };
      const singleSpeak = await router.route({
        room: makeRoom(),
        enabledMembers: [agA],
        recentMessages: [userMsg],
        latestMessage: userMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(singleSpeak.tier, 'L0');
      assert.deepEqual(singleSpeak.decision.nextSpeakerIds, ['ag_a']);

      const agentSelfMsg: Message = {
        id: 11,
        channelId: 'room_1',
        senderType: 'agent',
        senderAgentId: 'ag_a',
        content: 'Solo reply',
        metadata: {},
        createdAt: '2026-11-29T16:00:01.000Z',
      };
      const singlePause = await router.route({
        room: makeRoom(),
        enabledMembers: [agA],
        recentMessages: [userMsg, agentSelfMsg],
        latestMessage: agentSelfMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(singlePause.tier, 'L0');
      assert.equal(singlePause.decision.shouldPauseForUser, true);

      // L2: Loopback HTTP returns valid JSON decision (filtered to enabled, capped at 2)
      l2Mode = 'ok';
      const l2Res = await router.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [userMsg],
        latestMessage: userMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(l2Res.tier, 'L2');
      assert.equal(l2AuthHeader, 'Bearer secret-l2-key-never-log');
      assert.deepEqual(l2Res.decision.nextSpeakerIds, ['ag_b', 'ag_c']);

      // L2 fails -> falls through to L1 ([scenario:group-route] via fake-claude) with 0 events_log rows!
      l2Mode = 'error';
      const routeMsg: Message = {
        id: 12,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: '[scenario:group-route] Who should respond?',
        metadata: {},
        createdAt: '2026-11-29T16:00:02.000Z',
      };
      const l1Res = await router.route({
        room: makeRoom(),
        enabledMembers: [agB, agC],
        recentMessages: [routeMsg],
        latestMessage: routeMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(l1Res.tier, 'L1');
      assert.deepEqual(l1Res.decision.nextSpeakerIds, ['ag_b']);
      assert.equal(store.repos.eventsLog.listAfterSeq(0).length, 0, 'L1 must suppress bus events');

      // Concurrent L1 calls are mutex-serialized and share warmed L1 session cleanly
      const [l1Conc1, l1Conc2] = await Promise.all([
        router.route({
          room: makeRoom(),
          enabledMembers: [agC, agB],
          recentMessages: [routeMsg],
          latestMessage: routeMsg,
          mentionedAgentIds: [],
          isFirstTurnAfterTrigger: false,
        }),
        router.route({
          room: makeRoom(),
          enabledMembers: [agB, agC],
          recentMessages: [routeMsg],
          latestMessage: routeMsg,
          mentionedAgentIds: [],
          isFirstTurnAfterTrigger: false,
        }),
      ]);
      assert.equal(l1Conc1.tier, 'L1');
      assert.equal(l1Conc2.tier, 'L1');

      // L1 stale session recovery: [scenario:stale-session] clears cached nativeSessionId and retries once
      // (fake-claude stale-session retry outputs happy-chat prose -> falls through cleanly to deterministic fallback)
      const staleRouteMsg: Message = {
        id: 14,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: '[scenario:stale-session] recover L1 session',
        metadata: {},
        createdAt: '2026-11-29T16:00:04.000Z',
      };
      const staleL1Fallback = await router.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [staleRouteMsg],
        latestMessage: staleRouteMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(staleL1Fallback.tier, 'fallback');
      assert.deepEqual(staleL1Fallback.decision.nextSpeakerIds, ['ag_a']);
      assert.equal(store.repos.eventsLog.listAfterSeq(0).length, 0);

      // L1 returns non-JSON prose (happy-chat) -> deterministic round-robin fallback
      l2Mode = 'bad-json';
      const plainMsg: Message = {
        id: 13,
        channelId: 'room_1',
        senderType: 'agent',
        senderAgentId: 'ag_a',
        content: 'Normal agent turn',
        metadata: {},
        createdAt: '2026-11-29T16:00:03.000Z',
      };
      const fbRes = await router.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [plainMsg],
        latestMessage: plainMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(fbRes.tier, 'fallback');
      assert.deepEqual(fbRes.decision.nextSpeakerIds, ['ag_b']);
      assert.equal(fbRes.decision.shouldPauseForUser, false);

      // No installed adapters -> skips L1 straight to deterministic round-robin fallback
      const emptyDoctor = makeFakeDoctor([]);
      await emptyDoctor.scan();
      const noCliRouter = new GroupRouter({
        driverRunService,
        doctorService: emptyDoctor,
      });
      const fbDirect = await noCliRouter.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [{ ...plainMsg, senderAgentId: 'ag_c' }],
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(fbDirect.tier, 'fallback');
      assert.deepEqual(fbDirect.decision.nextSpeakerIds, ['ag_a']);

      // Fallback preserves last agent speaker across trailing director cue or non-mention user message
      const dirTailMsg: Message = {
        id: 15,
        channelId: 'room_1',
        senderType: 'director',
        senderAgentId: null,
        content: 'Keep digging into auth',
        metadata: {},
        createdAt: '2026-11-29T16:00:05.000Z',
      };
      const userTailMsg: Message = {
        id: 16,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Continue please',
        metadata: {},
        createdAt: '2026-11-29T16:00:06.000Z',
      };
      const fbAfterDirector = await noCliRouter.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [{ ...plainMsg, senderAgentId: 'ag_b' }, dirTailMsg],
        latestMessage: dirTailMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(fbAfterDirector.tier, 'fallback');
      assert.deepEqual(fbAfterDirector.decision.nextSpeakerIds, ['ag_c']);

      const fbAfterUser = await noCliRouter.route({
        room: makeRoom(),
        enabledMembers: [agA, agB, agC],
        recentMessages: [{ ...plainMsg, senderAgentId: 'ag_b' }, userTailMsg],
        latestMessage: userTailMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      assert.equal(fbAfterUser.tier, 'fallback');
      assert.deepEqual(fbAfterUser.decision.nextSpeakerIds, ['ag_c']);

      router.abortAll();
      await router.whenIdle();
      noCliRouter.abortAll();
      await noCliRouter.whenIdle();
    } finally {
      server.close();
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Bug 1 regression: readOnly/allow_paths/permission_denied failure on Turn 2+ NEVER triggers stale-session retry or wipes cliSessionId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-bug1-ro-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const repoDir = path.join(tmp, 'git-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete gitEnv['GIT_DIR'];
    delete gitEnv['GIT_WORK_TREE'];
    delete gitEnv['GIT_INDEX_FILE'];
    execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env: gitEnv, stdio: 'ignore' });

    let turnMode: 'clean' | 'tamper-readme' | 'deny-permission' = 'clean';
    let runsCount = 0;
    const registry = new DriverRegistry();
    registry.register({
      adapterId: 'claude-code',
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/bin/fake-claude',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: MOCK_CAPS,
        };
      },
      startTurn(req: DriverTurnRequest): DriverTurnHandle {
        runsCount += 1;
        const ts = new Date().toISOString();
        if (turnMode === 'tamper-readme' && req.cwd) {
          fs.writeFileSync(path.join(req.cwd, 'README.md'), '# Tampered on disk\n', 'utf8');
        }
        const nativeId = `nat_ro_${runsCount}`;
        async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
          yield createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId: 'claude-code',
          });
          if (turnMode === 'deny-permission') {
            yield createCanonicalEvent({
              type: 'permission_requested',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              requestId: 'req_1',
              toolName: 'Edit',
              category: 'edit',
              description: 'Edit README.md',
            });
            yield createCanonicalEvent({
              type: 'permission_resolved',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              requestId: 'req_1',
              decision: 'deny',
            });
          }
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: `Response #${runsCount}`,
          });
          yield createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: nativeId,
          });
        }
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          events: events(),
          result: Promise.resolve<DriverTurnResult>({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: nativeId,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: `Response #${runsCount}`,
            durationMs: 2,
            exitCode: 0,
          }),
          async abort() {},
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    });

    const ws = store.repos.workspaces.create({
      id: 'ws_bug1',
      name: 'Git WS',
      repoPath: repoDir,
      defaultBranch: 'main',
    });
    const agent = store.repos.rosterAgents.create({
      id: 'ag_bug1',
      displayName: 'Reviewer',
      adapterId: 'claude-code',
      defaultTrustMode: 'full_trust',
    });
    const room = store.repos.channels.create({
      id: 'room_bug1',
      workspaceId: ws.id,
      type: 'group',
      title: 'ReadOnly Room',
    }) as GroupRoom;
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: agent.id });

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45210',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: {},
    });
    const runner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });

    try {
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Turn 1 clean check',
      });
      const turn1 = await runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, agent.displayName]]),
      });
      assert.equal(turn1.status, 'completed');
      const savedAfterTurn1 = store.repos.roomAgentSessions.find(room.id, agent.id);
      assert.equal(savedAfterTurn1?.cliSessionId, 'nat_ro_1');

      // Turn 2 tampers README.md in readOnly Git-bound room: MUST fail on Attempt 1 with zero retry!
      runsCount = 0;
      turnMode = 'tamper-readme';
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Turn 2 attempt tamper',
      });
      const turn2 = await runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, agent.displayName]]),
      });
      assert.equal(runsCount, 1, 'readOnly violation must NOT trigger stale-session retry');
      assert.equal(turn2.status, 'failed');
      assert.equal(turn2.recoveredFromStaleSession, false);
      assert.equal(turn2.completion?.policyFailureKind, 'allow_paths_violation');
      assert.match(turn2.error ?? '', /Out-of-scope edits detected: README\.md/);
      assert.equal(
        store.repos.roomAgentSessions.find(room.id, agent.id)?.cliSessionId,
        'nat_ro_1',
        'cliSessionId must NOT be wiped on allow_paths policy failure',
      );

      // Reset README.md, then verify Turn 3 permission denial also does NOT retry or wipe cliSessionId
      execFileSync('git', ['-C', repoDir, 'checkout', '--', 'README.md'], { env: gitEnv, stdio: 'ignore' });
      runsCount = 0;
      turnMode = 'deny-permission';
      const turn3 = await runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, agent.displayName]]),
      });
      assert.equal(runsCount, 1, 'permission_denied must NOT trigger stale-session retry');
      assert.equal(turn3.status, 'failed');
      assert.equal(turn3.recoveredFromStaleSession, false);
      assert.equal(turn3.completion?.policyFailureKind, 'permission_denied');
      assert.equal(
        store.repos.roomAgentSessions.find(room.id, agent.id)?.cliSessionId,
        'nat_ro_1',
        'cliSessionId must NOT be wiped on permission_denied',
      );
    } finally {
      await driverRunService.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Mid-turn director cue inserted while executeRun is in flight is NOT skipped on the next turn', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-midturn-cue-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });

    const capturedPrompts: string[] = [];
    let releaseTurn1!: () => void;
    const turn1InFlight = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let turn1StartedResolve!: () => void;
    const turn1Started = new Promise<void>((resolve) => {
      turn1StartedResolve = resolve;
    });
    let seq = 0;

    const registry = new DriverRegistry();
    registry.register({
      adapterId: 'claude-code',
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/bin/fake-claude',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: MOCK_CAPS,
        };
      },
      startTurn(req: DriverTurnRequest): DriverTurnHandle {
        seq += 1;
        const turnNum = seq;
        capturedPrompts.push(req.prompt);
        const ts = new Date().toISOString();
        const nativeId = `nat_mid_${turnNum}`;
        async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
          yield createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId: 'claude-code',
          });
          if (turnNum === 1) {
            turn1StartedResolve();
            await turn1InFlight;
          }
          yield createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: `Reply #${turnNum}`,
          });
          yield createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: nativeId,
          });
        }
        const result = (async (): Promise<DriverTurnResult> => {
          if (turnNum === 1) {
            await turn1InFlight;
          }
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: nativeId,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: `Reply #${turnNum}`,
            durationMs: 2,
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
    });

    const ws = store.repos.workspaces.create({ id: 'ws_mid', name: 'Mid WS', repoPath: null });
    const agent = store.repos.rosterAgents.create({
      id: 'ag_mid',
      displayName: 'Alpha',
      adapterId: 'claude-code',
    });
    const room = store.repos.channels.create({
      id: 'room_mid',
      workspaceId: ws.id,
      type: 'group',
      title: 'Mid Cue Room',
    }) as GroupRoom;
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: agent.id });

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45211',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: {},
    });
    const runner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });

    try {
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Start discussion',
      });
      const turn1Promise = runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, agent.displayName]]),
      });

      await turn1Started;
      // Insert director cue while Turn 1 executeRun is in flight!
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'director',
        content: 'MID_TURN_DIRECTOR_CUE_MUST_NOT_BE_SKIPPED',
      });
      releaseTurn1();

      const res1 = await turn1Promise;
      assert.equal(res1.status, 'completed');

      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Next user turn',
      });
      const res2 = await runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, agent.displayName]]),
      });
      assert.equal(res2.status, 'completed');
      assert.match(
        capturedPrompts[1] ?? '',
        /\[🎬 Director\]: MID_TURN_DIRECTOR_CUE_MUST_NOT_BE_SKIPPED/,
      );
      assert.match(capturedPrompts[1] ?? '', /Next user turn/);
      assert.doesNotMatch(capturedPrompts[1] ?? '', /Reply #1/);
    } finally {
      await driverRunService.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GroupRouter L1 Pi stale recovery safely unlinks corrupt session.jsonl when statePaths is provided', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-l1-pi-unlink-'));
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
      AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
    };
    const registry = new DriverRegistry();
    registry.register(
      new PiDriver({ supervisor, mounter, broker, userHomeDir: tmp, env: baseEnv }),
    );
    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45212',
      daemonToken,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });
    const doctorWithPi = makeFakeDoctor([{ id: 'pi', auth: 'authenticated' }]);
    await doctorWithPi.scan();

    try {
      const piL1SessionId = buildL1RouterSessionId('room_1', 'pi');
      const sb = await mounter.mountSession({
        sessionId: piL1SessionId,
        adapterId: 'pi',
        disableAllTools: true,
        daemonToken,
      });
      fs.writeFileSync(
        sb.piSessionPath,
        `${JSON.stringify({ type: 'session', version: 3, id: 'stale_pi_l1', timestamp: new Date().toISOString(), cwd: sb.sandboxDir })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      assert.equal(fs.existsSync(sb.piSessionPath), true);

      const router = new GroupRouter({
        driverRunService,
        doctorService: doctorWithPi,
        l1AdapterId: 'pi',
        statePaths: paths,
      });

      const agA = makeRosterAgent({ id: 'ag_a', displayName: 'Alice', adapterId: 'pi' });
      const agB = makeRosterAgent({ id: 'ag_b', displayName: 'Bob', adapterId: 'pi' });
      const staleMsg: Message = {
        id: 1,
        channelId: 'room_1',
        senderType: 'user',
        senderAgentId: null,
        content: '[scenario:stale-session] Pick next speaker',
        metadata: {},
        createdAt: '2026-11-29T16:00:00.000Z',
      };

      const res = await router.route({
        room: makeRoom(),
        enabledMembers: [agA, agB],
        recentMessages: [staleMsg],
        latestMessage: staleMsg,
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: false,
      });
      // Attempt 1 failed with stale-session (corrupt session.jsonl), unlinked session.jsonl,
      // Attempt 2 retried without session.jsonl and succeeded (fake-pi stale-session retry writes happy-chat -> fallback)
      assert.equal(res.tier, 'fallback');
      const afterContent = fs.existsSync(sb.piSessionPath) ? fs.readFileSync(sb.piSessionPath, 'utf8') : '';
      assert.doesNotMatch(afterContent, /stale_pi_l1/, 'Stale Pi session.jsonl must have been unlinked before retry');

      router.abortAll();
      await router.whenIdle();
    } finally {
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Stale-session recovery replays full history including the agent own prior messages', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m4-stale-own-'));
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

    const ws = store.repos.workspaces.create({
      id: 'ws_stale_own',
      name: 'Stale Own WS',
      repoPath: null,
    });
    const agent = store.repos.rosterAgents.create({
      id: 'ag_stale_own',
      displayName: 'AlphaStale',
      adapterId: 'claude-code',
    });
    const peer = store.repos.rosterAgents.create({
      id: 'ag_stale_peer',
      displayName: 'BetaPeer',
      adapterId: 'claude-code',
    });
    const room = store.repos.channels.create({
      id: 'room_stale_own',
      workspaceId: ws.id,
      type: 'group',
      title: 'Stale Own Replay Room',
    }) as GroupRoom;
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: agent.id });
    store.repos.channelMembers.add({ channelId: room.id, rosterAgentId: peer.id });

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45213',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths: paths,
      userHomeDir: tmp,
      env: baseEnv,
    });

    const runner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });

    try {
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'INITIAL_USER_CONTEXT',
      });
      const ownPrior = store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: 'ALPHA_OWN_PRIOR_REPLY',
      });
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: '[scenario:stale-session] Trigger stale recovery',
      });

      const sessionId = buildGroupSessionId(room.id, agent.id);
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: agent.id,
        cliSessionId: 'stale_alpha_404',
        sandboxPath: resolveSandboxDir(paths, sessionId),
        lastSeenMsgId: ownPrior.id,
      });

      const res = await runner.runTurn({
        room,
        workspace: ws,
        agent,
        roleInRoom: null,
        participants: [
          { agent, roleInRoom: null },
          { agent: peer, roleInRoom: null },
        ],
        agentNamesById: new Map([
          [agent.id, agent.displayName],
          [peer.id, peer.displayName],
        ]),
      });

      assert.equal(res.status, 'completed');
      assert.equal(res.recoveredFromStaleSession, true);
      assert.ok(res.message !== null);
      assert.match(res.message.content, /INITIAL_USER_CONTEXT/);
      assert.match(res.message.content, /\[AlphaStale\]: ALPHA_OWN_PRIOR_REPLY/);
      assert.match(res.message.content, /Trigger stale recovery/);
    } finally {
      await driverRunService.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('AUD-P1-16: parseSkillMentions parses case-insensitive longest-first /skill tokens while ignoring URLs, file paths, and unknown skills', () => {
    const skills = [
      {
        id: 'sk_1',
        name: 'code-review',
        description: 'Base review',
        skillMdPath: '/tmp/skills/code-review/SKILL.md',
        source: 'builtin' as const,
        originPath: null,
        hasTemplates: false,
        createdAt: '2026-11-29T16:00:00.000Z',
        updatedAt: '2026-11-29T16:00:00.000Z',
      },
      {
        id: 'sk_2',
        name: 'code-review-v2',
        description: 'Extended review',
        skillMdPath: '/tmp/skills/code-review-v2/SKILL.md',
        source: 'imported' as const,
        originPath: null,
        hasTemplates: false,
        createdAt: '2026-11-29T16:00:00.000Z',
        updatedAt: '2026-11-29T16:00:00.000Z',
      },
      {
        id: 'sk_tdd',
        name: 'tdd',
        description: 'TDD',
        skillMdPath: '/tmp/skills/tdd/SKILL.md',
        source: 'builtin' as const,
        originPath: null,
        hasTemplates: false,
        createdAt: '2026-11-29T16:00:00.000Z',
        updatedAt: '2026-11-29T16:00:00.000Z',
      },
    ];

    assert.deepEqual(
      parseSkillMentions('Run /CODE-REVIEW-V2 then (/TDD).', skills),
      ['sk_2', 'sk_tdd'],
    );
    assert.deepEqual(
      parseSkillMentions(
        'Ignore http://localhost/tdd, ./tdd, src/tdd, /api/tdd, /tdd/SKILL.md, /tdd.md, /tdd-extra, and /unknown',
        skills,
      ),
      [],
    );
    assert.deepEqual(
      parseSkillMentions('Use /tdd and /code-review', skills, ['sk_2', 'sk_tdd', 'sk_missing']),
      ['sk_2', 'sk_tdd', 'sk_1'],
    );
  });
});
