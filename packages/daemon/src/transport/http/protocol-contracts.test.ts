import { ChannelTasksResponseSchema } from '@agent-delegate/contracts';
import { ChannelTasks } from '../../application/routing/channel-tasks.js';
import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ActiveRoutingGroupResponseSchema,
  AddChannelMemberRequestSchema,
  ApiErrorResponseSchema,
  ApplyCompiledRoutingResponseSchema,
  ApplyRecommendedTeamResponseSchema,
  type Channel,
  CreateChannelRequestSchema,
  DiscardChannelWorktreeResponseSchema,
  type DoctorReport,
  DoctorReportSchema,
  DryRunRoutingResponseSchema,
  EventsPageResponseSchema,
  HealthResponseSchema,
  HandoffRequirementCardResponseSchema,
  ListRequirementCardsResponseSchema,
  ListRosterAgentsOutputSchema,
  ListRoutingGroupRevisionsResponseSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PostChannelMessageRequestSchema,
  RequirementCardResponseSchema,
  RollbackRoutingGroupResponseSchema,
  RoutingCompilationPreviewSchema,
  RuntimeStatusResponseSchema,
  type ScopedDiffResponse,
  ScopedDiffResponseSchema,
  UploadChannelAttachmentResponseSchema,
  WsClientAuthFrameSchema,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import WebSocket from 'ws';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { RequirementCardService } from '../../application/rooms/requirement-card-service.js';
import { TaskTriageRouter } from '../../application/routing/task-triage-router.js';
import { RoutingGroupService } from '../../application/routing/routing-group-service.js';
import { ChannelAttachmentService } from '../../application/workspaces/channel-attachment-service.js';
import { RosterService } from '../../application/workspaces/roster-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { DaemonServer } from './daemon-server.js';
import { createM4Routes, type M4RouteDeps } from './rooms-routes.js';
import { createRunsRoutes } from './runs-routes.js';
import { createV4DiffRoutes } from './diff-routes.js';
import { createV4RoutingRoutes } from './routing-routes.js';
import { createV4RuntimeRoutes, type V4RuntimeRouteDeps } from './runtime-routes.js';

// Minimal valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeStubDoctorReport(stateDir = '/tmp/state'): DoctorReport {
  return DoctorReportSchema.parse({
    ok: true,
    scannedAt: new Date().toISOString(),
    stateDir,
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '1.0.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    git: {
      installed: true,
      executablePath: '/usr/bin/git',
      version: '2.45.0',
      meetsMinVersion: true,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    readyAdapterCount: 0,
    totalAdapterCount: 0,
    adapters: [],
  });
}

function makeEmptyScopedDiff(workspaceId: string): ScopedDiffResponse {
  return ScopedDiffResponseSchema.parse({
    workspaceId,
    workspaceKind: 'folder',
    scope: 'last_turn',
    scopeLabel: 'Workspace',
    totalAdditions: 0,
    totalDeletions: 0,
    files: [],
    generatedAt: new Date().toISOString(),
  });
}

async function createContractHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-proto-contracts-'));
  const statePaths = resolveStatePaths(path.join(tmpDir, 'state'));
  ensureStateDirectories(statePaths);

  const store = new SqliteStore({ dbPath: statePaths.dbPath });
  const repos = store.repos;
  const eventBus = new EventBus({
    eventsLog: repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const daemonToken = crypto.randomBytes(32).toString('hex');

  const rosterService = new RosterService({
    localFs: nodeLocalFs,
    memoryFiles: memoryFilesAdapter,
    statePaths,
    rosterRepo: repos.rosterAgents,
    skillsRepo: repos.skillsIndex,
    eventBus,
  });

  const plannerRole = rosterService.createAgent({
    displayName: '主规划器',
    monogram: 'MP',
    canDelegate: true,
    adapterId: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
  });

  const workspace = repos.workspaces.create({
    id: 'ws_contract_1',
    name: 'Contract Workspace',
    kind: 'folder',
    repoPath: tmpDir,
  });

  const groupsStub: M4RouteDeps['groups'] & V4RuntimeRouteDeps['groups'] = {
    tasks: new ChannelTasks(repos.routingGroups, repos.channels),
    listChannels: (wsId: string) => repos.channels.listByWorkspace(wsId),
    createChannel: (wsId: string, rawInput: unknown) => {
      const input = CreateChannelRequestSchema.parse(rawInput);
      const id = `ch_${crypto.randomUUID().slice(0, 8)}`;
      const ch: Channel =
        input.type === 'group'
          ? repos.channels.create({
              id,
              workspaceId: wsId,
              type: 'group',
              title: input.title ?? '群组圆桌',
              roomMode: input.roomMode ?? 'consensus',
            })
          : repos.channels.create({
              id,
              workspaceId: wsId,
              type: 'planner',
              title: input.title ?? '主规划频道',
              plannerAgentId: input.plannerAgentId ?? plannerRole.id,
            });
      return ch;
    },
    getChannelDetail: (channelId: string) => {
      const ch = repos.channels.findById(channelId);
      if (!ch) throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', 'Channel not found');
      return {
        channel: ch,
        members: repos.channelMembers.listByChannel(channelId),
        sessions: [],
        recentMessages: repos.messages.listByChannel(channelId, { limit: 20 }),
      };
    },
    updateGroupRoom: () => {
      throw new Error('unused');
    },
    updateChannel: (channelId: string) => {
      const ch = repos.channels.findById(channelId);
      if (!ch) throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', 'Channel not found');
      return ch;
    },
    deleteChannel: async (channelId: string) => {
      repos.channels.delete(channelId);
      return { id: channelId, deleted: true as const };
    },
    listMembers: (channelId: string) => repos.channelMembers.listByChannel(channelId),
    addMember: (channelId: string, rawInput: unknown) => {
      const input = AddChannelMemberRequestSchema.parse(rawInput);
      return repos.channelMembers.add({
        channelId,
        rosterAgentId: input.rosterAgentId,
        roleInRoom: input.roleInRoom ?? null,
      });
    },
    updateMember: () => {
      throw new Error('unused');
    },
    removeMember: async (channelId: string, agentId: string) => {
      repos.channelMembers.remove(channelId, agentId);
      return { channelId, rosterAgentId: agentId, removed: true as const };
    },
    listMessages: (channelId: string) => repos.messages.listByChannel(channelId, { limit: 50 }),
    postMessage: async (channelId: string, rawInput: unknown) => {
      const input = PostChannelMessageRequestSchema.parse(rawInput);
      const message = repos.messages.create({
        channelId,
        senderType: 'user',
        content: input.content,
      });
      return { message, triggeredTurnLoop: false, mentionedAgentIds: [] };
    },
    abortChannelTurn: async (channelId: string) => {
      const ch = repos.channels.findById(channelId);
      if (!ch || ch.type !== 'group') {
        throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', 'Group channel not found');
      }
      return { channel: ch, abortedRunIds: [] };
    },
    resumeGroupFromSteer: () => {
      throw new Error('unused');
    },
    validateMessageAttachments: () => {},
  };

  const requirementCards = new RequirementCardService({
    requirementCardsRepo: repos.requirementCards,
    channelsRepo: repos.channels,
    channelMembersRepo: repos.channelMembers,
    messagesRepo: repos.messages,
    rosterAgentsRepo: repos.rosterAgents,
    groups: groupsStub,
  });

  const channelAttachments = new ChannelAttachmentService({
    localFs: nodeLocalFs,
    statePaths,
    channelsRepo: repos.channels,
  });

  const routingGroups = new RoutingGroupService({
    localFs: nodeLocalFs,
    routingGroupsRepo: repos.routingGroups,
    rosterAgentsRepo: repos.rosterAgents,
    skillsIndexRepo: repos.skillsIndex,
    workspacesRepo: repos.workspaces,
    rosterService,
    triageRouter: new TaskTriageRouter(),
    eventBus,
    getDoctorReport: () => makeStubDoctorReport(),
    getDriversModels: async () => null,
    userHomeDir: tmpDir,
  });

  const permissionBroker = new PermissionBroker({
    repository: repos.permissionRequests,
  });

  const mcpServer = new McpPermissionServer({
    permissionBroker,
    daemonToken,
    plannerToolHandlers: {
      listRosterAgents: async () => ({
        agents: [],
        activeTotalRuns: 0,
        globalMaxParallel: 4,
      }),
      proposePlan: async () => {
        throw new Error('unused');
      },
      updatePlanDag: async () => {
        throw new Error('unused');
      },
      inspectSubtask: async () => {
        throw new Error('unused');
      },
      reviewSubtask: async () => {
        throw new Error('unused');
      },
      submitFinalDelivery: async () => {
        throw new Error('unused');
      },
      delegateSubtask: async () => {
        throw new Error('unused');
      },
    },
  });

  const server = new DaemonServer({
    host: '127.0.0.1',
    port: 0,
    daemonToken,
    eventBus,
    sqliteWal: true,
    supervisorBackend: 'process_group',
    statePaths,
  });

  for (const route of createM4Routes({
    groups: groupsStub,
    requirementCards,
    channelAttachments,
  })) {
    server.registerRoute(route);
  }

  for (const route of createRunsRoutes({
    doctor: {
      getCachedReport: () => makeStubDoctorReport(),
      getOrScan: async () => makeStubDoctorReport(),
      scan: async () => makeStubDoctorReport(),
    },
    runs: {
      create: async () => {
        throw new Error('unused');
      },
      get: () => null,
      abort: async () => ({ runId: 'r1', aborted: true, status: 'aborted' }),
      listPermissions: () => [],
      resolvePermission: () => {
        throw new Error('unused');
      },
      getRuntimeSummary: () => ({
        activeRuns: 0,
        globalMaxParallel: 4,
        perAdapterActive: {
          'claude-code': 0,
          codex: 0,
          opencode: 0,
          pi: 0,
          antigravity: 0,
        },
        pendingPermissionsCount: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          turns: 0,
        },
      }),
    },
    mcpServer,
    getLatestSeqId: () => eventBus.getLatestSeqId(),
    getActivePlanRunsCount: () => 0,
  })) {
    server.registerRoute(route);
  }

  for (const route of createV4RoutingRoutes({ routingGroups })) {
    server.registerRoute(route);
  }

  for (const route of createV4DiffRoutes({
    diffRevert: {
      getScopedDiff: async () => makeEmptyScopedDiff(workspace.id),
      markDecision: () => {
        throw new Error('unused');
      },
      revertDiff: () => {
        throw new Error('unused');
      },
      undoRevert: () => {
        throw new Error('unused');
      },
      applyWorkspaceChanges: async () => {
        throw new Error('unused');
      },
      discardChannelWorktree: async (channelId: string) => {
        const ch = repos.channels.findById(channelId);
        if (!ch) {
          throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel ${channelId} not found`);
        }
        return {
          discarded: true,
          diff: makeEmptyScopedDiff(workspace.id),
        };
      },
    },
    workspaces: {
      silentGitInit: () => {
        throw new Error('unused');
      },
    },
    worktreeSnapshots: {
      listWorkspaceWorktrees: async () => ({
        workspaceId: workspace.id,
        maxSlots: 6,
        activeCount: 0,
        worktreeInclude: [],
        snapshots: [],
      }),
      restoreWorktreeSnapshot: () => {
        throw new Error('unused');
      },
    },
  })) {
    server.registerRoute(route);
  }

  for (const route of createV4RuntimeRoutes({
    modelProbe: {
      getModels: async () => ({
        probedAt: new Date().toISOString(),
        cached: false,
        engines: [],
        readonlyIntegrations: [],
      }),
    },
    driverRunService: {
      get: () => null,
      getActiveRunsForChannel: () => [],
      steerRun: async () =>
        ({
          steered: false,
          mode: 'none',
          runId: 'r1',
        }) as never,
      abort: async () => ({ runId: 'r1', aborted: true, status: 'aborted' }),
      abortChannelRuns: async () => [],
      waitForRun: async () => {
        throw new Error('unused');
      },
    },
    channelQueue: {
      enqueue: () => ({
        queueItemId: 'q1',
        position: 1,
        queuedCount: 1,
        queuedRunIds: [],
      }),
      clear: () => 0,
      beginSteer: () => {},
      endSteer: async () => false,
      drainNextIfIdle: async () => false,
    },
    groups: groupsStub,
    dagOrchestrator: { abortPlannerChannel: async () => [] },
    workspacesRepo: repos.workspaces,
    channelsRepo: repos.channels,
    messagesRepo: repos.messages,
    rosterAgentsRepo: repos.rosterAgents,
    eventBus,
  })) {
    server.registerRoute(route);
  }

  const addr = await server.start();

  const request = async (
    method: string,
    urlPath: string,
    options?: { token?: string | null; body?: unknown },
  ) => {
    const authHeader =
      options?.token === null
        ? undefined
        : `Bearer ${options?.token !== undefined ? options.token : daemonToken}`;
    const res = await fetch(`${addr.baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const contentType = res.headers.get('content-type') ?? '';
    const payload = contentType.includes('application/json')
      ? ((await res.json()) as unknown)
      : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: payload };
  };

  const close = async () => {
    await server.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    addr,
    daemonToken,
    workspace,
    plannerRole,
    repos,
    eventBus,
    groupsStub,
    mcpServer,
    request,
    close,
  };
}

describe('HTTP, WebSocket & Streamable HTTP MCP Black-Box Protocol Contracts', () => {
  it('binds a team, rejects stale edits and isolates the channel task switch', async () => {
    const h = await createContractHarness();
    try {
      const strong = [{ adapterId: 'codex', model: 'strong' }],
        economy = [{ adapterId: 'pi', model: 'small' }];
      const body = {
        name: '日常开发',
        workspaceId: null,
        expectedRevision: 0,
        expectedVersion: 0,
        lead: strong,
        design: strong,
        review: strong,
        execute: economy,
        test: economy,
      };
      const saved = await h.request('POST', '/api/routing-groups/team', { body });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const { group } = ActiveRoutingGroupResponseSchema.parse(saved.body);
      assert.equal((await h.request('POST', '/api/routing-groups/team', { body })).status, 409);
      const selection = {
        workspaceId: h.workspace.id,
        action: 'override',
        ruleId: 'team_test',
        sources: [{ adapterId: 'pi', model: 'tester' }],
        expectedRevision: 1,
        expectedVersion: 0,
      };
      const selected = await h.request('POST', '/api/routing-groups/selection', {
        body: selection,
      });
      assert.equal(selected.status, 200);
      assert.deepEqual(ActiveRoutingGroupResponseSchema.parse(selected.body).library?.overrides, [
        'team_test',
      ]);
      assert.equal(
        (await h.request('POST', '/api/routing-groups/selection', { body: selection })).status,
        409,
      );
      const ch = h.groupsStub.createChannel(h.workspace.id, { type: 'planner', title: '多任务' });
      const msg = h.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: '订单去重',
      });
      h.repos.routingGroups.tasks.bind(ch.id, msg.id, 1, group, 1);
      const list = await h.request('GET', `/api/channels/${ch.id}/tasks`);
      assert.equal(list.status, 200);
      assert.equal(ChannelTasksResponseSchema.parse(list.body).tasks[0]?.title, '订单去重');
      assert.equal((await h.request('GET', '/api/channels/ch_missing/tasks')).status, 404);
      const change = { action: 'switch', taskId: msg.id, expectedVersion: 1 };
      const switched = await h.request('POST', `/api/channels/${ch.id}/tasks`, { body: change });
      assert.equal(switched.status, 200);
      assert.equal(ChannelTasksResponseSchema.parse(switched.body).tasks[0]?.version, 2);
      assert.equal(
        (await h.request('POST', `/api/channels/${ch.id}/tasks`, { body: change })).status,
        409,
      );
    } finally {
      await h.close();
    }
  });
  it('validates 2xx schemas and 4xx rejections on core health, events cursor, and runtime status endpoints', async () => {
    const h = await createContractHarness();
    try {
      const unauthHealth = await h.request('GET', '/api/health', { token: null });
      assert.equal(unauthHealth.status, 401);
      ApiErrorResponseSchema.parse(unauthHealth.body);

      const okHealth = await h.request('GET', '/api/health');
      assert.equal(okHealth.status, 200);
      HealthResponseSchema.parse(okHealth.body);

      const unauthEvents = await h.request('GET', '/api/events', { token: null });
      assert.equal(unauthEvents.status, 401);
      ApiErrorResponseSchema.parse(unauthEvents.body);

      const badEventsQuery = await h.request('GET', '/api/events?after_seq=-1');
      assert.equal(badEventsQuery.status, 400);
      ApiErrorResponseSchema.parse(badEventsQuery.body);

      const okEvents = await h.request('GET', '/api/events?after_seq=0&limit=10');
      assert.equal(okEvents.status, 200);
      const parsedEvents = EventsPageResponseSchema.parse(okEvents.body);
      assert.equal(Array.isArray(parsedEvents.events), true);

      const unauthRuntime = await h.request('GET', '/api/runtime/status', { token: null });
      assert.equal(unauthRuntime.status, 401);
      ApiErrorResponseSchema.parse(unauthRuntime.body);

      const okRuntime = await h.request('GET', '/api/runtime/status');
      assert.equal(okRuntime.status, 200);
      RuntimeStatusResponseSchema.parse(okRuntime.body);
    } finally {
      await h.close();
    }
  });

  it('validates 2xx schemas and 4xx auth/validation rejections across all 8 /api/routing-groups/* endpoints', async () => {
    const h = await createContractHarness();
    try {
      const unauthChecks: ReadonlyArray<readonly [string, string, unknown?]> = [
        ['GET', '/api/routing-groups/active'],
        ['PUT', '/api/routing-groups/active', {}],
        ['POST', '/api/routing-groups/compile-nl', {}],
        ['POST', '/api/routing-groups/apply-compiled', {}],
        ['POST', '/api/routing-groups/dry-run', {}],
        ['GET', '/api/routing-groups/rg_1/revisions'],
        ['POST', '/api/routing-groups/rg_1/rollback', {}],
        ['POST', '/api/routing-groups/apply-recommended-team', {}],
      ];
      for (const [method, urlPath, body] of unauthChecks) {
        const res = await h.request(method, urlPath, { token: null, body });
        assert.equal(res.status, 401, `${method} ${urlPath} must return 401 without bearer token`);
        ApiErrorResponseSchema.parse(res.body);
      }

      assert.equal((await h.request('GET', '/api/routing-groups/active?workspaceId=')).status, 400);
      assert.equal(
        (await h.request('PUT', '/api/routing-groups/active', { body: {} })).status,
        400,
      );
      assert.equal(
        (await h.request('POST', '/api/routing-groups/compile-nl', { body: { instruction: '' } }))
          .status,
        400,
      );
      assert.equal(
        (await h.request('POST', '/api/routing-groups/apply-compiled', { body: {} })).status,
        400,
      );
      assert.equal(
        (await h.request('POST', '/api/routing-groups/dry-run', { body: { prompt: '' } })).status,
        400,
      );
      assert.equal(
        (
          await h.request('POST', '/api/routing-groups/dry-run', {
            body: { prompt: '修复文档', draftGroup: { mainPlannerRoleId: '' } },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await h.request('POST', '/api/routing-groups/rg_missing/rollback', {
            body: { targetRevision: 0 },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await h.request('POST', '/api/routing-groups/apply-recommended-team', {
            body: { workspaceId: '' },
          })
        ).status,
        400,
      );

      const activeRes = await h.request('GET', '/api/routing-groups/active');
      assert.equal(activeRes.status, 200);
      ActiveRoutingGroupResponseSchema.parse(activeRes.body);

      const compileRes = await h.request('POST', '/api/routing-groups/compile-nl', {
        body: { instruction: '前端页面交给 antigravity，简单修改交给 pi' },
      });
      assert.equal(compileRes.status, 200);
      const preview = RoutingCompilationPreviewSchema.parse(compileRes.body);

      const applyRes = await h.request('POST', '/api/routing-groups/apply-compiled', {
        body: {
          summary: 'Contract test apply',
          proposedName: '契约验证路由组',
          proposedNote: preview.proposedNote,
          proposedMainPlannerRoleId: preview.proposedMainPlannerRoleId,
          proposedCandidateRolePoolIds: preview.proposedCandidateRolePoolIds,
          proposedRolesToCreate: preview.proposedRolesToCreate,
          proposedRules: preview.proposedRules,
        },
      });
      assert.equal(applyRes.status, 200);
      const applied = ApplyCompiledRoutingResponseSchema.parse(applyRes.body);

      const dryRes = await h.request('POST', '/api/routing-groups/dry-run', {
        body: { prompt: '修复登录按钮文案' },
      });
      assert.equal(dryRes.status, 200);
      DryRunRoutingResponseSchema.parse(dryRes.body);

      const dryDraftRes = await h.request('POST', '/api/routing-groups/dry-run', {
        body: {
          prompt: '修复登录按钮文案',
          draftGroup: {
            mainPlannerRoleId: h.plannerRole.id,
            candidateRolePoolIds: applied.group.candidateRolePoolIds,
            rules: applied.group.rules,
          },
        },
      });
      assert.equal(dryDraftRes.status, 200);
      DryRunRoutingResponseSchema.parse(dryDraftRes.body);

      const putRes = await h.request('PUT', '/api/routing-groups/active', {
        body: {
          name: '更新路由组',
          note: 'updated',
          mainPlannerRoleId: h.plannerRole.id,
          candidateRolePoolIds: applied.group.candidateRolePoolIds,
          rules: applied.group.rules,
          summary: 'revision 2',
        },
      });
      assert.equal(putRes.status, 200);
      ActiveRoutingGroupResponseSchema.parse(putRes.body);

      const revRes = await h.request('GET', `/api/routing-groups/${applied.group.id}/revisions`);
      assert.equal(revRes.status, 200);
      ListRoutingGroupRevisionsResponseSchema.parse(revRes.body);

      const rbRes = await h.request('POST', `/api/routing-groups/${applied.group.id}/rollback`, {
        body: { targetRevision: 1 },
      });
      assert.equal(rbRes.status, 200);
      RollbackRoutingGroupResponseSchema.parse(rbRes.body);

      const recRes = await h.request('POST', '/api/routing-groups/apply-recommended-team', {
        body: {},
      });
      assert.equal(recRes.status, 200);
      ApplyRecommendedTeamResponseSchema.parse(recRes.body);
    } finally {
      await h.close();
    }
  });

  it('validates 2xx and 4xx contracts for channel attachments, requirement cards, worktree discard, and sentinel RFC routes', async () => {
    const h = await createContractHarness();
    try {
      const roomChannel = h.groupsStub.createChannel(h.workspace.id, {
        type: 'group',
        title: '架构圆桌',
      });
      const roomId = roomChannel.id;
      h.groupsStub.addMember(roomId, { rosterAgentId: h.plannerRole.id });
      await h.groupsStub.postMessage(roomId, {
        content: '我们需要统一契约快照门禁并检查所有 HTTP 路由覆盖。',
      });

      const uploadRes = await h.request('POST', `/api/channels/${roomId}/attachments`, {
        body: {
          name: 'pixel.png',
          mimeType: 'image/png',
          dataBase64: TINY_PNG_BASE64,
        },
      });
      assert.equal(uploadRes.status, 201);
      const uploaded = UploadChannelAttachmentResponseSchema.parse(uploadRes.body);

      const unauthGetAtt = await h.request(
        'GET',
        `/api/channels/${roomId}/attachments/${uploaded.attachment.id}`,
        { token: null },
      );
      assert.equal(unauthGetAtt.status, 401);

      const okGetAtt = await h.request(
        'GET',
        `/api/channels/${roomId}/attachments/${uploaded.attachment.id}`,
      );
      assert.equal(okGetAtt.status, 200);
      assert.equal(Buffer.isBuffer(okGetAtt.body), true);
      assert.equal((okGetAtt.body as Buffer).equals(Buffer.from(TINY_PNG_BASE64, 'base64')), true);

      assert.equal(
        (await h.request('GET', `/api/channels/${roomId}/requirement-cards`, { token: null }))
          .status,
        401,
      );
      assert.equal(
        (
          await h.request('POST', `/api/channels/${roomId}/requirement-cards`, {
            body: { mode: 'invalid_mode' },
          })
        ).status,
        400,
      );
      assert.equal(
        (await h.request('POST', '/api/requirement-cards/rc_nonexistent/handoff', { body: {} }))
          .status,
        404,
      );

      const createCardRes = await h.request('POST', `/api/channels/${roomId}/requirement-cards`, {
        body: {},
      });
      assert.equal(createCardRes.status, 201);
      const createdCard = RequirementCardResponseSchema.parse(createCardRes.body);

      const listCardsRes = await h.request('GET', `/api/channels/${roomId}/requirement-cards`);
      assert.equal(listCardsRes.status, 200);
      ListRequirementCardsResponseSchema.parse(listCardsRes.body);

      const handoffRes = await h.request(
        'POST',
        `/api/requirement-cards/${createdCard.card.id}/handoff`,
        { body: {} },
      );
      assert.equal(handoffRes.status, 200);
      HandoffRequirementCardResponseSchema.parse(handoffRes.body);

      const missingDiscard = await h.request('POST', '/api/channels/ch_missing/worktree/discard');
      assert.equal(missingDiscard.status, 404);
      ApiErrorResponseSchema.parse(missingDiscard.body);

      const okDiscard = await h.request('POST', `/api/channels/${roomId}/worktree/discard`);
      assert.equal(okDiscard.status, 200);
      DiscardChannelWorktreeResponseSchema.parse(okDiscard.body);

      const rfcSynth = await h.request('POST', `/api/channels/${roomId}/rfc-synthesize`, {
        body: {},
      });
      assert.equal(rfcSynth.status, 404);
      assert.equal(ApiErrorResponseSchema.parse(rfcSynth.body).code, 'FEATURE_NOT_IMPLEMENTED');

      const fromRfc = await h.request('POST', '/api/plans/from-rfc', { body: {} });
      assert.equal(fromRfc.status, 404);
      assert.equal(ApiErrorResponseSchema.parse(fromRfc.body).code, 'FEATURE_NOT_IMPLEMENTED');
    } finally {
      await h.close();
    }
  });

  it('validates WebSocket /ws first-frame auth, 1008 rejection, and cursor event replay contracts', async () => {
    const h = await createContractHarness();
    try {
      h.eventBus.publish({
        event_type: 'system.notice',
        workspace_id: h.workspace.id,
        payload: {
          code: 'CONTRACT_PROBE',
          message: 'cursor replay verification',
        },
      });

      const rejectedCloseCode = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(`${h.addr.wsUrl}?after_seq=0`, {
          headers: { Origin: h.addr.baseUrl },
        });
        badWs.once('open', () => {
          badWs.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }));
        });
        badWs.once('close', (code) => resolve(code));
        badWs.once('error', reject);
      });
      assert.equal(rejectedCloseCode, 1008);

      const receivedFrames = await new Promise<Array<{ type: string }>>((resolve, reject) => {
        const frames: Array<{ type: string }> = [];
        const ws = new WebSocket(`${h.addr.wsUrl}?after_seq=0`, {
          headers: { Origin: h.addr.baseUrl },
        });
        ws.once('open', () => {
          const authFrame = WsClientAuthFrameSchema.parse({
            type: 'auth',
            token: h.daemonToken,
          });
          ws.send(JSON.stringify(authFrame));
        });
        ws.on('message', (raw) => {
          const parsed = WsServerFrameSchema.parse(JSON.parse(String(raw)));
          frames.push(parsed);
          if (frames.some((f) => f.type === 'replay_complete')) {
            ws.close(1000);
            resolve(frames);
          }
        });
        ws.once('error', reject);
      });

      assert.equal(receivedFrames[0]?.type, 'authenticated');
      assert.equal(
        receivedFrames.some((f) => f.type === 'event'),
        true,
      );
      assert.equal(
        receivedFrames.some((f) => f.type === 'replay_complete'),
        true,
      );
    } finally {
      await h.close();
    }
  });

  it('validates Streamable HTTP /mcp session-token privilege separation (401/403) and Planner/Executor tool contracts', async () => {
    const h = await createContractHarness();
    try {
      const noTokenRes = await h.request('POST', '/mcp', {
        token: null,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.equal(noTokenRes.status, 401);

      const masterTokenRes = await h.request('POST', '/mcp', {
        token: h.daemonToken,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.equal(masterTokenRes.status, 403);

      const plannerSessionToken = crypto.randomBytes(32).toString('hex');
      h.mcpServer.registerSession({
        sessionId: 'sess_planner_contract',
        runId: 'run_planner_contract',
        adapterId: 'codex',
        token: plannerSessionToken,
        mcpSessionRole: 'planner',
      });

      const plannerTransport = new StreamableHTTPClientTransport(new URL(`${h.addr.baseUrl}/mcp`), {
        requestInit: {
          headers: { Authorization: `Bearer ${plannerSessionToken}` },
        },
      });
      const plannerClient = new Client({ name: 'contract-probe', version: '0.1.0' });
      await plannerClient.connect(plannerTransport);
      try {
        const listed = await plannerClient.listTools();
        const names = new Set(listed.tools.map((t) => t.name));
        for (const toolName of PLANNER_MCP_TOOL_NAMES) {
          assert.equal(names.has(toolName), true, `Planner MCP must expose ${toolName}`);
        }
        assert.equal(names.has(PERMISSION_MCP_TOOL_NAME), true);

        const callRes = await plannerClient.callTool({
          name: 'list_roster_agents',
          arguments: {},
        });
        ListRosterAgentsOutputSchema.parse(callRes.structuredContent);
      } finally {
        await plannerClient.close();
      }
    } finally {
      await h.close();
    }
  });
});
