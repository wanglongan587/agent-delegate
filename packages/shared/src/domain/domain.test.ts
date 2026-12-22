import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod/v4';
import {
  ADAPTER_IDS,
  AGENT_DOMAINS,
  AgentDomainSchema,
  AgentMemoSchema,
  ChannelMemberSchema,
  ChannelSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  DEFAULT_RESPONDER_MODES,
  DIFF_REVIEW_DECISIONS,
  DiffFileEntrySchema,
  DiffHunkSchema,
  DiffReviewDecisionSchema,
  DiffReviewMarkSchema,
  DiffScopeSchema,
  EntityIdSchema,
  EphemeralAgentSchema,
  EphemeralAgentSpecSchema,
  ExecutionPlanSchema,
  GROUP_ROUTE_EVERYONE,
  GroupRoomSchema,
  GroupRoutingDecisionSchema,
  OpenMausRouteModelOutputSchema,
  IntegrationWorktreeSchema,
  ISOLATION_MODES,
  IsolationModeSchema,
  IsoDateTimeSchema,
  IsoTimestampSchema,
  isSafeNativeSessionId,
  isSafeSessionId,
  isTerminalDriverRunStatus,
  isValidIsoTimestamp,
  isValidRelativeAllowPath,
  McpServerRefSchema,
  MessageChangedFileRefSchema,
  MessageMetadataSchema,
  MessageSchema,
  normalizeAllowPath,
  parseSafeNativeSessionId,
  PermissionRequestSchema,
  PlannerChannelSchema,
  PlannerSchema,
  ProcessRunRecordSchema,
  REASONING_EFFORTS,
  ReasoningEffortSchema,
  RelativeAllowPathSchema,
  RepoRelativeAllowPathSchema,
  RequirementCardExtractionMetaSchema,
  RequirementCardSchema,
  RoomAgentSessionSchema,
  RosterAgentSchema,
  SafeCliSessionIdSchema,
  SafeNativeSessionIdSchema,
  SafeSessionIdSchema,
  ScopedDiffResponseSchema,
  SkillSchema,
  StreamableHttpMcpServerRefSchema,
  SubtaskRunSchema,
  SubtaskSchema,
  SubtaskWorktreeSchema,
  TRUST_MODES,
  TurnFsSnapshotSchema,
  WORKSPACE_KINDS,
  WORKTREE_SNAPSHOT_STATES,
  WorkspaceKindSchema,
  WorkspaceMemorySchema,
  WorkspaceSchema,
  WorktreeSnapshotSchema,
  WorktreeSnapshotStateSchema,
  WorkTraceStepMetadataSchema,
} from './index.js';

const NOW = '2026-11-26T09:00:00.000Z';

describe('Domain enums, primitives & security validators', () => {
  it('validates core enum sets and terminal status helper', () => {
    assert.deepEqual(ADAPTER_IDS, ['claude-code', 'codex', 'opencode', 'pi']);
    assert.deepEqual(TRUST_MODES, ['strict', 'sandbox_smart', 'full_trust']);
    assert.equal(isTerminalDriverRunStatus('completed'), true);
    assert.equal(isTerminalDriverRunStatus('aborted'), true);
    assert.equal(isTerminalDriverRunStatus('running'), false);
    assert.equal(isTerminalDriverRunStatus('awaiting_permission'), false);
  });

  it('enforces SafeNativeSessionId, SafeSessionId, and EntityId CLI flag & traversal guards', () => {
    const validSessionIds = [
      '550e8400-e29b-41d4-a716-446655440000',
      'ses_01J9XYZ',
      'thread_abc-123.v1',
      'room:1:agent:claude',
    ];
    for (const id of validSessionIds) {
      assert.equal(SafeNativeSessionIdSchema.parse(id), id);
      assert.equal(SafeCliSessionIdSchema.parse(id), id);
      assert.equal(SafeSessionIdSchema.parse(id), id);
      assert.equal(EntityIdSchema.parse(id), id);
      assert.equal(isSafeNativeSessionId(id), true);
      assert.equal(isSafeSessionId(id), true);
      assert.equal(parseSafeNativeSessionId(id), id);
    }

    const adversarialIds = [
      '',
      '-s',
      '--dangerously-skip-permissions',
      '.',
      '..',
      '../escape',
      'foo..bar',
      'a/b',
      'a\\b',
      'has space',
      'id\nwith\nnewline',
      '\x00null',
      'id\x9b31m',
      'id\x85nel',
      'a'.repeat(257),
    ];
    for (const bad of adversarialIds) {
      assert.equal(
        SafeNativeSessionIdSchema.safeParse(bad).success,
        false,
        `Expected SafeNativeSessionIdSchema to reject: ${JSON.stringify(bad)}`,
      );
      assert.equal(SafeSessionIdSchema.safeParse(bad).success, false);
      assert.equal(isSafeNativeSessionId(bad), false);
      assert.equal(isSafeSessionId(bad), false);
      assert.equal(parseSafeNativeSessionId(bad), null);
    }
    assert.equal(EntityIdSchema.safeParse('-flag').success, false);
    assert.equal(EntityIdSchema.safeParse('a..b').success, false);
    assert.equal(EntityIdSchema.safeParse('a'.repeat(129)).success, false);
  });

  it('enforces RelativeAllowPathSchema / RepoRelativeAllowPathSchema & normalizeAllowPath', () => {
    assert.equal(normalizeAllowPath('packages/shared/'), 'packages/shared');
    assert.equal(normalizeAllowPath('src/db'), 'src/db');

    const validPaths: Array<[string, string]> = [
      ['allowed', 'allowed'],
      ['src/db', 'src/db'],
      ['packages/shared/src/index.ts', 'packages/shared/src/index.ts'],
      ['packages/shared/', 'packages/shared'],
      ['allowed/', 'allowed'],
      ['package.json', 'package.json'],
      ['.gitignore', '.gitignore'],
      ['.gitattributes', '.gitattributes'],
      ['.github/workflows/ci.yml', '.github/workflows/ci.yml'],
    ];
    for (const [input, expected] of validPaths) {
      assert.equal(isValidRelativeAllowPath(input), true, `Expected valid path: ${input}`);
      assert.equal(RelativeAllowPathSchema.parse(input), expected);
      assert.equal(RepoRelativeAllowPathSchema.parse(input), expected);
    }

    const invalidPaths = [
      '',
      '   ',
      '   /',
      'src/   /foo.ts',
      '.',
      './src',
      '..',
      '../escape',
      'src/../etc',
      '/etc/passwd',
      '~/ssh',
      'C:/foo',
      'C:\\temp',
      '.git',
      '.git/',
      '.GIT',
      '.Git/hooks/pre-commit',
      'packages/.GIT/config',
      '.git.',
      '.git ',
      '.git. .',
      'packages/.git./hooks',
      'GIT~1',
      'src/git~1/config',
      '.git/hooks/pre-commit',
      'sub/.git/hooks',
      // NTFS Alternate Data Streams (CVE-2019-1352)
      '.git::$DATA',
      '.git::$DATA/config',
      'packages/.git::$DATA/config',
      '.git:stream',
      '.GIT.::$DATA',
      'GIT~1::$DATA',
      'src/git~2:stream/hooks',
      '::DATA',
      '.::$DATA',
      '..::$DATA',
      // macOS HFS+ default-ignorable Unicode characters (CVE-2014-9390)
      '.gi\u200ct',
      '.g\u200bit',
      '.git\ufeff',
      '.gi\u00adt',
      'src/.gi\u200ct/config',
      '.\u200b.',
      'src/.\u200b./escape',
      '.\u200b',
      '\u200b',
      '\ufeff',
      'a\\b',
      'a//b',
      'allowed//',
      'a\x00b',
      'bad\npath',
      'src/\u009b31m/foo.ts',
      'src/\u0085/foo.ts',
    ];
    for (const bad of invalidPaths) {
      assert.equal(
        isValidRelativeAllowPath(bad),
        false,
        `Expected invalid path: ${JSON.stringify(bad)}`,
      );
      assert.equal(
        RelativeAllowPathSchema.safeParse(bad).success,
        false,
        `Expected RelativeAllowPathSchema to reject: ${JSON.stringify(bad)}`,
      );
    }
  });

  it('validates ISO-8601 timestamps with timezone offsets and rejects calendar roll-over & out-of-range times', () => {
    const validTimestamps = [
      NOW,
      '2026-11-26T17:30:00+08:00',
      '2024-02-29T00:00:00Z',
      '2000-02-29T00:00:00Z',
      '2028-02-29T23:59:59.999+08:00',
    ];
    for (const ts of validTimestamps) {
      assert.equal(isValidIsoTimestamp(ts), true, `Expected valid timestamp: ${ts}`);
      assert.equal(IsoTimestampSchema.parse(ts), ts);
      assert.equal(IsoDateTimeSchema.parse(ts), ts);
    }

    const invalidTimestamps = [
      'not-a-date',
      '2026-11-26',
      '2026-99-99T99:99:99Z',
      '2026-02-30T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '1900-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-06-31T00:00:00Z',
      '2026-09-31T00:00:00Z',
      '2026-11-31T00:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T00:60:00Z',
      '2026-01-01T00:00:60Z',
      '2026-01-01T00:00:00+24:00',
      '2026-01-01T00:00:00+00:60',
    ];
    for (const badTs of invalidTimestamps) {
      assert.equal(isValidIsoTimestamp(badTs), false, `Expected invalid timestamp: ${badTs}`);
      assert.equal(
        IsoTimestampSchema.safeParse(badTs).success,
        false,
        `Expected IsoTimestampSchema to reject: ${badTs}`,
      );
    }
  });
});

describe('All 17 GLOSSARY.md Domain Models & Relational Bridge Schemas', () => {
  it('validates Workspace (repo-bound vs repo-less) and WorkspaceMemory', () => {
    const repoBound = WorkspaceSchema.parse({
      id: 'ws_1',
      name: 'Agent Delegate Repo',
      repoPath: '/home/user/agent-delegate',
      defaultBranch: 'main',
      worktreeInitHook: 'pnpm install --offline',
      memoryPath: '/state/memories/workspaces/ws_1.md',
      linkedRepoDocPaths: ['SPEC.md/', 'docs/adr'],
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(repoBound.defaultTrustMode, 'sandbox_smart');
    assert.deepEqual(repoBound.linkedRepoDocPaths, ['SPEC.md', 'docs/adr']);

    const repoLess = WorkspaceSchema.parse({
      id: 'ws_free',
      name: 'Free Brainstorm',
      repoPath: null,
      defaultBranch: null,
      worktreeInitHook: null,
      memoryPath: null,
      linkedRepoDocPaths: [],
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(repoLess.repoPath, null);

    // Repo-less Workspace must reject repo-specific fields
    assert.equal(
      WorkspaceSchema.safeParse({
        id: 'ws_bad',
        name: 'Invalid Free',
        repoPath: null,
        defaultBranch: 'main',
        worktreeInitHook: null,
        memoryPath: null,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      WorkspaceSchema.safeParse({
        id: 'ws_bad2',
        name: 'Invalid Free',
        repoPath: null,
        defaultBranch: null,
        worktreeInitHook: './init.sh',
        memoryPath: null,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      WorkspaceSchema.safeParse({
        id: 'ws_bad3',
        name: 'Invalid Free',
        repoPath: null,
        defaultBranch: null,
        worktreeInitHook: null,
        memoryPath: null,
        linkedRepoDocPaths: ['README.md'],
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );

    assert.equal(
      WorkspaceSchema.safeParse({
        id: 'ws_bad_ws',
        name: 'Whitespace RepoPath',
        repoPath: '   ',
        defaultBranch: 'main',
        worktreeInitHook: null,
        memoryPath: null,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );

    const mem = WorkspaceMemorySchema.parse({
      workspaceId: 'ws_1',
      filePath: '/state/memories/workspaces/ws_1.md',
      contentMarkdown: '# Conventions',
      syncedRepoDocPath: 'SPEC.md',
      updatedAt: NOW,
    });
    assert.equal(mem.workspaceId, 'ws_1');
  });

  it('validates RosterAgent, McpServerRef, EphemeralAgentSpec/Agent, Skill, AgentMemo, and Planner', () => {
    const httpMcp = McpServerRefSchema.parse({
      id: 'mcp_http',
      transport: 'streamable_http',
      url: 'http://127.0.0.1:4100/mcp',
      headers: { Authorization: 'Bearer tok' },
    });
    assert.equal(httpMcp.transport, 'streamable_http');

    assert.equal(
      StreamableHttpMcpServerRefSchema.parse({
        id: 'mcp_https',
        transport: 'streamable_http',
        url: 'https://mcp.example.com/v1',
      }).url,
      'https://mcp.example.com/v1',
    );
    assert.equal(
      StreamableHttpMcpServerRefSchema.parse({
        id: 'mcp_https_upper',
        transport: 'streamable_http',
        url: 'HTTPS://mcp.example.com/v1',
      }).transport,
      'streamable_http',
    );

    // Reject non-HTTP(S) schemes on streamable_http MCP server refs
    for (const badUrl of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://example.com',
      'ws://127.0.0.1:4321/mcp',
      'data:text/plain,hello',
      'not-a-url',
      '',
    ]) {
      assert.equal(
        StreamableHttpMcpServerRefSchema.safeParse({
          id: 'mcp_bad',
          transport: 'streamable_http',
          url: badUrl,
        }).success,
        false,
        `Expected StreamableHttpMcpServerRefSchema to reject url: ${JSON.stringify(badUrl)}`,
      );
      assert.equal(
        McpServerRefSchema.safeParse({
          id: 'mcp_bad',
          transport: 'streamable_http',
          url: badUrl,
        }).success,
        false,
      );
    }

    // Confirm JSON Schema generation works cleanly with protocol-restricted URL
    const mcpHttpJsonSchema = z.toJSONSchema(StreamableHttpMcpServerRefSchema);
    assert.equal(mcpHttpJsonSchema.type, 'object');

    const stdioMcp = McpServerRefSchema.parse({
      id: 'mcp_stdio',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@example/mcp'],
    });
    assert.equal(stdioMcp.transport, 'stdio');

    const roster = RosterAgentSchema.parse({
      id: 'agent_arch',
      displayName: 'Lead Architect',
      avatar: null,
      specialtySummary: 'System design and review',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
      personaPrompt: 'Focus on boundaries and contracts.',
      skillIds: ['skill_tdd'],
      mcpRefs: [httpMcp, stdioMcp],
      memoPath: '/state/memories/agents/agent_arch.md',
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(roster.defaultTrustMode, 'sandbox_smart');
    assert.equal(roster.enabled, true);
    assert.equal(roster.canDelegate, true);

    const ephSpec = EphemeralAgentSpecSchema.parse({
      displayName: 'SQL Specialist',
      adapterId: 'codex',
      model: null,
      personaPrompt: 'Write strict WAL migrations.',
    });
    const eph = EphemeralAgentSchema.parse({
      ...ephSpec,
      id: 'eph_1',
      planId: 'plan_1',
      subtaskId: 'sub_1',
      createdAt: NOW,
    });
    assert.equal(eph.planId, 'plan_1');

    const skill = SkillSchema.parse({
      id: 'skill_tdd',
      name: 'strict-tdd',
      description: 'Test-first workflow',
      skillMdPath: '/state/skills/strict-tdd/SKILL.md',
      source: 'builtin',
      originPath: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(skill.hasTemplates, false);

    const memo = AgentMemoSchema.parse({
      rosterAgentId: 'agent_arch',
      filePath: '/state/memories/agents/agent_arch.md',
      contentMarkdown: 'Prefers concise diffs.',
      updatedAt: NOW,
    });
    assert.equal(memo.rosterAgentId, 'agent_arch');

    const planner = PlannerSchema.parse({
      rosterAgentId: 'agent_arch',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_plan_1',
      displayName: 'Lead Architect',
      adapterId: 'claude-code',
      model: null,
      cliSessionId: 'ses_planner_1',
      sandboxPath: '/state/sandboxes/ses_planner_1',
      activePlanId: 'plan_1',
    });
    assert.equal(planner.cliSessionId, 'ses_planner_1');
  });

  it('validates Channel (GroupRoom | PlannerChannel), ChannelMember, RoomAgentSession, Message, DirectorInstruction & RequirementCard', () => {
    const group = ChannelSchema.parse({
      id: 'ch_grp',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'OpenMaus Group',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(group.type, 'group');
    if (group.type === 'group') {
      assert.equal(group.defaultResponderMode, 'auto');
    }

    const plannerCh = ChannelSchema.parse({
      id: 'ch_plan',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Wave 1 Delivery',
      plannerAgentId: 'agent_arch',
      activePlanId: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(plannerCh.type, 'planner');
    assert.equal(DEFAULT_CHANNEL_ISOLATION_MODE, 'local');
    assert.equal(plannerCh.isolationMode, 'local');
    assert.deepEqual(DEFAULT_RESPONDER_MODES, ['auto', 'member']);
    assert.equal(GROUP_ROUTE_EVERYONE, '__everyone__');

    const openMausEveryone = OpenMausRouteModelOutputSchema.parse({
      target: GROUP_ROUTE_EVERYONE,
      confidence: 'high',
      reason: 'User asked everyone',
    });
    assert.equal(openMausEveryone.target, '__everyone__');
    const routingDecision = GroupRoutingDecisionSchema.parse({
      target: GROUP_ROUTE_EVERYONE,
      confidence: 'high',
      nextSpeakerIds: ['ag_1', 'ag_2'],
      reason: 'Broadcast',
      isLeadFallback: false,
    });
    assert.equal(routingDecision.target, '__everyone__');

    // Reject invalid defaultResponderMode or defaultResponderMemberId
    assert.equal(
      GroupRoomSchema.safeParse({
        id: 'ch_bad',
        workspaceId: 'ws_1',
        type: 'group',
        title: 'Bad',
        defaultResponderMode: 'consensus',
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      GroupRoomSchema.safeParse({
        id: 'ch_bad2',
        workspaceId: 'ws_1',
        type: 'group',
        title: 'Bad',
        defaultResponderMode: 'member',
        defaultResponderMemberId: '../bad',
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );

    assert.equal(
      PlannerChannelSchema.safeParse({
        id: 'ch_plan',
        workspaceId: 'ws_1',
        type: 'group',
        title: 'Wrong',
        plannerAgentId: null,
        activePlanId: null,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
      false,
    );

    const member = ChannelMemberSchema.parse({
      channelId: 'ch_grp',
      rosterAgentId: 'agent_arch',
      roleInRoom: 'Red Team Reviewer',
      addedAt: NOW,
    });
    assert.equal(member.channelId, 'ch_grp');

    const session = RoomAgentSessionSchema.parse({
      channelId: 'ch_grp',
      rosterAgentId: 'agent_arch',
      cliSessionId: 'ses_room_1',
      sandboxPath: '/state/sandboxes/s1',
      lastSeenMsgId: 12,
      updatedAt: NOW,
    });
    assert.equal(session.lastSeenMsgId, 12);

    assert.equal(
      RoomAgentSessionSchema.safeParse({ ...session, lastSeenMsgId: 2 ** 53 }).success,
      false,
    );
    assert.equal(
      RoomAgentSessionSchema.parse({ ...session, lastSeenMsgId: Number.MAX_SAFE_INTEGER })
        .lastSeenMsgId,
      Number.MAX_SAFE_INTEGER,
    );

    // Message positive & negative invariants + safe integer bounds
    const validAgentMsg = MessageSchema.parse({
      id: 1,
      channelId: 'ch_grp',
      senderType: 'agent',
      senderAgentId: 'agent_arch',
      content: 'We should use WAL mode.',
      createdAt: NOW,
    });
    assert.equal(validAgentMsg.id, 1);
    assert.equal(
      MessageSchema.parse({ ...validAgentMsg, id: Number.MAX_SAFE_INTEGER }).id,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(
      MessageSchema.safeParse({ ...validAgentMsg, id: 2 ** 53 }).success,
      false,
    );

    assert.equal(
      MessageSchema.safeParse({
        id: 2,
        channelId: 'ch_grp',
        senderType: 'agent',
        senderAgentId: null,
        content: 'Missing agent ID',
        createdAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      MessageSchema.safeParse({
        id: 3,
        channelId: 'ch_grp',
        senderType: 'director',
        senderAgentId: 'agent_arch',
        content: 'Invalid senderAgentId on director',
        createdAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      MessageSchema.safeParse({
        id: 0,
        channelId: 'ch_grp',
        senderType: 'user',
        senderAgentId: null,
        content: 'Zero ID not allowed',
        createdAt: NOW,
      }).success,
      false,
    );

    const routing = GroupRoutingDecisionSchema.parse({
      nextSpeakerIds: ['agent_arch'],
      target: 'agent_arch',
      confidence: 'high',
      reason: 'Direct @mention',
    });
    assert.equal(routing.confidence, 'high');
  });

  it('validates IntegrationWorktree, ExecutionPlan, SubtaskWorktree, Subtask XOR/DAG guards, SubtaskRun, PermissionRequest & ProcessRunRecord', () => {
    // IntegrationWorktree baselineMode XOR dirtySnapshotCommit
    assert.equal(
      IntegrationWorktreeSchema.safeParse({
        planId: 'plan_1',
        workspaceId: 'ws_1',
        repoPath: '/repo',
        targetBranch: 'main',
        baseRef: 'HEAD',
        baselineMode: 'dirty_snapshot',
        dirtySnapshotCommit: null,
        branchName: 'integration/plan_1',
        worktreePath: '/state/worktrees/integration/plan_1',
        status: 'active',
        createdAt: NOW,
        cleanedAt: null,
      }).success,
      false,
    );
    assert.equal(
      IntegrationWorktreeSchema.safeParse({
        planId: 'plan_1',
        workspaceId: 'ws_1',
        repoPath: '/repo',
        targetBranch: 'main',
        baseRef: 'HEAD',
        baselineMode: 'clean_head',
        dirtySnapshotCommit: 'abc123',
        branchName: 'integration/plan_1',
        worktreePath: '/state/worktrees/integration/plan_1',
        status: 'active',
        createdAt: NOW,
        cleanedAt: null,
      }).success,
      false,
    );

    const validWt = IntegrationWorktreeSchema.parse({
      planId: 'plan_1',
      workspaceId: 'ws_1',
      repoPath: '/repo',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'dirty_snapshot',
      dirtySnapshotCommit: 'deadbeef',
      branchName: 'integration/plan_1',
      worktreePath: '/state/worktrees/integration/plan_1',
      status: 'active',
      createdAt: NOW,
      cleanedAt: null,
    });
    assert.equal(validWt.dirtySnapshotCommit, 'deadbeef');

    const plan = ExecutionPlanSchema.parse({
      id: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_plan',
      requirementCardId: 'rc_1',
      plannerAgentId: 'agent_arch',
      title: 'Implement Foundation',
      summary: 'M1 + M2 foundation',
      status: 'running',
      targetBranch: 'main',
      baseRef: '2536c07',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_1',
      integrationWorktreePath: '/state/worktrees/integration/plan_1',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: NOW,
      mergedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(plan.status, 'running');

    // ExecutionPlan baselineMode <-> dirtySnapshotCommit matrix
    assert.equal(
      ExecutionPlanSchema.parse({
        ...plan,
        baselineMode: 'dirty_snapshot',
        dirtySnapshotCommit: 'deadbeef',
      }).dirtySnapshotCommit,
      'deadbeef',
    );
    assert.equal(
      ExecutionPlanSchema.parse({
        ...plan,
        baselineMode: null,
        dirtySnapshotCommit: null,
      }).baselineMode,
      null,
    );
    assert.equal(
      ExecutionPlanSchema.safeParse({
        ...plan,
        baselineMode: 'dirty_snapshot',
        dirtySnapshotCommit: null,
      }).success,
      false,
    );
    assert.equal(
      ExecutionPlanSchema.safeParse({
        ...plan,
        baselineMode: 'clean_head',
        dirtySnapshotCommit: 'abc123',
      }).success,
      false,
    );
    assert.equal(
      ExecutionPlanSchema.safeParse({
        ...plan,
        baselineMode: null,
        dirtySnapshotCommit: 'abc123',
      }).success,
      false,
    );

    const subWt = SubtaskWorktreeSchema.parse({
      subtaskId: 'sub_1',
      planId: 'plan_1',
      integrationBranch: 'integration/plan_1',
      baseCommit: '2536c07',
      branchName: 'subtask/plan_1/sub_1',
      worktreePath: '/state/worktrees/subtasks/sub_1',
      allowPaths: ['packages/shared/'],
      status: 'active',
      createdAt: NOW,
      cleanedAt: null,
    });
    assert.deepEqual(subWt.allowPaths, ['packages/shared']);

    const baseSubtask = {
      id: 'sub_1',
      planId: 'plan_1',
      title: 'Shared Schemas',
      prompt: 'Implement Zod schemas',
      dependsOn: [] as string[],
      assigneeRosterId: 'agent_arch' as string | null,
      ephemeralSpec: null,
      allowPaths: ['packages/shared'],
      verifyCommand: 'pnpm --filter @agent-delegate/shared test',
      optional: false,
      status: 'ready' as const,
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
    };
    assert.equal(SubtaskSchema.parse(baseSubtask).id, 'sub_1');

    // Reject both set, neither set, self-dependency, and duplicate dependency
    assert.equal(
      SubtaskSchema.safeParse({
        ...baseSubtask,
        ephemeralSpec: {
          displayName: 'Eph',
          adapterId: 'codex',
          personaPrompt: 'Worker',
        },
      }).success,
      false,
    );
    assert.equal(
      SubtaskSchema.safeParse({
        ...baseSubtask,
        assigneeRosterId: null,
        ephemeralSpec: null,
      }).success,
      false,
    );
    assert.equal(
      SubtaskSchema.safeParse({
        ...baseSubtask,
        dependsOn: ['sub_1'],
      }).success,
      false,
    );
    assert.equal(
      SubtaskSchema.safeParse({
        ...baseSubtask,
        dependsOn: ['sub_0', 'sub_0'],
      }).success,
      false,
    );

    const subRun = SubtaskRunSchema.parse({
      id: 'srun_1',
      subtaskId: 'sub_1',
      processRunId: 'prun_1',
      attemptNumber: 1,
      adapterId: 'claude-code',
      cliSessionId: 'ses_1',
      status: 'completed',
      summary: 'Done',
      verifyExitCode: 0,
      verifyOutputTail: 'PASS',
      outOfScopePaths: [],
      reviewerFeedback: null,
      failureReason: null,
      errorMessage: null,
      startedAt: NOW,
      finishedAt: NOW,
    });
    assert.equal(subRun.attemptNumber, 1);

    // PermissionRequest state consistency
    const pendingPerm = PermissionRequestSchema.parse({
      id: 'perm_1',
      runId: 'run_1',
      sessionId: 'ses_1',
      processRunId: 'prun_1',
      workspaceId: null,
      channelId: null,
      subtaskId: null,
      agentId: null,
      adapterId: 'claude-code',
      toolName: 'Bash',
      category: 'bash',
      description: 'Execute rm -rf dist',
      targetPaths: [],
      command: 'rm -rf dist',
      status: 'pending',
      decision: null,
      resolvedAt: null,
      createdAt: NOW,
    });
    assert.equal(pendingPerm.status, 'pending');

    assert.equal(
      PermissionRequestSchema.safeParse({
        ...pendingPerm,
        status: 'pending',
        decision: 'allow_once',
      }).success,
      false,
    );
    assert.equal(
      PermissionRequestSchema.safeParse({
        ...pendingPerm,
        status: 'approved',
        decision: 'deny',
        resolvedAt: NOW,
      }).success,
      false,
    );
    assert.equal(
      PermissionRequestSchema.safeParse({
        ...pendingPerm,
        status: 'approved',
        decision: 'allow_once',
        resolvedAt: null,
      }).success,
      false,
    );
    assert.equal(
      PermissionRequestSchema.safeParse({
        ...pendingPerm,
        status: 'denied',
        decision: 'allow_session',
        resolvedAt: NOW,
      }).success,
      false,
    );

    // ProcessRunRecord (all 17 columns)
    const procRow = ProcessRunRecordSchema.parse({
      id: 'prun_1',
      backend: 'subreaper',
      status: 'completed',
      pid: 12345,
      pgid: 12345,
      bootId: '550e8400-e29b-41d4-a716-446655440000',
      processStartTicks: '987654321',
      systemdUnit: null,
      command: ['claude', '-p', 'hello'],
      cwd: '/repo',
      logPath: '/state/logs/prun_1/agent.jsonl',
      stderrPath: '/state/logs/prun_1/stderr.log',
      stopRequested: false,
      exitCode: 0,
      signal: null,
      startedAt: NOW,
      finishedAt: NOW,
    });
    assert.equal(procRow.backend, 'subreaper');
    assert.equal(Object.keys(procRow).length, 17);

    // ProcessRunRecord.command rejects blank/empty argv[0] while allowing arbitrary CLI args in command[1..]
    for (const badCommand of [[], [''], ['   '], ['\t\n'], ['   ', '--version']]) {
      assert.equal(
        ProcessRunRecordSchema.safeParse({ ...procRow, command: badCommand }).success,
        false,
        `Expected ProcessRunRecordSchema to reject command: ${JSON.stringify(badCommand)}`,
      );
    }
    for (const validCommand of [['node'], ['node', '-e', ''], ['echo', '   ']]) {
      assert.deepEqual(
        ProcessRunRecordSchema.parse({ ...procRow, command: validCommand }).command,
        validCommand,
      );
    }

    // Safe integer bounds on SubtaskRun & ProcessRunRecord
    assert.equal(SubtaskRunSchema.safeParse({ ...subRun, attemptNumber: 2 ** 53 }).success, false);
    assert.equal(
      SubtaskRunSchema.parse({ ...subRun, attemptNumber: Number.MAX_SAFE_INTEGER }).attemptNumber,
      Number.MAX_SAFE_INTEGER,
    );
    assert.equal(ProcessRunRecordSchema.safeParse({ ...procRow, pid: 2 ** 53 }).success, false);
    assert.equal(ProcessRunRecordSchema.safeParse({ ...procRow, pgid: 2 ** 53 }).success, false);
    assert.equal(
      ProcessRunRecordSchema.safeParse({ ...procRow, exitCode: 2 ** 53 }).success,
      false,
    );
  });
});

describe('v4 Unified Workbench Domain Contracts & Enums', () => {
  it('validates all authoritative v4 enums and backward-compatible defaults on Workspace, RosterAgent, Channel & ProcessRunRecord', () => {
    assert.deepEqual(WORKSPACE_KINDS, ['git', 'folder', 'virtual']);
    assert.deepEqual(ISOLATION_MODES, ['worktree', 'local']);
    assert.deepEqual(AGENT_DOMAINS, ['engineering', 'office']);
    assert.deepEqual(REASONING_EFFORTS, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(DIFF_REVIEW_DECISIONS, ['kept', 'reverted']);
    assert.deepEqual(WORKTREE_SNAPSHOT_STATES, ['active', 'merged', 'abandoned', 'pruned']);

    for (const k of WORKSPACE_KINDS) assert.equal(WorkspaceKindSchema.parse(k), k);
    for (const m of ISOLATION_MODES) assert.equal(IsolationModeSchema.parse(m), m);
    for (const d of AGENT_DOMAINS) assert.equal(AgentDomainSchema.parse(d), d);
    for (const e of REASONING_EFFORTS) assert.equal(ReasoningEffortSchema.parse(e), e);
    for (const dd of DIFF_REVIEW_DECISIONS) assert.equal(DiffReviewDecisionSchema.parse(dd), dd);
    for (const ws of WORKTREE_SNAPSHOT_STATES) assert.equal(WorktreeSnapshotStateSchema.parse(ws), ws);

    const folderWs = WorkspaceSchema.parse({
      id: 'ws_folder',
      name: 'Q4 Office Docs',
      kind: 'folder',
      repoPath: 'D:\\docs\\q4',
      defaultBranch: null,
      worktreeInitHook: null,
      worktreeInclude: ['.env.local'],
      memoryPath: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(folderWs.kind, 'folder');
    assert.deepEqual(folderWs.worktreeInclude, ['.env.local']);

    const agent = RosterAgentSchema.parse({
      id: 'preset_main_planner',
      displayName: 'Main Planner',
      avatar: null,
      monogram: 'MP',
      domain: 'office',
      canDelegate: true,
      adapterId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'xhigh',
      memoPath: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(agent.monogram, 'MP');
    assert.equal(agent.domain, 'office');
    assert.equal(agent.canDelegate, true);
    assert.equal(agent.reasoningEffort, 'xhigh');
    assert.equal(RosterAgentSchema.safeParse({ ...agent, monogram: 'TOOLONG' }).success, false);

    const ch = ChannelSchema.parse({
      id: 'ch_rfc_1',
      workspaceId: 'ws_folder',
      type: 'group',
      title: 'Architecture RFC',
      pinned: true,
      isolationMode: 'local',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      defaultRoleId: 'preset_main_planner',
      sessionModelOverride: 'claude-opus-4-5',
      sessionEffortOverride: 'xhigh',
      autoApprovePlans: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(ch.pinned, true);
    assert.equal(ch.isolationMode, 'local');
    assert.equal(ch.sessionEffortOverride, 'xhigh');
    assert.equal(ch.autoApprovePlans, true);

    const member = ChannelMemberSchema.parse({
      channelId: 'ch_rfc_1',
      rosterAgentId: 'preset_main_planner',
      roleInRoom: 'Reviewer',
      addedAt: NOW,
    });
    assert.equal(member.roleInRoom, 'Reviewer');

    const procRecord = ProcessRunRecordSchema.parse({
      id: 'prun_1',
      backend: 'process_group',
      status: 'completed',
      pid: 100,
      pgid: null,
      bootId: null,
      processStartTicks: null,
      systemdUnit: null,
      command: ['claude', '-p', 'hi'],
      cwd: 'D:\\repo',
      logPath: 'D:\\state\\logs\\prun_1\\agent.jsonl',
      stderrPath: 'D:\\state\\logs\\prun_1\\stderr.log',
      stopRequested: false,
      exitCode: 0,
      signal: null,
      startedAt: NOW,
      finishedAt: NOW,
    });
    assert.equal(procRecord.id, 'prun_1');
  });

  it('validates Diff & WorktreeSnapshot schemas', () => {

    // DiffScope validation
    for (const validScope of ['last_turn', 'all_plan', 'working_tree', 'role:BE', 'role:MP_1']) {
      assert.equal(DiffScopeSchema.parse(validScope), validScope);
    }
    for (const badScope of ['role:', 'role:way_too_long_role_code_here', 'unknown_scope', 'role:a/b']) {
      assert.equal(DiffScopeSchema.safeParse(badScope).success, false);
    }

    const turnSnap = TurnFsSnapshotSchema.parse({
      id: 'tsnap_1',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      runId: 'run_1',
      roleCode: 'BE',
      kind: 'folder_snapshot',
      treeOid: null,
      backupDir: 'D:\\state\\folder-snapshots\\tsnap_1',
      rolledBackAt: null,
      createdAt: NOW,
    });
    assert.equal(turnSnap.baselineManifestJson, '[]');

    const wtSnap = WorktreeSnapshotSchema.parse({
      id: 'wts_1',
      workspaceId: 'ws_1',
      planId: 'plan_1',
      channelId: null,
      worktreePath: 'D:\\state\\worktrees\\wts_1',
      baseCommit: 'deadbeef',
      headCommit: 'cafebabe',
      snapshotRef: 'refs/delegate/snapshots/wts_1',
      branchName: null,
      state: 'active',
      lastUsedAt: NOW,
      createdAt: NOW,
    });
    assert.equal(wtSnap.state, 'active');

    const mark = DiffReviewMarkSchema.parse({
      id: 'mark_1',
      workspaceId: 'ws_1',
      diffScope: 'role:BE',
      filePath: 'src/index.ts',
      hunkKey: 'hunk_0',
      decision: 'kept',
      undoPayloadJson: null,
      updatedAt: NOW,
    });
    assert.equal(mark.decision, 'kept');

    const hunk = DiffHunkSchema.parse({
      hunkKey: 'hunk_0',
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      header: '@@ -1,2 +1,3 @@',
      lines: [
        { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'const a = 1;' },
        { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'const b = 2;' },
      ],
    });
    const fileEntry = DiffFileEntrySchema.parse({
      filePath: 'src/index.ts',
      status: 'modified',
      oldPath: null,
      additions: 1,
      deletions: 0,
      hunks: [hunk],
    });
    const scopedDiff = ScopedDiffResponseSchema.parse({
      workspaceId: 'ws_1',
      workspaceKind: 'git',
      scope: 'last_turn',
      scopeLabel: 'Last Turn',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [fileEntry],
      generatedAt: NOW,
    });
    assert.equal(scopedDiff.files[0]?.fileDecision, null);
  });

  it('validates M2 MessageMetadataSchema extensions while preserving backward compatibility', () => {
    const legacy = MessageMetadataSchema.parse({
      mentionedAgentIds: ['agent_1'],
      runId: 'run_1',
      adapterId: 'codex',
      model: 'gpt-5-codex',
    });
    assert.equal(legacy.steered, undefined);
    assert.equal(legacy.relayHop, undefined);

    const traceStep = WorkTraceStepMetadataSchema.parse({
      kind: 'tool',
      text: 'Read packages/shared/src/domain/channels.ts',
    });
    const changedFile = MessageChangedFileRefSchema.parse({
      path: 'packages/shared/src/domain/channels.ts',
      status: 'modified',
      added: 30,
      removed: 0,
      roleCode: 'M2A',
    });

    const enriched = MessageMetadataSchema.parse({
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
      relayHop: 2,
      tier: 'tier1',
      subtaskId: 'sub_1',
      workTraceSteps: [traceStep],
      effort: 'high',
      steered: true,
      changedFiles: [changedFile],
    });
    assert.equal(enriched.relayHop, 2);
    assert.equal(enriched.tier, 'tier1');
    assert.equal(enriched.effort, 'high');
    assert.equal(enriched.steered, true);
    assert.equal(enriched.changedFiles?.[0]?.status, 'modified');

    assert.equal(MessageMetadataSchema.safeParse({ tier: 'tier3' }).success, false);
    assert.equal(MessageMetadataSchema.safeParse({ effort: 'ultra' }).success, false);
    assert.equal(
      MessageChangedFileRefSchema.safeParse({
        path: 'a.ts',
        status: 'renamed',
        added: 1,
        removed: 0,
      }).success,
      false,
    );
  });

  it('validates M3 DiffHunk, DiffFileEntry & ScopedDiffResponse extensions while preserving backward compatibility', () => {
    const minimalHunk = DiffHunkSchema.parse({
      hunkKey: 'hunk_min',
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 2,
      header: '@@ -1,1 +1,2 @@',
      lines: [{ kind: 'add', oldLineNo: null, newLineNo: 2, content: 'export const x = 1;' }],
    });
    assert.equal(minimalHunk.decision, null);

    const minimalFile = DiffFileEntrySchema.parse({
      filePath: 'assets/logo.png',
      status: 'added',
      oldPath: null,
      additions: 0,
      deletions: 0,
      hunks: [],
    });
    assert.equal(minimalFile.isBinary, false);
    assert.equal(minimalFile.tooLarge, false);
    assert.equal(minimalFile.skippedReason, undefined);
    assert.equal(minimalFile.fileDecision, null);

    const minimalResp = ScopedDiffResponseSchema.parse({
      workspaceId: 'ws_1',
      workspaceKind: 'folder',
      scope: 'last_turn',
      scopeLabel: '本轮修订',
      totalAdditions: 0,
      totalDeletions: 0,
      files: [minimalFile],
      generatedAt: NOW,
    });
    assert.deepEqual(minimalResp.availableRoleCodes, []);
    assert.equal(minimalResp.truncated, false);
    assert.equal(minimalResp.targetPath, undefined);
    assert.equal(minimalResp.canApply, undefined);

    const enrichedHunk = DiffHunkSchema.parse({
      ...minimalHunk,
      decision: 'reverted',
    });
    assert.equal(enrichedHunk.decision, 'reverted');

    const tooLargeFile = DiffFileEntrySchema.parse({
      filePath: 'data/dump.csv',
      status: 'modified',
      oldPath: null,
      additions: 0,
      deletions: 0,
      isBinary: false,
      tooLarge: true,
      skippedReason: 'too_large',
      diskSha256: 'deadbeef',
      eolChanged: true,
      trailingNewlineChanged: false,
      hunks: [enrichedHunk],
      fileDecision: 'kept',
    });
    assert.equal(tooLargeFile.tooLarge, true);
    assert.equal(tooLargeFile.skippedReason, 'too_large');
    assert.equal(tooLargeFile.diskSha256, 'deadbeef');
    assert.equal(tooLargeFile.eolChanged, true);
    assert.equal(tooLargeFile.trailingNewlineChanged, false);
    assert.equal(tooLargeFile.fileDecision, 'kept');

    const enrichedResp = ScopedDiffResponseSchema.parse({
      workspaceId: 'ws_1',
      workspaceKind: 'git',
      scope: 'all_plan',
      scopeLabel: 'All Plan',
      totalAdditions: 12,
      totalDeletions: 3,
      files: [tooLargeFile],
      generatedAt: NOW,
      targetPath: 'D:\\state\\worktrees\\integration\\plan_1',
      availableRoleCodes: ['BE', 'FE'],
      activePlanId: 'plan_1',
      planStatus: 'ready_to_merge',
      targetBranch: 'main',
      canApply: true,
      snapshotId: 'wts_1',
      truncated: true,
    });
    assert.equal(enrichedResp.targetPath, 'D:\\state\\worktrees\\integration\\plan_1');
    assert.deepEqual(enrichedResp.availableRoleCodes, ['BE', 'FE']);
    assert.equal(enrichedResp.activePlanId, 'plan_1');
    assert.equal(enrichedResp.planStatus, 'ready_to_merge');
    assert.equal(enrichedResp.targetBranch, 'main');
    assert.equal(enrichedResp.canApply, true);
    assert.equal(enrichedResp.snapshotId, 'wts_1');
    assert.equal(enrichedResp.truncated, true);

    assert.equal(
      DiffHunkSchema.safeParse({ ...minimalHunk, decision: 'comment' }).success,
      false,
    );
    assert.equal(
      DiffFileEntrySchema.safeParse({ ...minimalFile, skippedReason: '   ' }).success,
      false,
    );
    assert.equal(
      ScopedDiffResponseSchema.safeParse({ ...enrichedResp, planStatus: 'invalid_status' }).success,
      false,
    );
  });

  it('validates RequirementCardSchema with optional extraction metadata (backward-compatible)', () => {
    const base = {
      id: 'card_1',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_room_1',
      targetPlannerChannelId: null,
      sourceMessageIds: [1, 2],
      title: 'Requirement Card Extraction',
      backgroundGoal: 'Extract structured consensus decisions cleanly.',
      agreedDecisions: ['Use Zod validation'],
      excludedScope: ['Skip visual redesign'],
      unresolved: [],
      relatedCodePaths: ['packages/daemon/src/group/requirement-card-service.ts'],
      status: 'draft',
      createdAt: NOW,
      updatedAt: NOW,
    };

    assert.equal(RequirementCardSchema.parse(base).extraction, undefined);

    const withLlm = RequirementCardSchema.parse({
      ...base,
      extraction: {
        mode: 'llm',
        adapterId: 'claude-code',
        model: 'claude-haiku-4-5',
        extractedAt: NOW,
      },
    });
    assert.equal(withLlm.extraction?.mode, 'llm');
    assert.equal(withLlm.extraction?.adapterId, 'claude-code');

    const withFallback = RequirementCardExtractionMetaSchema.parse({
      mode: 'fallback',
      adapterId: null,
      reasonCode: 'timeout',
      error: 'Timed out after 60000ms',
      extractedAt: NOW,
    });
    assert.equal(withFallback.mode, 'fallback');
    assert.equal(withFallback.reasonCode, 'timeout');

    assert.equal(
      RequirementCardExtractionMetaSchema.safeParse({
        mode: 'fallback',
        reasonCode: 'made_up_reason',
        extractedAt: NOW,
      }).success,
      false,
    );
  });
});
