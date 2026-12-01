import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  MemoryMarkdownSchema,
  SAFE_SKILL_NAME_REGEX,
  SafeSkillNameSchema,
} from '../domain/primitives.js';
import { PermissionRequestSchema } from '../domain/permissions.js';
import {
  AbortDriverRunResponseSchema,
  AddChannelMemberRequestSchema,
  AgentMemoResponseSchema,
  ApiErrorResponseSchema,
  ApprovePlanRequestSchema,
  ApprovePlanResponseSchema,
  CancelPlanRequestSchema,
  CancelPlanResponseSchema,
  ChannelMemberResponseSchema,
  ChannelResponseSchema,
  ContinueGroupRoomRequestSchema,
  ContinueGroupRoomResponseSchema,
  ContinueSubtaskRequestSchema,
  CreateChannelMemberInputSchema,
  CreateChannelRequestSchema,
  CreateDriverRunRequestSchema,
  CreateDriverRunResponseSchema,
  CreateGroupRoomRequestSchema,
  CreatePlannerChannelRequestSchema,
  CreatePlanPrRequestSchema,
  CreatePlanPrResponseSchema,
  CreateRosterAgentRequestSchema,
  CreateSkillRequestSchema,
  CreateWorkspaceRequestSchema,
  DaemonInfoSchema,
  DaemonListeningBannerSchema,
  DaemonStatusResponseSchema,
  DeleteChannelResponseSchema,
  DeleteRosterAgentResponseSchema,
  DeleteSkillResponseSchema,
  DeleteWorkspaceResponseSchema,
  DIFF_FILE_STATUSES,
  DiffFileStatSchema,
  DiffFileStatusSchema,
  DiscoveredLocalSkillSchema,
  DoctorScanRequestSchema,
  DriverRunDetailResponseSchema,
  EventsPageResponseSchema,
  EventsQuerySchema,
  ExtractRequirementCardRequestSchema,
  GetPlanDiffQuerySchema,
  GetSubtaskDiffQuerySchema,
  GetSubtaskLogsQuerySchema,
  GroupRoomDetailResponseSchema,
  HandoffRequirementCardRequestSchema,
  HandoffRequirementCardResponseSchema,
  HealthResponseSchema,
  ImportLocalSkillItemSchema,
  ImportLocalSkillsRequestSchema,
  ImportLocalSkillsResponseSchema,
  InitPresetsRequestSchema,
  InitPresetsResponseSchema,
  ListChannelMembersResponseSchema,
  ListChannelMessagesQuerySchema,
  ListChannelMessagesResponseSchema,
  ListChannelsQuerySchema,
  ListChannelsResponseSchema,
  ListPermissionsQuerySchema,
  ListPermissionsResponseSchema,
  ListPlansQuerySchema,
  ListPlansResponseSchema,
  ListRequirementCardsResponseSchema,
  ListRoomTemplatesResponseSchema,
  ListRosterAgentsQuerySchema,
  ListRosterAgentsResponseSchema,
  ListSkillsResponseSchema,
  ListWorkspacesResponseSchema,
  MAX_CHANNEL_MESSAGES_LIMIT,
  MAX_SUBTASK_LOGS_TAIL_LINES,
  MERGE_STRATEGIES,
  MergePlanRequestSchema,
  MergePlanResponseSchema,
  MergeStrategySchema,
  PauseGroupRoomResponseSchema,
  PausePlanRequestSchema,
  PauseSubtaskRequestSchema,
  permissionDecisionToStatus,
  PermissionRequestRecordSchema,
  PlanDetailResponseSchema,
  PlanDiffResponseSchema,
  PlanStateMutationResponseSchema,
  PostChannelMessageRequestSchema,
  PostChannelMessageResponseSchema,
  PostDirectorInstructionRequestSchema,
  PostDirectorInstructionResponseSchema,
  ReassignSubtaskRequestSchema,
  RemoveChannelMemberResponseSchema,
  RequirementCardResponseSchema,
  ResolvePermissionRequestSchema,
  ResolvePermissionResponseSchema,
  ResumePlanRequestSchema,
  RoomTemplateRoleSlotSchema,
  RoomTemplateSchema,
  RosterAgentResponseSchema,
  ScanLocalSkillsRequestSchema,
  ScanLocalSkillsResponseSchema,
  SkillDetailResponseSchema,
  SkillDetailSchema,
  SkillResponseSchema,
  SkillTemplateFileSchema,
  SUBTASK_LOG_STREAMS,
  SubtaskLogEntrySchema,
  SubtaskLogsResponseSchema,
  SubtaskLogStreamSchema,
  SubtaskMutationResponseSchema,
  SyncWorkspaceMemoryRequestSchema,
  SyncWorkspaceMemoryResponseSchema,
  toPermissionRequestRecord,
  UpdateAgentMemoRequestSchema,
  UpdateChannelMemberRequestSchema,
  UpdateGroupRoomRequestSchema,
  UpdateRequirementCardRequestSchema,
  UpdateRosterAgentRequestSchema,
  UpdateSkillRequestSchema,
  UpdateWorkspaceMemoryRequestSchema,
  UpdateWorkspaceRequestSchema,
  WORKSPACE_MEMORY_SYNC_DIRECTIONS,
  WorkspaceMemoryResponseSchema,
  WorkspaceMemorySyncDirectionSchema,
  WorkspaceResponseSchema,
} from './index.js';

const NOW = '2026-11-26T09:00:00.000Z';

describe('Daemon, Health, Events & Driver Run REST DTO contracts', () => {
  it('validates DaemonInfo, DaemonListeningBanner, DaemonStatusResponse, HealthResponse & DoctorScanRequest', () => {
    const info = DaemonInfoSchema.parse({
      pid: 4321,
      host: '127.0.0.1',
      port: 39100,
      startedAt: NOW,
      version: '0.1.0',
    });
    assert.equal(info.port, 39100);
    assert.equal(DaemonInfoSchema.safeParse({ ...info, port: 0 }).success, false);
    assert.equal(DaemonInfoSchema.safeParse({ ...info, port: 70000 }).success, false);

    const banner = DaemonListeningBannerSchema.parse({
      status: 'listening',
      host: '127.0.0.1',
      port: 39100,
      pid: 4321,
      stateDir: '/state',
    });
    assert.equal(banner.status, 'listening');

    const stoppedStatus = DaemonStatusResponseSchema.parse({
      running: false,
      stateDir: '/state',
      pid: null,
      host: null,
      port: null,
      startedAt: null,
      version: null,
    });
    assert.equal(stoppedStatus.running, false);

    const health = HealthResponseSchema.parse({
      ok: true,
      pid: 4321,
      version: '0.1.0',
      uptimeMs: 0,
      sqliteWal: true,
      supervisorBackend: 'systemd',
      latestSeqId: 0,
    });
    assert.equal(health.ok, true);
    assert.equal(
      HealthResponseSchema.parse({ ...health, latestSeqId: Number.MAX_SAFE_INTEGER }).latestSeqId,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(
      HealthResponseSchema.safeParse({ ...health, latestSeqId: 2 ** 53 }).success,
      false,
    );
    assert.equal(HealthResponseSchema.safeParse({ ...health, pid: 2 ** 53 }).success, false);

    assert.equal(DoctorScanRequestSchema.parse(undefined), undefined);
    assert.deepEqual(DoctorScanRequestSchema.parse({ includeQuota: true, timeoutMs: 5000 }), {
      includeQuota: true,
      timeoutMs: 5000,
    });
  });

  it('validates EventsQuerySchema string/number coercion and boundary rejections', () => {
    assert.deepEqual(EventsQuerySchema.parse({}), { after_seq: 0, limit: 500 });
    assert.deepEqual(EventsQuerySchema.parse({ after_seq: '42', limit: '100' }), {
      after_seq: 42,
      limit: 100,
    });
    assert.deepEqual(
      EventsQuerySchema.parse({ after_seq: String(Number.MAX_SAFE_INTEGER), limit: 5000 }),
      {
        after_seq: Number.MAX_SAFE_INTEGER,
        limit: 5000,
      },
    );

    for (const badQuery of [
      { after_seq: '' },
      { after_seq: '-1' },
      { after_seq: '1.5' },
      { after_seq: 'abc' },
      { after_seq: 2 ** 53 },
      { after_seq: '9007199254740992' },
      { limit: '0' },
      { limit: 0 },
      { limit: '5001' },
      { limit: 5001 },
    ]) {
      assert.equal(
        EventsQuerySchema.safeParse(badQuery).success,
        false,
        `Expected EventsQuerySchema to reject: ${JSON.stringify(badQuery)}`,
      );
    }

    const page = EventsPageResponseSchema.parse({ events: [], latestSeqId: 0 });
    assert.equal(page.latestSeqId, 0);
    assert.equal(
      EventsPageResponseSchema.parse({ events: [], latestSeqId: Number.MAX_SAFE_INTEGER })
        .latestSeqId,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(
      EventsPageResponseSchema.safeParse({ events: [], latestSeqId: 2 ** 53 }).success,
      false,
    );
  });

  it('validates CreateDriverRunRequest/Response, DriverRunDetailResponse & AbortDriverRunResponse', () => {
    const createReq = CreateDriverRunRequestSchema.parse({
      adapterId: 'codex',
      prompt: 'Inspect repository structure',
      cwd: '/repo',
      sessionId: 'ses_run_1',
      resumeNativeSessionId: 'thr_prev_1',
      trustMode: 'sandbox_smart',
      readOnly: true,
      workspaceBound: true,
      allowPaths: ['packages/shared/'],
      model: 'gpt-5-codex',
      timeoutMs: 60_000,
    });
    assert.deepEqual(createReq.allowPaths, ['packages/shared']);

    // Adversarial CreateDriverRunRequest rejections
    for (const badReq of [
      { adapterId: 'codex', prompt: '   ' },
      { adapterId: 'codex', prompt: 'ok', cwd: '   ' },
      { adapterId: 'codex', prompt: 'ok', model: '   ' },
      { adapterId: 'codex', prompt: 'ok', sessionId: '../bad' },
      { adapterId: 'codex', prompt: 'ok', resumeNativeSessionId: '--flag' },
      { adapterId: 'codex', prompt: 'ok', allowPaths: ['.git/hooks'] },
      { adapterId: 'codex', prompt: 'ok', allowPaths: ['.GIT/hooks'] },
      { adapterId: 'codex', prompt: 'ok', timeoutMs: 2 ** 53 },
    ]) {
      assert.equal(CreateDriverRunRequestSchema.safeParse(badReq).success, false);
    }

    assert.equal(
      CreateDriverRunResponseSchema.parse({
        runId: 'run_1',
        sessionId: 'ses_run_1',
        adapterId: 'codex',
        status: 'starting',
      }).status,
      'starting',
    );

    const detail = DriverRunDetailResponseSchema.parse({
      runId: 'run_1',
      sessionId: 'ses_run_1',
      adapterId: 'codex',
      status: 'completed',
      nativeSessionId: 'thr_1',
      processRunId: 'prun_1',
      logPath: '/state/logs/prun_1/agent.jsonl',
      stderrPath: '/state/logs/prun_1/stderr.log',
      events: [
        {
          runId: 'run_1',
          sessionId: 'ses_run_1',
          timestamp: NOW,
          type: 'turn_completed',
          nativeSessionId: 'thr_1',
        },
      ],
      startedAt: NOW,
      finishedAt: NOW,
      error: null,
    });
    assert.equal(detail.events.length, 1);

    assert.equal(
      AbortDriverRunResponseSchema.parse({
        runId: 'run_1',
        aborted: true,
        status: 'aborted',
      }).aborted,
      true,
    );
  });

  it('validates Permissions REST DTOs, permissionDecisionToStatus, toPermissionRequestRecord & ApiErrorResponse', () => {
    assert.equal(permissionDecisionToStatus('allow_once'), 'approved');
    assert.equal(permissionDecisionToStatus('allow_session'), 'approved');
    assert.equal(permissionDecisionToStatus('deny'), 'denied');

    const entity = PermissionRequestSchema.parse({
      id: 'req_99',
      runId: 'run_1',
      sessionId: 'ses_1',
      processRunId: 'prun_1',
      workspaceId: null,
      channelId: null,
      subtaskId: null,
      agentId: null,
      adapterId: 'claude-code',
      toolName: 'Edit',
      category: 'edit',
      description: 'Modify README.md',
      targetPaths: ['README.md'],
      command: null,
      status: 'pending',
      createdAt: NOW,
    });

    const dto = toPermissionRequestRecord(entity);
    const listResp = ListPermissionsResponseSchema.parse({ requests: [dto] });
    assert.equal(listResp.requests[0]?.requestId, 'req_99');

    // PermissionRequestRecordSchema enforces exact (status, decision, resolvedAt) consistency
    const validRecordStates = [
      { status: 'pending', decision: null, resolvedAt: null },
      { status: 'approved', decision: 'allow_once', resolvedAt: NOW },
      { status: 'approved', decision: 'allow_session', resolvedAt: NOW },
      { status: 'denied', decision: 'deny', resolvedAt: NOW },
      { status: 'expired', decision: null, resolvedAt: NOW },
    ] as const;
    for (const state of validRecordStates) {
      assert.equal(
        PermissionRequestRecordSchema.safeParse({ ...dto, ...state }).success,
        true,
        `Expected valid PermissionRequestRecord state: ${JSON.stringify(state)}`,
      );
    }

    const invalidRecordStates = [
      { status: 'pending', decision: 'deny', resolvedAt: null },
      { status: 'pending', decision: null, resolvedAt: NOW },
      { status: 'approved', decision: 'deny', resolvedAt: NOW },
      { status: 'approved', decision: 'allow_once', resolvedAt: null },
      { status: 'denied', decision: 'allow_once', resolvedAt: NOW },
      { status: 'denied', decision: 'deny', resolvedAt: null },
      { status: 'expired', decision: 'deny', resolvedAt: NOW },
      { status: 'expired', decision: null, resolvedAt: null },
    ] as const;
    for (const state of invalidRecordStates) {
      assert.equal(
        PermissionRequestRecordSchema.safeParse({ ...dto, ...state }).success,
        false,
        `Expected invalid PermissionRequestRecord state to fail: ${JSON.stringify(state)}`,
      );
    }

    assert.equal(
      ListPermissionsQuerySchema.parse({ status: 'pending', sessionId: 'ses_1' }).status,
      'pending',
    );

    const resolveReq = ResolvePermissionRequestSchema.parse({
      decision: 'allow_once',
      reason: 'User approved',
    });
    const resolveResp = ResolvePermissionResponseSchema.parse({
      requestId: 'req_99',
      decision: resolveReq.decision,
      status: permissionDecisionToStatus(resolveReq.decision),
    });
    assert.equal(resolveResp.status, 'approved');
    assert.equal(
      ResolvePermissionResponseSchema.parse({
        requestId: 'req_99',
        decision: 'deny',
        status: 'denied',
      }).status,
      'denied',
    );

    // ResolvePermissionResponseSchema rejects contradictory (decision, status) pairs
    for (const badResolve of [
      { requestId: 'req_99', decision: 'deny', status: 'approved' },
      { requestId: 'req_99', decision: 'allow_once', status: 'denied' },
      { requestId: 'req_99', decision: 'allow_session', status: 'pending' },
      { requestId: 'req_99', decision: 'deny', status: 'expired' },
    ]) {
      assert.equal(
        ResolvePermissionResponseSchema.safeParse(badResolve).success,
        false,
        `Expected ResolvePermissionResponseSchema to reject: ${JSON.stringify(badResolve)}`,
      );
    }

    const errResp = ApiErrorResponseSchema.parse({
      code: 'FORBIDDEN',
      message: 'Origin not allowed',
      error: 'Forbidden',
    });
    assert.equal(errResp.code, 'FORBIDDEN');
  });
});

describe('W2-M3 Primitives, Workspaces, Roster, Skills, Presets & DriverRun Enrichment DTOs', () => {
  it('validates SafeSkillNameSchema, getUtf8ByteLength, and 1 MiB MemoryMarkdownSchema boundary', () => {
    assert.equal(MAX_MEMORY_MARKDOWN_BYTES, 1024 * 1024);
    assert.match('code-review_v1.0', SAFE_SKILL_NAME_REGEX);
    assert.equal(SafeSkillNameSchema.parse('grilling'), 'grilling');
    assert.equal(SafeSkillNameSchema.parse('a'.repeat(128)), 'a'.repeat(128));

    for (const badName of ['', '   ', '.leading', '-leading', 'a..b', '..', 'a/b', 'a\\b', 'a'.repeat(129)]) {
      assert.equal(
        SafeSkillNameSchema.safeParse(badName).success,
        false,
        `Expected SafeSkillNameSchema to reject: ${JSON.stringify(badName)}`,
      );
    }

    assert.equal(getUtf8ByteLength(''), 0);
    assert.equal(getUtf8ByteLength('abc'), 3);
    assert.equal(getUtf8ByteLength('é'), 2);
    assert.equal(getUtf8ByteLength('中文'), 6);
    assert.equal(getUtf8ByteLength('🚀'), 4);
    assert.equal(getUtf8ByteLength('\uD800'), 3); // lone high surrogate -> U+FFFD (3 bytes)
    assert.equal(getUtf8ByteLength('\uDC00'), 3); // lone low surrogate -> U+FFFD (3 bytes)

    const exactAscii = 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES);
    assert.equal(MemoryMarkdownSchema.safeParse(exactAscii).success, true);
    assert.equal(MemoryMarkdownSchema.safeParse(`${exactAscii}b`).success, false);

    // Multi-byte UTF-8 boundary: 262,144 * 4-byte emoji = 1,048,576 bytes exact; +1 byte rejects
    const exactEmoji = '🚀'.repeat(MAX_MEMORY_MARKDOWN_BYTES / 4);
    assert.equal(getUtf8ByteLength(exactEmoji), MAX_MEMORY_MARKDOWN_BYTES);
    assert.equal(MemoryMarkdownSchema.safeParse(exactEmoji).success, true);
    assert.equal(MemoryMarkdownSchema.safeParse(`${exactEmoji}a`).success, false);

    // 3-byte CJK exceeding 1 MiB even though string.length < 1 MiB
    const overCjk = '中'.repeat(Math.floor(MAX_MEMORY_MARKDOWN_BYTES / 3) + 1);
    assert.ok(overCjk.length < MAX_MEMORY_MARKDOWN_BYTES);
    assert.equal(MemoryMarkdownSchema.safeParse(overCjk).success, false);
  });

  it('validates Workspace CRUD, WorkspaceMemory & Repo-Doc Sync DTOs including repo-less constraints', () => {
    const repoBound = CreateWorkspaceRequestSchema.parse({
      name: 'Agent Delegate',
      repoPath: '/repos/agent-delegate',
      defaultBranch: 'main',
      worktreeInitHook: 'pnpm install --frozen-lockfile',
      linkedRepoDocPaths: ['SPEC.md/'],
    });
    assert.equal(repoBound.defaultTrustMode, 'sandbox_smart');
    assert.deepEqual(repoBound.linkedRepoDocPaths, ['SPEC.md']);

    const repoLess = CreateWorkspaceRequestSchema.parse({ name: 'Brainstorm Space' });
    assert.equal(repoLess.repoPath, undefined);
    assert.deepEqual(repoLess.linkedRepoDocPaths, []);

    const repoLessNull = CreateWorkspaceRequestSchema.parse({
      name: 'Brainstorm Space 2',
      repoPath: null,
      defaultBranch: null,
      worktreeInitHook: null,
      linkedRepoDocPaths: [],
    });
    assert.equal(repoLessNull.repoPath, null);

    // Repo-less rejections
    for (const badWs of [
      { name: 'Bad 1', defaultBranch: 'main' },
      { name: 'Bad 2', repoPath: null, defaultBranch: 'main' },
      { name: 'Bad 3', repoPath: null, worktreeInitHook: 'echo hi' },
      { name: 'Bad 4', repoPath: null, linkedRepoDocPaths: ['README.md'] },
      { name: '   ' },
    ]) {
      assert.equal(
        CreateWorkspaceRequestSchema.safeParse(badWs).success,
        false,
        `Expected CreateWorkspaceRequestSchema to reject: ${JSON.stringify(badWs)}`,
      );
    }

    assert.equal(UpdateWorkspaceRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateWorkspaceRequestSchema.safeParse({ name: undefined }).success, false);
    assert.equal(UpdateWorkspaceRequestSchema.parse({ name: 'Renamed' }).name, 'Renamed');

    const workspace = {
      id: 'ws_1',
      name: 'Agent Delegate',
      repoPath: '/repos/agent-delegate',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart' as const,
      worktreeInitHook: null,
      memoryPath: '/state/memories/workspaces/ws_1.md',
      linkedRepoDocPaths: ['CLAUDE.md'],
      createdAt: NOW,
      updatedAt: NOW,
    };
    assert.equal(WorkspaceResponseSchema.parse({ workspace }).workspace.id, 'ws_1');
    assert.equal(ListWorkspacesResponseSchema.parse({ workspaces: [workspace] }).workspaces.length, 1);
    assert.equal(DeleteWorkspaceResponseSchema.parse({ id: 'ws_1', deleted: true }).deleted, true);

    const memory = {
      workspaceId: 'ws_1',
      filePath: '/state/memories/workspaces/ws_1.md',
      contentMarkdown: '# Conventions',
      syncedRepoDocPath: 'CLAUDE.md',
      updatedAt: NOW,
    };
    assert.equal(WorkspaceMemoryResponseSchema.parse({ memory }).memory.workspaceId, 'ws_1');
    assert.equal(
      UpdateWorkspaceMemoryRequestSchema.parse({
        contentMarkdown: '# Updated',
        syncedRepoDocPath: null,
      }).syncedRepoDocPath,
      null,
    );
    assert.equal(
      UpdateWorkspaceMemoryRequestSchema.safeParse({
        contentMarkdown: 'x'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1),
      }).success,
      false,
    );

    assert.deepEqual(WORKSPACE_MEMORY_SYNC_DIRECTIONS, ['from_repo', 'to_repo']);
    assert.equal(WorkspaceMemorySyncDirectionSchema.parse('from_repo'), 'from_repo');
    const syncReq = SyncWorkspaceMemoryRequestSchema.parse({
      direction: 'to_repo',
      repoDocPath: 'docs/CONTEXT.md/',
    });
    assert.equal(syncReq.linkPath, true);
    assert.equal(syncReq.repoDocPath, 'docs/CONTEXT.md');
    assert.equal(
      SyncWorkspaceMemoryResponseSchema.parse({
        memory,
        workspace,
        direction: 'from_repo',
        repoDocPath: 'CLAUDE.md',
      }).direction,
      'from_repo',
    );
  });

  it('validates RosterAgent, AgentMemo, Skills, Local Scan/Import, RoomTemplate & Presets DTOs', () => {
    const createAgent = CreateRosterAgentRequestSchema.parse({
      displayName: 'Backend Executor',
      adapterId: 'codex',
      skillIds: ['skill_tdd'],
      mcpRefs: [{ id: 'github', transport: 'streamable_http', url: 'https://example.com/mcp' }],
    });
    assert.equal(createAgent.defaultTrustMode, 'sandbox_smart');
    assert.equal(createAgent.enabled, true);

    assert.equal(UpdateRosterAgentRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateRosterAgentRequestSchema.parse({ enabled: false }).enabled, false);

    assert.equal(ListRosterAgentsQuerySchema.parse({ enabledOnly: 'true', adapterId: 'pi' }).enabledOnly, true);
    assert.equal(ListRosterAgentsQuerySchema.parse({ enabledOnly: '0' }).enabledOnly, false);
    assert.equal(ListRosterAgentsQuerySchema.safeParse({ enabledOnly: 'yes' }).success, false);

    const agent = {
      id: 'agent_1',
      displayName: 'Backend Executor',
      avatar: null,
      specialtySummary: 'Backend APIs',
      adapterId: 'codex' as const,
      model: 'gpt-5-codex',
      personaPrompt: 'Be precise.',
      skillIds: ['skill_tdd'],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart' as const,
      memoPath: '/state/memories/agents/agent_1.md',
      isBuiltinPreset: true,
      enabled: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    assert.equal(RosterAgentResponseSchema.parse({ agent }).agent.id, 'agent_1');
    assert.equal(ListRosterAgentsResponseSchema.parse({ agents: [agent] }).agents.length, 1);
    assert.equal(DeleteRosterAgentResponseSchema.parse({ id: 'agent_1', deleted: true }).deleted, true);

    const memo = {
      rosterAgentId: 'agent_1',
      filePath: '/state/memories/agents/agent_1.md',
      contentMarkdown: 'Prefers concise diffs.',
      updatedAt: NOW,
    };
    assert.equal(AgentMemoResponseSchema.parse({ memo }).memo.rosterAgentId, 'agent_1');
    assert.equal(UpdateAgentMemoRequestSchema.parse({ contentMarkdown: '' }).contentMarkdown, '');
    assert.equal(
      UpdateAgentMemoRequestSchema.safeParse({
        contentMarkdown: 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1),
      }).success,
      false,
    );

    const tplFile = SkillTemplateFileSchema.parse({
      relativePath: 'templates/checklist.md/',
      content: '- [ ] Verified',
    });
    assert.equal(tplFile.relativePath, 'templates/checklist.md');

    const skill = {
      id: 'skill_tdd',
      name: 'tdd',
      description: 'Test-driven development',
      skillMdPath: '/state/skills/tdd/SKILL.md',
      source: 'builtin' as const,
      originPath: null,
      hasTemplates: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const skillDetail = SkillDetailSchema.parse({
      ...skill,
      contentMarkdown: '# TDD',
      templateFiles: ['templates/checklist.md'],
    });
    assert.equal(SkillDetailResponseSchema.parse({ skill: skillDetail }).skill.contentMarkdown, '# TDD');
    assert.equal(SkillResponseSchema.parse({ skill }).skill.name, 'tdd');
    assert.equal(ListSkillsResponseSchema.parse({ skills: [skill] }).skills.length, 1);
    assert.equal(
      CreateSkillRequestSchema.parse({ name: 'my-skill', contentMarkdown: '# My Skill' }).description,
      '',
    );
    assert.equal(
      CreateSkillRequestSchema.safeParse({ name: '../escape', contentMarkdown: '# Bad' }).success,
      false,
    );
    assert.equal(UpdateSkillRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateSkillRequestSchema.parse({ description: 'Updated' }).description, 'Updated');
    assert.equal(DeleteSkillResponseSchema.parse({ id: 'skill_tdd', deleted: true }).deleted, true);

    assert.equal(ScanLocalSkillsRequestSchema.parse(undefined), undefined);
    const candidate = DiscoveredLocalSkillSchema.parse({
      name: 'tdd',
      safeNameCandidate: 'tdd',
      description: 'TDD skill',
      skillMdPath: '/home/user/.claude/skills/tdd/SKILL.md',
      sourceDir: '/home/user/.claude/skills/tdd',
      rootLabel: '~/.claude/skills',
      hasTemplates: false,
      alreadyImported: true,
      conflictingSkillId: 'skill_tdd',
      valid: true,
      validationError: null,
    });
    assert.equal(
      ScanLocalSkillsResponseSchema.parse({
        rootsScanned: ['/home/user/.claude/skills'],
        candidates: [candidate],
      }).candidates.length,
      1,
    );

    const importItem = ImportLocalSkillItemSchema.parse({
      sourcePath: '/home/user/.claude/skills/tdd',
    });
    assert.equal(importItem.overwrite, false);
    assert.equal(ImportLocalSkillsRequestSchema.safeParse({ items: [] }).success, false);
    assert.equal(
      ImportLocalSkillsRequestSchema.parse({ items: [importItem] }).items.length,
      1,
    );
    assert.equal(ImportLocalSkillsResponseSchema.parse({ imported: [skill] }).imported.length, 1);

    const roleSlot = RoomTemplateRoleSlotSchema.parse({
      roleKey: 'reviewer',
      label: 'Reviewer',
      roleInRoom: 'Code & Spec Reviewer',
      specialtyHint: 'Security and edge-case review',
    });
    const template = RoomTemplateSchema.parse({
      id: 'tpl_review',
      title: 'Tech Proposal Review',
      description: 'Structured architecture review',
      roomMode: 'consensus',
      scenarioPrompt: 'Review the design.',
      maxAutoTurns: 5,
      recommendedRoleSlots: [roleSlot],
    });
    assert.equal(ListRoomTemplatesResponseSchema.parse({ templates: [template] }).templates.length, 1);

    assert.equal(InitPresetsRequestSchema.parse(undefined), undefined);
    assert.equal(InitPresetsRequestSchema.parse({})?.forceRefreshAdapters, false);
    assert.equal(
      InitPresetsResponseSchema.parse({
        initialized: true,
        createdSkillIds: ['skill_tdd'],
        createdAgentIds: ['agent_1'],
        updatedAgentIds: [],
        skippedAgentIds: [],
        skills: [skill],
        agents: [agent],
        roomTemplates: [template],
      }).initialized,
      true,
    );
  });

  it('validates CreateDriverRunRequestSchema backwards compatibility and rosterAgentId / skillIds support', () => {
    // Wave 1 compatible: adapterId + synthetic workspaceId 'ws-test'
    const wave1 = CreateDriverRunRequestSchema.parse({
      adapterId: 'claude-code',
      prompt: 'Run smoke test',
      workspaceId: 'ws-test',
    });
    assert.equal(wave1.adapterId, 'claude-code');
    assert.equal(wave1.workspaceId, 'ws-test');

    // W2-M3: rosterAgentId without adapterId
    const byRoster = CreateDriverRunRequestSchema.parse({
      rosterAgentId: 'preset_backend',
      prompt: 'Implement endpoint',
      skillIds: ['skill_tdd'],
    });
    assert.equal(byRoster.adapterId, undefined);
    assert.equal(byRoster.rosterAgentId, 'preset_backend');
    assert.deepEqual(byRoster.skillIds, ['skill_tdd']);

    // W2-M3: both adapterId and rosterAgentId provided
    const both = CreateDriverRunRequestSchema.parse({
      adapterId: 'codex',
      rosterAgentId: 'preset_backend',
      prompt: 'Override adapter',
    });
    assert.equal(both.adapterId, 'codex');
    assert.equal(both.rosterAgentId, 'preset_backend');

    // Rejects when neither adapterId nor rosterAgentId is provided
    assert.equal(CreateDriverRunRequestSchema.safeParse({ prompt: 'Missing agent/adapter' }).success, false);
    // Rejects invalid rosterAgentId / skillIds
    assert.equal(
      CreateDriverRunRequestSchema.safeParse({ rosterAgentId: '../bad', prompt: 'ok' }).success,
      false,
    );
    assert.equal(
      CreateDriverRunRequestSchema.safeParse({
        adapterId: 'codex',
        prompt: 'ok',
        skillIds: ['../bad'],
      }).success,
      false,
    );
  });
});

describe('W2-M4 Channels, GroupRoom, Messages, Controls & RequirementCard DTOs', () => {
  it('validates Channel creation, GroupRoom updates, query & response DTOs', () => {
    const memberInput = CreateChannelMemberInputSchema.parse({
      rosterAgentId: 'agent_1',
      roleInRoom: 'Reviewer',
    });
    assert.equal(memberInput.roleInRoom, 'Reviewer');
    assert.equal(
      CreateChannelMemberInputSchema.parse({ rosterAgentId: 'agent_2', roleInRoom: null }).roleInRoom,
      null,
    );
    assert.equal(CreateChannelMemberInputSchema.safeParse({ rosterAgentId: '../bad' }).success, false);

    // GroupRoom creation with default type='group' and explicit type='group'
    const defaultGroup = CreateGroupRoomRequestSchema.parse({ title: 'Architecture Review' });
    assert.equal(defaultGroup.type, 'group');

    const unionDefaultGroup = CreateChannelRequestSchema.parse({
      title: 'Debate Room',
      roomMode: 'debate',
      scenarioPrompt: null,
      maxAutoTurns: 10,
      templateId: null,
      members: [{ rosterAgentId: 'agent_1' }],
    });
    assert.equal(unionDefaultGroup.type, 'group');

    const explicitPlanner = CreatePlannerChannelRequestSchema.parse({
      type: 'planner',
      title: 'Main Planner',
      plannerAgentId: 'agent_planner',
    });
    assert.equal(explicitPlanner.type, 'planner');

    const unionPlanner = CreateChannelRequestSchema.parse({
      type: 'planner',
      title: 'Main Planner',
      plannerAgentId: null,
    });
    assert.equal(unionPlanner.type, 'planner');

    // Reject invalid CreateChannelRequest inputs
    for (const badCreate of [
      { title: '   ' },
      { type: 'unknown', title: 'Bad' },
      { type: 'group', title: 'Bad turns', maxAutoTurns: 0 },
      { type: 'group', title: 'Bad turns', maxAutoTurns: 51 },
      { type: 'group', title: 'Bad turns', maxAutoTurns: 2.5 },
      { type: 'group', title: 'Bad template', templateId: '   ' },
      { type: 'planner', title: '   ' },
      { type: 'planner', title: 'Bad planner', plannerAgentId: '../bad' },
    ]) {
      assert.equal(
        CreateChannelRequestSchema.safeParse(badCreate).success,
        false,
        `Expected CreateChannelRequestSchema to reject: ${JSON.stringify(badCreate)}`,
      );
    }

    // UpdateGroupRoomRequestSchema requires >= 1 defined field
    assert.equal(UpdateGroupRoomRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateGroupRoomRequestSchema.safeParse({ title: undefined }).success, false);
    assert.equal(UpdateGroupRoomRequestSchema.safeParse({ maxAutoTurns: 0 }).success, false);
    assert.equal(UpdateGroupRoomRequestSchema.safeParse({ maxAutoTurns: 51 }).success, false);
    assert.equal(UpdateGroupRoomRequestSchema.safeParse({ title: '  ' }).success, false);
    const validUpdate = UpdateGroupRoomRequestSchema.parse({
      roomMode: 'roleplay',
      scenarioPrompt: null,
      isPausedForUser: true,
    });
    assert.equal(validUpdate.isPausedForUser, true);

    const groupChannel = {
      id: 'ch_group_1',
      workspaceId: 'ws_1',
      type: 'group' as const,
      title: 'Design Room',
      roomMode: 'consensus' as const,
      scenarioPrompt: 'Review API contracts.',
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const plannerChannel = {
      id: 'ch_planner_1',
      workspaceId: 'ws_1',
      type: 'planner' as const,
      title: 'Main Planner',
      plannerAgentId: 'agent_planner',
      activePlanId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const member = {
      channelId: 'ch_group_1',
      rosterAgentId: 'agent_1',
      roleInRoom: 'Architect',
      addedAt: NOW,
    };
    const session = {
      channelId: 'ch_group_1',
      rosterAgentId: 'agent_1',
      cliSessionId: 'ses_cli_1',
      sandboxPath: '/state/sandboxes/grp_1',
      lastSeenMsgId: 3,
      updatedAt: NOW,
    };

    assert.equal(ChannelResponseSchema.parse({ channel: groupChannel }).channel.id, 'ch_group_1');
    assert.equal(
      GroupRoomDetailResponseSchema.parse({
        channel: groupChannel,
        members: [member],
        sessions: [session],
      }).members.length,
      1,
    );
    assert.equal(ListChannelsQuerySchema.parse({}).type, undefined);
    assert.equal(ListChannelsQuerySchema.parse({ type: 'group' }).type, 'group');
    assert.equal(ListChannelsQuerySchema.safeParse({ type: 'other' }).success, false);
    assert.equal(
      ListChannelsResponseSchema.parse({ channels: [groupChannel, plannerChannel] }).channels.length,
      2,
    );
    assert.equal(DeleteChannelResponseSchema.parse({ id: 'ch_group_1', deleted: true }).deleted, true);

    // ChannelMember DTOs
    assert.equal(
      AddChannelMemberRequestSchema.parse({ rosterAgentId: 'agent_1', roleInRoom: null }).roleInRoom,
      null,
    );
    assert.equal(
      UpdateChannelMemberRequestSchema.parse({ roleInRoom: 'Security Critic' }).roleInRoom,
      'Security Critic',
    );
    assert.equal(UpdateChannelMemberRequestSchema.parse({ roleInRoom: null }).roleInRoom, null);
    assert.equal(ChannelMemberResponseSchema.parse({ member }).member.rosterAgentId, 'agent_1');
    assert.equal(ListChannelMembersResponseSchema.parse({ members: [member] }).members.length, 1);
    assert.equal(
      RemoveChannelMemberResponseSchema.parse({
        channelId: 'ch_group_1',
        rosterAgentId: 'agent_1',
        removed: true,
      }).removed,
      true,
    );
  });

  it('validates Channel Messages, DirectorInstruction & GroupRoom Continue/Pause DTOs', () => {
    assert.equal(MAX_CHANNEL_MESSAGES_LIMIT, 500);
    assert.deepEqual(ListChannelMessagesQuerySchema.parse({}), {});
    assert.deepEqual(ListChannelMessagesQuerySchema.parse({ afterId: '0', limit: '500' }), {
      afterId: 0,
      limit: 500,
    });
    assert.deepEqual(
      ListChannelMessagesQuerySchema.parse({ afterId: Number.MAX_SAFE_INTEGER, limit: 1 }),
      {
        afterId: Number.MAX_SAFE_INTEGER,
        limit: 1,
      },
    );

    for (const badMsgQuery of [
      { afterId: -1 },
      { afterId: '-1' },
      { afterId: '1.5' },
      { afterId: 'abc' },
      { afterId: 2 ** 53 },
      { limit: 0 },
      { limit: '0' },
      { limit: 501 },
      { limit: '501' },
    ]) {
      assert.equal(
        ListChannelMessagesQuerySchema.safeParse(badMsgQuery).success,
        false,
        `Expected ListChannelMessagesQuerySchema to reject: ${JSON.stringify(badMsgQuery)}`,
      );
    }

    const userMessage = {
      id: 1,
      channelId: 'ch_group_1',
      senderType: 'user' as const,
      senderAgentId: null,
      content: 'Let us design M4.',
      metadata: { mentionedAgentIds: ['agent_1'] },
      createdAt: NOW,
    };
    const directorMessage = {
      id: 2,
      channelId: 'ch_group_1',
      senderType: 'director' as const,
      senderAgentId: null,
      content: 'Focus on security boundaries.',
      metadata: {},
      createdAt: NOW,
    };

    assert.equal(
      ListChannelMessagesResponseSchema.parse({ messages: [userMessage, directorMessage] }).messages
        .length,
      2,
    );

    const postDefault = PostChannelMessageRequestSchema.parse({ content: 'Hello @agent_1' });
    assert.equal(postDefault.senderType, 'user');
    const postDirector = PostChannelMessageRequestSchema.parse({
      content: 'Pivot to failure modes.',
      senderType: 'director',
      triggerTurnLoop: false,
    });
    assert.equal(postDirector.senderType, 'director');
    assert.equal(postDirector.triggerTurnLoop, false);

    assert.equal(
      PostChannelMessageRequestSchema.safeParse({ content: '   ' }).success,
      false,
    );
    assert.equal(
      PostChannelMessageRequestSchema.safeParse({ content: 'ok', senderType: 'agent' }).success,
      false,
    );
    assert.equal(
      PostChannelMessageRequestSchema.safeParse({ content: 'ok', senderType: 'system' }).success,
      false,
    );
    assert.equal(
      PostChannelMessageRequestSchema.safeParse({
        content: 'ok',
        mentionedAgentIds: ['../bad'],
      }).success,
      false,
    );
    assert.deepEqual(
      PostChannelMessageRequestSchema.parse({
        content: '/tdd run',
        mentionedSkillIds: ['skill_tdd'],
      }).mentionedSkillIds,
      ['skill_tdd'],
    );
    assert.equal(
      PostChannelMessageRequestSchema.safeParse({
        content: 'ok',
        mentionedSkillIds: ['../bad'],
      }).success,
      false,
    );

    assert.equal(
      PostChannelMessageResponseSchema.parse({
        message: userMessage,
        triggeredTurnLoop: true,
        mentionedAgentIds: ['agent_1'],
        mentionedSkillIds: ['skill_tdd'],
        autoTurnsRemaining: 5,
      }).mentionedSkillIds?.[0],
      'skill_tdd',
    );

    assert.equal(
      PostChannelMessageResponseSchema.parse({
        message: userMessage,
        triggeredTurnLoop: true,
        mentionedAgentIds: ['agent_1'],
        autoTurnsRemaining: 5,
      }).autoTurnsRemaining,
      5,
    );
    assert.equal(
      PostChannelMessageResponseSchema.parse({
        message: directorMessage,
        triggeredTurnLoop: false,
        mentionedAgentIds: [],
        autoTurnsRemaining: null,
      }).autoTurnsRemaining,
      null,
    );

    assert.equal(
      PostDirectorInstructionRequestSchema.parse({ content: 'Shift scene.' }).triggerTurnLoop,
      false,
    );
    assert.equal(
      PostDirectorInstructionResponseSchema.parse({
        message: directorMessage,
        triggeredTurnLoop: false,
      }).message.senderType,
      'director',
    );

    assert.equal(ContinueGroupRoomRequestSchema.parse(undefined), undefined);
    assert.deepEqual(ContinueGroupRoomRequestSchema.parse({}), {});
    assert.equal(ContinueGroupRoomRequestSchema.parse({ turns: 50 })?.turns, 50);
    assert.equal(ContinueGroupRoomRequestSchema.safeParse({ turns: 0 }).success, false);
    assert.equal(ContinueGroupRoomRequestSchema.safeParse({ turns: 51 }).success, false);

    const groupChannel = {
      id: 'ch_group_1',
      workspaceId: 'ws_1',
      type: 'group' as const,
      title: 'Design Room',
      roomMode: 'consensus' as const,
      scenarioPrompt: null,
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };

    assert.equal(
      ContinueGroupRoomResponseSchema.parse({
        channel: groupChannel,
        triggeredTurnLoop: true,
      }).triggeredTurnLoop,
      true,
    );
    assert.deepEqual(
      PauseGroupRoomResponseSchema.parse({
        channel: { ...groupChannel, isPausedForUser: true },
        abortedRunIds: ['run_1'],
      }).abortedRunIds,
      ['run_1'],
    );
  });

  it('validates RequirementCard Extract, Patch & Handoff DTOs', () => {
    assert.equal(ExtractRequirementCardRequestSchema.parse(undefined), undefined);
    assert.deepEqual(ExtractRequirementCardRequestSchema.parse({}), {});
    assert.equal(
      ExtractRequirementCardRequestSchema.parse({ title: 'API Contract', messageLimit: 500 })
        ?.messageLimit,
      500,
    );
    assert.equal(
      ExtractRequirementCardRequestSchema.safeParse({ title: '   ' }).success,
      false,
    );
    assert.equal(
      ExtractRequirementCardRequestSchema.safeParse({ messageLimit: 0 }).success,
      false,
    );
    assert.equal(
      ExtractRequirementCardRequestSchema.safeParse({ messageLimit: 501 }).success,
      false,
    );

    const card = {
      id: 'card_1',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_group_1',
      targetPlannerChannelId: null,
      sourceMessageIds: [1, 2],
      title: 'M4 API Contract',
      backgroundGoal: 'Design GroupRoom APIs',
      agreedDecisions: ['Use Zod v4 schemas'],
      excludedScope: ['UI layout'],
      relatedCodePaths: ['packages/shared/src/api/channels.ts'],
      status: 'draft' as const,
      createdAt: NOW,
      updatedAt: NOW,
    };
    assert.equal(RequirementCardResponseSchema.parse({ card }).card.id, 'card_1');
    assert.equal(ListRequirementCardsResponseSchema.parse({ cards: [card] }).cards.length, 1);

    assert.equal(UpdateRequirementCardRequestSchema.safeParse({}).success, false);
    assert.equal(UpdateRequirementCardRequestSchema.safeParse({ title: undefined }).success, false);
    assert.equal(
      UpdateRequirementCardRequestSchema.safeParse({ status: 'handed_off' }).success,
      false,
    );
    assert.equal(
      UpdateRequirementCardRequestSchema.safeParse({ relatedCodePaths: ['.git/config'] }).success,
      false,
    );
    assert.equal(
      UpdateRequirementCardRequestSchema.safeParse({ relatedCodePaths: ['../escape'] }).success,
      false,
    );
    assert.equal(
      UpdateRequirementCardRequestSchema.safeParse({ agreedDecisions: ['  '] }).success,
      false,
    );
    const patched = UpdateRequirementCardRequestSchema.parse({
      status: 'confirmed',
      relatedCodePaths: ['packages/shared/'],
    });
    assert.equal(patched.status, 'confirmed');
    assert.deepEqual(patched.relatedCodePaths, ['packages/shared']);

    assert.equal(HandoffRequirementCardRequestSchema.parse(undefined), undefined);
    assert.deepEqual(HandoffRequirementCardRequestSchema.parse({}), {});
    assert.deepEqual(
      HandoffRequirementCardRequestSchema.parse({
        targetPlannerChannelId: 'ch_planner_1',
        startPlannerTurn: true,
      }),
      {
        targetPlannerChannelId: 'ch_planner_1',
        startPlannerTurn: true,
      },
    );
    assert.deepEqual(
      HandoffRequirementCardRequestSchema.parse({
        autoCreatePlannerChannel: true,
      }),
      {
        autoCreatePlannerChannel: true,
      },
    );
    assert.equal(
      HandoffRequirementCardRequestSchema.safeParse({ targetPlannerChannelId: '../bad' }).success,
      false,
    );

    const handedOffCard = {
      ...card,
      status: 'handed_off' as const,
      targetPlannerChannelId: 'ch_planner_1',
    };
    const plannerChannel = {
      id: 'ch_planner_1',
      workspaceId: 'ws_1',
      type: 'planner' as const,
      title: 'Main Planner',
      plannerAgentId: 'agent_planner',
      activePlanId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const handoffMessage = {
      id: 10,
      channelId: 'ch_planner_1',
      senderType: 'system' as const,
      senderAgentId: null,
      content: '# Requirement Card: M4 API Contract',
      metadata: { requirementCardId: 'card_1' },
      createdAt: NOW,
    };

    const handoffResp = HandoffRequirementCardResponseSchema.parse({
      card: handedOffCard,
      plannerChannel,
      handoffMessage,
    });
    assert.equal(handoffResp.card.status, 'handed_off');
    assert.equal(handoffResp.handoffMessage.metadata.requirementCardId, 'card_1');
  });
});

describe('W2-M5 ExecutionPlan, Worktree, Diff, Merge, PR & Subtask Steering DTOs', () => {
  it('validates plan listing, detail, approve (omitted baselineMode stays undefined), pause, resume & cancel DTOs', () => {
    const plan = {
      id: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_planner_1',
      requirementCardId: 'card_1',
      plannerAgentId: 'agent_planner',
      title: 'Implement M5',
      summary: 'Build reactive planning engine and worktree lifecycle.',
      status: 'awaiting_approval' as const,
      targetBranch: null,
      baseRef: null,
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const runningPlan = {
      ...plan,
      status: 'running' as const,
      targetBranch: 'main',
      baseRef: 'deadbeef1234',
      baselineMode: 'dirty_snapshot' as const,
      dirtySnapshotCommit: 'cafebabe5678',
      integrationBranch: 'integration/plan_1',
      integrationWorktreePath: '/state/worktrees/integration/plan_1',
      approvedAt: NOW,
    };
    const integrationWorktree = {
      planId: 'plan_1',
      workspaceId: 'ws_1',
      repoPath: '/repos/agent-delegate',
      targetBranch: 'main',
      baseRef: 'deadbeef1234',
      baselineMode: 'dirty_snapshot' as const,
      dirtySnapshotCommit: 'cafebabe5678',
      branchName: 'integration/plan_1',
      worktreePath: '/state/worktrees/integration/plan_1',
      status: 'active' as const,
      createdAt: NOW,
      cleanedAt: null,
    };
    const subtask = {
      id: 'st_1',
      planId: 'plan_1',
      title: 'Create worktree manager',
      prompt: 'Implement worktree manager.',
      dependsOn: [],
      assigneeRosterId: 'agent_backend',
      ephemeralSpec: null,
      allowPaths: ['packages/daemon/src/planner'],
      verifyCommand: 'pnpm test',
      optional: false,
      status: 'running' as const,
      baseCommit: 'cafebabe5678',
      subtaskBranch: 'subtask/plan_1/st_1',
      subtaskWorktreePath: '/state/worktrees/subtasks/plan_1/st_1',
      cliSessionId: 'cli_1',
      sandboxPath: '/state/sandboxes/sub_1',
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const subtaskWorktree = {
      subtaskId: 'st_1',
      planId: 'plan_1',
      integrationBranch: 'integration/plan_1',
      baseCommit: 'cafebabe5678',
      branchName: 'subtask/plan_1/st_1',
      worktreePath: '/state/worktrees/subtasks/plan_1/st_1',
      allowPaths: ['packages/daemon/src/planner'],
      status: 'active' as const,
      createdAt: NOW,
      cleanedAt: null,
    };
    const run = {
      id: 'srun_1',
      subtaskId: 'st_1',
      processRunId: null,
      attemptNumber: 1,
      adapterId: 'codex' as const,
      cliSessionId: null,
      status: 'running' as const,
      summary: null,
      verifyExitCode: null,
      verifyOutputTail: null,
      outOfScopePaths: [],
      reviewerFeedback: null,
      failureReason: null,
      errorMessage: null,
      startedAt: NOW,
      finishedAt: null,
    };

    assert.deepEqual(ListPlansQuerySchema.parse({}), {});
    assert.deepEqual(
      ListPlansQuerySchema.parse({ workspaceId: 'ws_1', plannerChannelId: 'ch_1', status: 'running' }),
      { workspaceId: 'ws_1', plannerChannelId: 'ch_1', status: 'running' },
    );
    assert.equal(ListPlansQuerySchema.safeParse({ status: 'bogus' }).success, false);
    assert.equal(ListPlansQuerySchema.safeParse({ workspaceId: '../bad' }).success, false);
    assert.equal(ListPlansResponseSchema.parse({ plans: [plan] }).plans.length, 1);

    const detail = PlanDetailResponseSchema.parse({
      plan: runningPlan,
      subtasks: [subtask],
      runs: [run],
      integrationWorktree,
      subtaskWorktrees: [subtaskWorktree],
    });
    assert.equal(detail.integrationWorktree?.branchName, 'integration/plan_1');
    assert.equal(
      PlanDetailResponseSchema.parse({
        plan,
        subtasks: [subtask],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      }).integrationWorktree,
      null,
    );

    // ApprovePlanRequestSchema MUST NOT default baselineMode to 'clean_head'
    const approveOmitted = ApprovePlanRequestSchema.parse({});
    assert.equal(approveOmitted.baselineMode, undefined);
    assert.equal('baselineMode' in approveOmitted && approveOmitted.baselineMode !== undefined, false);
    const approveDirty = ApprovePlanRequestSchema.parse({
      baselineMode: 'dirty_snapshot',
      targetBranch: 'main',
    });
    assert.equal(approveDirty.baselineMode, 'dirty_snapshot');
    assert.equal(ApprovePlanRequestSchema.safeParse({ baselineMode: 'auto' }).success, false);
    assert.equal(ApprovePlanRequestSchema.safeParse({ targetBranch: '   ' }).success, false);

    assert.deepEqual(
      ApprovePlanResponseSchema.parse({
        plan: runningPlan,
        integrationWorktree,
        dispatchedSubtaskIds: ['st_1'],
      }).dispatchedSubtaskIds,
      ['st_1'],
    );

    assert.deepEqual(PausePlanRequestSchema.parse({}), { abortRunningSubtasks: false });
    assert.deepEqual(
      PausePlanRequestSchema.parse({ reason: 'Inspecting conflict', abortRunningSubtasks: true }),
      { reason: 'Inspecting conflict', abortRunningSubtasks: true },
    );
    assert.deepEqual(ResumePlanRequestSchema.parse({ note: 'Resume DAG' }), { note: 'Resume DAG' });
    assert.equal(
      PlanStateMutationResponseSchema.parse({ plan: runningPlan, subtasks: [subtask] }).subtasks.length,
      1,
    );

    assert.deepEqual(CancelPlanRequestSchema.parse({}), { cleanupWorktrees: true });
    assert.deepEqual(
      CancelPlanResponseSchema.parse({
        plan: { ...runningPlan, status: 'cancelled' },
        subtasks: [{ ...subtask, status: 'cancelled' }],
        cleanedWorktreePaths: ['/state/worktrees/subtasks/plan_1/st_1'],
      }).cleanedWorktreePaths,
      ['/state/worktrees/subtasks/plan_1/st_1'],
    );
  });

  it('validates Diff, Merge, PR, Subtask Steering & Logs DTOs', () => {
    assert.deepEqual(DIFF_FILE_STATUSES, ['added', 'modified', 'deleted', 'renamed', 'copied', 'unknown']);
    assert.equal(DiffFileStatusSchema.parse('renamed'), 'renamed');
    assert.deepEqual(GetPlanDiffQuerySchema.parse({}), { statOnly: false });
    assert.deepEqual(GetPlanDiffQuerySchema.parse({ subtaskId: 'st_1', statOnly: 'true' }), {
      subtaskId: 'st_1',
      statOnly: true,
    });
    assert.deepEqual(GetPlanDiffQuerySchema.parse({ statOnly: '0' }), { statOnly: false });
    assert.equal(GetPlanDiffQuerySchema.safeParse({ statOnly: 'yes' }).success, false);
    assert.deepEqual(GetSubtaskDiffQuerySchema.parse({ statOnly: '1' }), { statOnly: true });

    const diffResp = PlanDiffResponseSchema.parse({
      planId: 'plan_1',
      subtaskId: null,
      baseRef: 'deadbeef',
      headRef: 'integration/plan_1',
      files: [{ path: 'src/a.ts', status: 'modified', additions: 10, deletions: 2 }],
      unifiedDiff: 'diff --git a/src/a.ts b/src/a.ts',
      truncated: false,
    });
    assert.equal(diffResp.dirtySnapshotCommit, null);
    assert.equal(diffResp.files[0]?.previousPath, null);

    assert.deepEqual(MERGE_STRATEGIES, ['squash', 'merge_commit', 'ff_only']);
    assert.equal(MergeStrategySchema.parse('ff_only'), 'ff_only');
    assert.deepEqual(MergePlanRequestSchema.parse({}), {
      strategy: 'merge_commit',
      cleanupWorktrees: true,
    });
    assert.equal(
      MergePlanResponseSchema.parse({
        plan: {
          id: 'plan_1',
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          requirementCardId: null,
          plannerAgentId: 'agent_planner',
          title: 'M5',
          summary: 'Summary',
          status: 'merged',
          targetBranch: 'main',
          baseRef: 'deadbeef',
          baselineMode: 'clean_head',
          dirtySnapshotCommit: null,
          integrationBranch: 'integration/plan_1',
          integrationWorktreePath: '/state/worktrees/integration/plan_1',
          deliverySummary: 'Done',
          verificationNotes: 'All passed',
          approvedAt: NOW,
          mergedAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
        },
        mergedCommit: '1234abcd',
        targetBranch: 'main',
        cleanedWorktreePaths: [],
      }).mergedCommit,
      '1234abcd',
    );

    assert.deepEqual(CreatePlanPrRequestSchema.parse({}), {
      remote: 'origin',
      draft: false,
      cleanupWorktrees: false,
    });
    assert.equal(
      CreatePlanPrResponseSchema.parse({
        plan: {
          id: 'plan_1',
          workspaceId: 'ws_1',
          plannerChannelId: 'ch_planner_1',
          requirementCardId: null,
          plannerAgentId: 'agent_planner',
          title: 'M5',
          summary: 'Summary',
          status: 'ready_to_merge',
          targetBranch: 'main',
          baseRef: 'deadbeef',
          baselineMode: 'clean_head',
          dirtySnapshotCommit: null,
          integrationBranch: 'integration/plan_1',
          integrationWorktreePath: '/state/worktrees/integration/plan_1',
          deliverySummary: 'Done',
          verificationNotes: 'All passed',
          approvedAt: NOW,
          mergedAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
        headBranch: 'integration/plan_1',
        baseBranch: 'main',
        remote: 'origin',
        prUrl: 'https://github.com/org/repo/pull/42',
        prNumber: 42,
        commandRan: 'gh pr create --base main --head integration/plan_1',
      }).prNumber,
      42,
    );

    assert.equal(PauseSubtaskRequestSchema.parse({ reason: 'Paused' }).reason, 'Paused');
    assert.equal(ContinueSubtaskRequestSchema.parse({ feedback: 'Fix edge case' }).feedback, 'Fix edge case');

    const reassignRoster = ReassignSubtaskRequestSchema.parse({ assigneeRosterId: 'agent_2' });
    assert.equal(reassignRoster.keepChanges, false);
    const reassignEph = ReassignSubtaskRequestSchema.parse({
      ephemeralSpec: {
        displayName: 'Fixer',
        adapterId: 'claude-code',
        personaPrompt: 'Fix tests.',
        skillIds: [],
      },
      keepChanges: true,
      feedback: 'Use existing partial work.',
    });
    assert.equal(reassignEph.keepChanges, true);
    assert.equal(ReassignSubtaskRequestSchema.safeParse({}).success, false);
    assert.equal(
      ReassignSubtaskRequestSchema.safeParse({
        assigneeRosterId: 'agent_2',
        ephemeralSpec: { displayName: 'Fixer', adapterId: 'claude-code', personaPrompt: 'Fix.' },
      }).success,
      false,
    );
    assert.equal(
      ReassignSubtaskRequestSchema.safeParse({ assigneeRosterId: 'agent_2', feedback: '   ' }).success,
      false,
    );

    assert.equal(
      SubtaskMutationResponseSchema.parse({
        subtask: {
          id: 'st_1',
          planId: 'plan_1',
          title: 'Task 1',
          prompt: 'Do task 1',
          dependsOn: [],
          assigneeRosterId: 'agent_2',
          ephemeralSpec: null,
          allowPaths: [],
          verifyCommand: null,
          optional: false,
          status: 'ready',
          baseCommit: null,
          subtaskBranch: null,
          subtaskWorktreePath: null,
          cliSessionId: null,
          sandboxPath: null,
          latestSummary: null,
          latestReviewFeedback: null,
          mergedCommit: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
        run: null,
      }).run,
      null,
    );

    assert.equal(MAX_SUBTASK_LOGS_TAIL_LINES, 5000);
    assert.deepEqual(SUBTASK_LOG_STREAMS, ['stdout', 'stderr', 'canonical', 'verify']);
    assert.equal(SubtaskLogStreamSchema.parse('canonical'), 'canonical');
    assert.deepEqual(GetSubtaskLogsQuerySchema.parse({}), { tailLines: 200 });
    assert.deepEqual(
      GetSubtaskLogsQuerySchema.parse({ runId: 'run_1', attemptNumber: '2', tailLines: '50' }),
      { runId: 'run_1', attemptNumber: 2, tailLines: 50 },
    );
    assert.equal(GetSubtaskLogsQuerySchema.safeParse({ tailLines: 0 }).success, false);
    assert.equal(GetSubtaskLogsQuerySchema.safeParse({ tailLines: 5001 }).success, false);
    assert.equal(GetSubtaskLogsQuerySchema.safeParse({ attemptNumber: '0' }).success, false);

    const logEntry = SubtaskLogEntrySchema.parse({
      seq: 1,
      ts: NOW,
      stream: 'canonical',
      text: 'Turn started',
      event: {
        runId: 'run_1',
        sessionId: 'ses_1',
        timestamp: NOW,
        type: 'turn_started',
        adapterId: 'codex',
      },
    });
    assert.equal(
      SubtaskLogsResponseSchema.parse({
        subtaskId: 'st_1',
        run: null,
        entries: [logEntry],
        verifyOutputTail: 'PASS',
      }).entries.length,
      1,
    );
  });
});
